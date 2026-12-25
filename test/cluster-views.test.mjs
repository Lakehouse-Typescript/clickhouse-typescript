import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ClickHouseEngine, MergeTreeStore, RemoteClusterRegistry, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { qualifySelectTables } from '../dist/sql/parser.js';

test('view SQL qualifies physical tables while retaining CTE references', () => {
  const sql = 'WITH c AS (SELECT x FROM t) SELECT c.x FROM c JOIN other.t AS b ON c.x=b.x';
  assert.equal(qualifySelectTables(sql, 'source'),
    'WITH c AS (SELECT x FROM `source`.t) SELECT c.x FROM c JOIN other.t AS b ON c.x=b.x');
});

test('views use the current database for sources and targets across restarts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-view-database-'));
  const clusters = new RemoteClusterRegistry([{ name: 'local', shards: [{ weight: 1, internalReplication: false,
    replicas: [{ host: '127.0.0.1', port: 9000, user: 'default', password: '', secure: false, compression: false }] }] }]);
  const open = async () => {
    const store = new MergeTreeStore(root);
    await store.open();
    return new ClickHouseEngine(store, { clusters, localNativePort: 9000 });
  };
  let engine;
  try {
    engine = await open();
    await engine.execute('CREATE DATABASE other');
    for (const database of ['default', 'other']) {
      await engine.execute(`CREATE TABLE ${database}.src (x UInt64) ENGINE=MergeTree ORDER BY x`);
      await engine.execute(`CREATE TABLE ${database}.dst (x UInt64) ENGINE=MergeTree ORDER BY x`);
    }
    await engine.execute('CREATE VIEW other.v ON CLUSTER local AS WITH c AS (SELECT x FROM src) SELECT x FROM c');
    await engine.execute('CREATE MATERIALIZED VIEW other.mv ON CLUSTER local TO dst AS SELECT x FROM src');
    await engine.execute('INSERT INTO default.src VALUES (1)');
    await engine.execute('INSERT INTO other.src VALUES (2)');
    await engine.closeReplication();
    engine = await open();
    assert.deepEqual((await engine.execute('SELECT x FROM other.v')).rows, [{ x: 1n }]);
    assert.deepEqual((await engine.execute('SELECT x FROM default.dst')).rows, [{ x: 1n }]);
    assert.deepEqual((await engine.execute('SELECT x FROM other.dst')).rows, []);
    await engine.execute('DROP VIEW other.mv ON CLUSTER local SYNC');
    await engine.execute('DROP VIEW other.v ON CLUSTER local');
    await assert.rejects(engine.execute('DROP VIEW IF EXISTS default.src'), /not a View/);
  } finally {
    await engine?.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('declared view columns retain their names and types across restarts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-view-columns-'));
  const open = async () => {
    const store = new MergeTreeStore(root);
    await store.open();
    return new ClickHouseEngine(store);
  };
  let engine;
  try {
    engine = await open();
    await engine.execute('CREATE TABLE src (id UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('CREATE TABLE dst (id String) ENGINE=MergeTree ORDER BY id');
    await engine.execute('CREATE VIEW v (id String) AS SELECT id, 1 AS extra FROM src');
    await engine.execute('CREATE MATERIALIZED VIEW mv TO dst (id String) AS SELECT id FROM src');
    await engine.execute('CREATE MATERIALIZED VIEW owned (id String) ENGINE=MergeTree ORDER BY id AS SELECT id FROM src');
    await engine.execute('INSERT INTO src VALUES (42)');
    await engine.closeReplication();
    engine = await open();
    assert.deepEqual((await engine.execute('SELECT id, toTypeName(id) AS type FROM v')).rows, [{ id: '42', type: 'String' }]);
    assert.deepEqual((await engine.execute('SELECT id FROM dst')).rows, [{ id: '42' }]);
    assert.deepEqual((await engine.execute('SELECT id FROM mv')).rows, [{ id: '42' }]);
    assert.deepEqual((await engine.execute('SELECT id FROM owned')).rows, [{ id: '42' }]);
    assert.match((await engine.execute('SHOW CREATE TABLE v')).rows[0].statement, /`id` String/);
    assert.equal((await engine.execute('DESCRIBE TABLE v')).rows[0].type, 'String');
  } finally {
    await engine?.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('inferred view schemas stay fixed when source columns change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-view-schema-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await engine.execute('CREATE DATABASE other');
    await engine.execute('CREATE TABLE src (x UInt8) ENGINE=MergeTree ORDER BY tuple()');
    await engine.execute('CREATE TABLE dst (x UInt16, extra UInt8) ENGINE=MergeTree ORDER BY x');
    await engine.execute('CREATE TABLE narrow (x UInt8) ENGINE=MergeTree ORDER BY x');
    await engine.execute('CREATE VIEW other.v AS SELECT * FROM src');
    await engine.execute('CREATE VIEW literal_view AS SELECT 1');
    await engine.execute('CREATE MATERIALIZED VIEW other.mv TO dst (x UInt8) AS SELECT x, 1 AS extra FROM src');
    await engine.execute('CREATE MATERIALIZED VIEW other.narrow_mv TO narrow AS SELECT x FROM src');
    await engine.execute('ALTER TABLE src ADD COLUMN y UInt8');
    await engine.execute('ALTER TABLE src MODIFY COLUMN x UInt16');
    await engine.execute('INSERT INTO src VALUES (300, 2)');
    const result = await engine.execute('SELECT * FROM other.v');
    assert.deepEqual(result.columns, ['x']);
    assert.deepEqual(result.columnTypes, ['UInt8']);
    assert.deepEqual(result.rows, [{ x: 44 }]);
    assert.equal((await engine.execute('DESCRIBE TABLE other.mv')).rows[0].type, 'UInt8');
    assert.deepEqual((await engine.execute('SELECT * FROM dst')).rows, [{ x: 300, extra: 1 }]);
    assert.deepEqual((await engine.execute('SELECT * FROM narrow')).rows, [{ x: 44 }]);
    assert.deepEqual((await engine.execute('SELECT * FROM other.mv')).rows, [{ x: 44 }]);
    assert.deepEqual((await engine.execute('SELECT `1` FROM literal_view')).rows, [{ '1': 1 }]);
    const create = (await engine.execute('SHOW CREATE TABLE other.v')).rows[0].statement;
    assert.match(create, /FROM default\.src/);
    await engine.execute('DROP VIEW other.v');
    await engine.execute(create, { defaultDatabase: 'other' });
    assert.deepEqual((await engine.execute('SELECT * FROM other.v')).columnTypes, ['UInt8']);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('creating views analyzes their schemas without reading source rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-view-analysis-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await engine.execute('CREATE TABLE src (x UInt8) ENGINE=Memory');
    await engine.execute('INSERT INTO src VALUES (0)');
    await engine.execute('CREATE VIEW v AS SELECT intDiv(1, x) AS y FROM src');
    await engine.execute('CREATE VIEW nested AS SELECT y FROM v');
    await engine.execute('CREATE VIEW combined AS SELECT y FROM v UNION ALL SELECT y FROM nested');
    await engine.execute('CREATE VIEW scalar_array AS SELECT (SELECT [1]) AS x');
    assert.deepEqual((await engine.execute('SELECT x FROM scalar_array')).rows, [{ x: [1] }]);
    assert.equal((await engine.execute('DESCRIBE TABLE v')).rows[0].name, 'y');
    await assert.rejects(engine.execute('SELECT y FROM v'), /division/i);
    await engine.execute('TRUNCATE TABLE src');
    await engine.execute('INSERT INTO src VALUES (1)');
    assert.deepEqual((await engine.execute('SELECT y FROM combined')).rows, [{ y: 1 }, { y: 1 }]);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('view analysis requests only remote schemas and uses local Distributed metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-view-remote-'));
  const remoteStore = new MergeTreeStore(join(root, 'remote'));
  const localStore = new MergeTreeStore(join(root, 'local'));
  await Promise.all([remoteStore.open(), localStore.open()]);
  const remote = new ClickHouseEngine(remoteStore);
  const server = createNativeTcpServer(remote);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const clusters = new RemoteClusterRegistry([{ name: 'remote', shards: [{ weight: 1, internalReplication: false,
    replicas: [{ host: '127.0.0.1', port, user: 'default', password: '', secure: false, compression: false }] }] }]);
  const local = new ClickHouseEngine(localStore, { clusters });
  const queries = [];
  try {
    await remote.execute('CREATE TABLE src (x UInt64) ENGINE=Memory');
    await remote.execute('INSERT INTO src VALUES (7)');
    const execute = remote.execute.bind(remote);
    remote.execute = async (sql, options) => { queries.push(sql); return execute(sql, options); };
    await local.execute('CREATE TABLE dist (x UInt64) ENGINE=Distributed(remote,default,src)');
    await local.execute('CREATE VIEW dist_v AS SELECT x FROM dist');
    assert.deepEqual(queries, []);
    await local.execute(`CREATE VIEW remote_v AS SELECT x FROM remote('127.0.0.1:${port}','default','src','default')`);
    assert.ok(queries.length > 0 && queries.every((query) => query.includes('LIMIT 0')));
    assert.deepEqual((await local.execute('SELECT x FROM remote_v')).rows, [{ x: 7n }]);
    assert.deepEqual((await local.execute('SELECT x FROM dist_v')).rows, [{ x: 7n }]);
  } finally {
    await local.closeReplication();
    await closeNativeTcpServer(server);
    await remote.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('distributed inserts trigger views on both the distributed and destination tables', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-distributed-views-'));
  const remoteStore = new MergeTreeStore(join(root, 'remote'));
  const localStore = new MergeTreeStore(join(root, 'local'));
  await Promise.all([remoteStore.open(), localStore.open()]);
  const remote = new ClickHouseEngine(remoteStore);
  const server = createNativeTcpServer(remote);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const clusters = new RemoteClusterRegistry([{ name: 'remote', shards: [{ weight: 1, internalReplication: false,
    replicas: [{ host: '127.0.0.1', port: server.address().port, user: 'default', password: '', secure: false, compression: false }] }] }]);
  const local = new ClickHouseEngine(localStore, { clusters });
  try {
    await remote.execute('CREATE TABLE src (x UInt64) ENGINE=Memory');
    await remote.execute('CREATE TABLE destination_view (x UInt64) ENGINE=Memory');
    await remote.execute('CREATE MATERIALIZED VIEW mv TO destination_view AS SELECT x FROM src');
    await local.execute('CREATE TABLE dist (x UInt64) ENGINE=Distributed(remote,default,src)');
    await local.execute('CREATE TABLE distributed_view (x UInt64) ENGINE=Memory');
    await local.execute('CREATE MATERIALIZED VIEW mv TO distributed_view AS SELECT x FROM dist');
    await local.execute('INSERT INTO dist VALUES (1),(2)');
    await local.execute('INSERT INTO dist VALUES (3)');
    const expected = [{ x: 1n }, { x: 2n }, { x: 3n }];
    assert.deepEqual((await remote.execute('SELECT x FROM src ORDER BY x')).rows, expected);
    assert.deepEqual((await remote.execute('SELECT x FROM destination_view ORDER BY x')).rows, expected);
    assert.deepEqual((await local.execute('SELECT x FROM distributed_view ORDER BY x')).rows, expected);
  } finally {
    await local.closeReplication();
    await closeNativeTcpServer(server);
    await remote.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('materialized view population backfills targets and preserves incremental inserts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-view-populate-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await engine.execute('CREATE TABLE src (x UInt16) ENGINE=Memory');
    await engine.execute('INSERT INTO src VALUES (1),(300)');
    await engine.execute('CREATE MATERIALIZED VIEW empty AS SELECT x FROM src');
    await engine.execute('CREATE MATERIALIZED VIEW owned (x UInt8) ENGINE=MergeTree ORDER BY x POPULATE AS SELECT x FROM src');
    assert.deepEqual((await engine.execute('SELECT x FROM owned ORDER BY x')).rows, [{ x: 1 }, { x: 44 }]);
    assert.deepEqual((await engine.execute('SELECT x FROM empty')).rows, []);
    await engine.execute('CREATE TABLE dst (x UInt64) ENGINE=MergeTree ORDER BY x');
    await engine.execute('CREATE TABLE downstream (x UInt64) ENGINE=MergeTree ORDER BY x');
    await engine.execute('CREATE MATERIALIZED VIEW child TO downstream AS SELECT x FROM dst');
    await assert.rejects(engine.execute('CREATE MATERIALIZED VIEW wrong TO dst POPULATE AS SELECT x FROM src'), /Type mismatch/);
    await engine.execute('CREATE MATERIALIZED VIEW mv TO dst (x UInt64) POPULATE AS SELECT x FROM src');
    await engine.execute('CREATE MATERIALIZED VIEW IF NOT EXISTS mv TO dst (x UInt64) POPULATE AS SELECT x FROM src');
    await engine.execute('INSERT INTO src VALUES (301)');
    assert.deepEqual((await engine.execute('SELECT x FROM dst ORDER BY x')).rows, [{ x: 1n }, { x: 300n }, { x: 301n }]);
    assert.deepEqual((await engine.execute('SELECT x FROM downstream ORDER BY x')).rows, [{ x: 1n }, { x: 300n }, { x: 301n }]);
    assert.deepEqual((await engine.execute('SELECT x FROM owned ORDER BY x')).rows, [{ x: 1 }, { x: 44 }, { x: 45 }]);
    assert.deepEqual((await engine.execute('SELECT x FROM empty ORDER BY x')).rows, [{ x: 301 }]);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('population maps query columns by position and removes failed views', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-view-populate-position-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await engine.execute('CREATE TABLE src (a UInt64, b UInt64) ENGINE=Memory');
    await engine.execute('CREATE TABLE dst (a UInt64, b UInt64) ENGINE=MergeTree ORDER BY a');
    await engine.execute('INSERT INTO src VALUES (1,2)');
    await engine.execute('CREATE MATERIALIZED VIEW mv TO dst (b UInt64, a UInt64) POPULATE AS SELECT a,b FROM src');
    await engine.execute('INSERT INTO src VALUES (3,4)');
    assert.deepEqual((await engine.execute('SELECT a,b FROM dst ORDER BY a')).rows, [{ a: 2n, b: 1n }, { a: 3n, b: 4n }]);
    await engine.execute('CREATE TABLE bad (x UInt8) ENGINE=Memory');
    await engine.execute('INSERT INTO bad VALUES (0)');
    await assert.rejects(engine.execute('CREATE MATERIALIZED VIEW failed POPULATE AS SELECT intDiv(1,x) AS x FROM bad'), /division/i);
    await engine.execute('CREATE MATERIALIZED VIEW failed AS SELECT x FROM bad');
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('materialized view triggers follow the first source through CTEs and subqueries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-view-triggers-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await engine.execute('CREATE TABLE src (x UInt64) ENGINE=MergeTree ORDER BY x');
    await engine.execute('CREATE TABLE other (x UInt64) ENGINE=MergeTree ORDER BY x');
    await engine.execute('INSERT INTO other VALUES (10)');
    await engine.execute('CREATE MATERIALIZED VIEW cte AS WITH c AS (SELECT x FROM src) SELECT x FROM c UNION ALL SELECT x FROM other');
    await engine.execute('CREATE MATERIALIZED VIEW nested AS SELECT x FROM (SELECT x FROM src UNION ALL SELECT x FROM other) q');
    await engine.execute('CREATE MATERIALIZED VIEW self_join AS SELECT a.x AS x FROM src a CROSS JOIN src b');
    await engine.execute('CREATE VIEW ordinary AS SELECT x FROM other');
    await engine.execute('CREATE MATERIALIZED VIEW passive POPULATE AS SELECT x FROM ordinary');
    await engine.execute('CREATE MATERIALIZED VIEW from_mv AS SELECT x FROM cte');
    await engine.execute('CREATE MATERIALIZED VIEW constant_view AS SELECT 1 AS x');
    await assert.rejects(engine.execute('CREATE MATERIALIZED VIEW invalid AS SELECT x FROM src EXCEPT SELECT x FROM other'), /UNION/);
    await engine.execute('INSERT INTO src VALUES (1),(2)');
    await engine.execute('INSERT INTO other VALUES (20)');
    await engine.execute('INSERT INTO src VALUES (3)');
    assert.deepEqual((await engine.execute('SELECT x FROM cte ORDER BY x')).rows, [{ x: 1n }, { x: 2n }, { x: 3n }]);
    assert.deepEqual((await engine.execute('SELECT x FROM nested ORDER BY x')).rows,
      [1n, 2n, 3n, 10n, 10n, 20n].map((x) => ({ x })));
    assert.deepEqual((await engine.execute('SELECT x, count() AS n FROM self_join GROUP BY x ORDER BY x')).rows,
      [{ x: 1n, n: 2n }, { x: 2n, n: 2n }, { x: 3n, n: 1n }]);
    assert.deepEqual((await engine.execute('SELECT x FROM passive')).rows, [{ x: 10n }]);
    assert.deepEqual((await engine.execute('SELECT x FROM from_mv')).rows, []);
    assert.deepEqual((await engine.execute('SELECT x FROM constant_view')).rows, []);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});
