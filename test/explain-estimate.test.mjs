import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ClickHouseEngine, MergeTreeStore, createHttpServer, closeHttpServer,
  createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { queryNativeRemote } from '../dist/protocol/native-client.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-estimate-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await run(new ClickHouseEngine(store), store);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const setup = [
  'CREATE TABLE t (id UInt64,v UInt32,INDEX ix v TYPE minmax GRANULARITY 1) ' +
    'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=4',
  'INSERT INTO t SELECT number,number%10 FROM numbers(100)',
];
const queries = [
  'SELECT * FROM t',
  'SELECT * FROM t WHERE id=42',
  'SELECT * FROM t WHERE id>95',
  'SELECT * FROM t WHERE v=3',
  'SELECT * FROM t WHERE v=30',
  'SELECT * FROM t WHERE id>95 AND v=3',
  'SELECT * FROM t WHERE 0',
  'SELECT count() FROM t',
  'SELECT * FROM t LIMIT 0',
  'SELECT * FROM t WHERE id=42 UNION ALL SELECT * FROM t WHERE id=42',
  'SELECT * FROM t WHERE id=100',
  'SELECT * FROM t WHERE id=1000',
  'SELECT * FROM t WHERE id>99',
  'SELECT * FROM t WHERE id>100',
  'SELECT * FROM t WHERE id>=100',
  'SELECT * FROM t WHERE id<10 OR id>90',
  'SELECT * FROM t WHERE id=1 OR id=99',
  'SELECT * FROM t WHERE id IN (1,42,99)',
  'SELECT * FROM t WHERE id BETWEEN 40 AND 45',
  'SELECT * FROM t WHERE id BETWEEN 100 AND 200',
  'SELECT * FROM t LIMIT 0 OFFSET 50',
  'SELECT * FROM t WHERE id=42 LIMIT 0',
  'SELECT * FROM t WHERE 0 LIMIT 0',
];
const estimate = (parts, rows, marks, table = 't') => ({ database: 'default', table, parts, rows, marks });

test('estimates use active parts and index pruning without scanning data', async () => {
  await withEngine(async (engine, store) => {
    for (const sql of setup) await engine.execute(sql);
    await engine.execute('CREATE TABLE empty (id UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('CREATE TABLE mem (id UInt64) ENGINE=Memory');
    await engine.execute('INSERT INTO mem VALUES (1)');
    await engine.execute('CREATE VIEW v AS SELECT * FROM t WHERE id=42');
    await engine.execute('CREATE VIEW v2 AS WITH 42 AS target SELECT * FROM t WHERE id=target');
    store.scanBlocks = async function* () { throw new Error('Unexpected scan'); };
    store.getVisibleRowCount = async () => { throw new Error('Unexpected count'); };
    engine.select = async () => { throw new Error('Unexpected execution'); };
    const read = async (sql) => {
      const result = await engine.execute('EXPLAIN ESTIMATE ' + sql);
      assert.deepEqual(result.columns, ['database','table','parts','rows','marks']);
      assert.deepEqual(result.columnTypes, ['String','String','UInt64','UInt64','UInt64']);
      return result.rows;
    };
    assert.deepEqual(await read(queries[0]), [estimate(1n,100n,25n)]);
    assert.deepEqual(await read(queries[1]), [estimate(1n,4n,1n)]);
    assert.deepEqual(await read(queries[2]), [estimate(1n,8n,2n)]);
    assert.deepEqual(await read(queries[3]), [estimate(1n,60n,15n)]);
    assert.deepEqual(await read(queries[4]), [estimate(0n,0n,0n)]);
    assert.deepEqual(await read(queries[5]), [estimate(1n,4n,1n)]);
    assert.deepEqual(await read(queries[6]), [estimate(0n,0n,0n)]);
    assert.deepEqual(await read(queries[7]), []);
    assert.deepEqual(await read(queries[8]), [estimate(1n,100n,25n)]);
    assert.deepEqual(await read('SELECT v, count() FROM t GROUP BY v WITH TOTALS LIMIT 0'), [estimate(1n,100n,25n)]);
    assert.deepEqual(await read(queries[9]), [estimate(2n,8n,2n)]);
    for (const sql of queries.slice(10, 15)) assert.deepEqual(await read(sql), [estimate(0n,0n,0n)]);
    assert.deepEqual(await read(queries[15]), [estimate(1n,24n,6n)]);
    assert.deepEqual(await read(queries[16]), [estimate(1n,8n,2n)]);
    assert.deepEqual(await read(queries[17]), [estimate(1n,12n,3n)]);
    assert.deepEqual(await read(queries[18]), [estimate(1n,12n,3n)]);
    assert.deepEqual(await read(queries[19]), [estimate(0n,0n,0n)]);
    assert.deepEqual(await read(queries[20]), [estimate(1n,100n,25n)]);
    assert.deepEqual(await read(queries[21]), [estimate(1n,4n,1n)]);
    assert.deepEqual(await read(queries[22]), [estimate(0n,0n,0n)]);
    assert.deepEqual(await read('SELECT * FROM empty'), []);
    assert.deepEqual(await read('SELECT * FROM mem'), []);
    assert.deepEqual(await read('SELECT * FROM numbers(10)'), []);
    assert.deepEqual(await read('SELECT * FROM v'), [estimate(1n,4n,1n)]);
    assert.deepEqual(await read('SELECT * FROM v2'), [estimate(1n,4n,1n)]);
    assert.deepEqual(await read('WITH q AS (SELECT * FROM t WHERE id=42) SELECT * FROM q'), [estimate(1n,4n,1n)]);
    assert.deepEqual(await read('SELECT (SELECT id FROM t WHERE id=42) FROM t'), [estimate(1n,100n,25n)]);
    assert.deepEqual(await read('SELECT * FROM t WHERE id IN (SELECT id FROM t WHERE id=42)'), [estimate(1n,100n,25n)]);
    assert.equal((await engine.execute('EXPLAIN ESTIMATE SELECT * FROM t FORMAT JSONEachRow')).format, 'JSONEachRow');
  });
});

test('estimates track active physical parts across deletes and merges', async () => {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    await engine.execute('INSERT INTO t SELECT number+100,number%10 FROM numbers(5)');
    const read = async () => (await engine.execute('EXPLAIN ESTIMATE SELECT * FROM t')).rows;
    assert.deepEqual(await read(), [estimate(2n,105n,27n)]);
    await engine.execute('DELETE FROM t WHERE id<4');
    assert.deepEqual(await read(), [estimate(2n,105n,27n)]);
    await engine.execute('OPTIMIZE TABLE t FINAL');
    assert.deepEqual(await read(), [estimate(1n,101n,26n)]);
  });
});

test('estimate results use HTTP output settings and Native types', { timeout: 30_000 }, async () => {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const http = createHttpServer(engine);
    const native = createNativeTcpServer(engine);
    const listen = async (server) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return server.address().port;
    };
    try {
      const httpPort = await listen(http);
      const nativePort = await listen(native);
      const sql = 'EXPLAIN ESTIMATE SELECT * FROM t WHERE id=42';
      for (const quote of [0, 1]) {
        const response = await fetch('http://127.0.0.1:' + httpPort + '/', {
          method: 'POST', body: sql + ' SETTINGS output_format_json_quote_64bit_integers=' + quote + ' FORMAT JSONEachRow',
        });
        assert.equal(response.status, 200);
        const row = JSON.parse(await response.text());
        assert.deepEqual(row, estimate(quote ? '1' : 1, quote ? '4' : 4, quote ? '1' : 1));
      }
      const remote = { host: '127.0.0.1', port: nativePort, user: 'default', password: '', secure: false, compression: false };
      const result = await queryNativeRemote(remote, sql);
      assert.deepEqual(result.rows, [estimate(1n,4n,1n)]);
    } finally {
      await Promise.all([closeHttpServer(http), closeNativeTcpServer(native)]);
    }
  });
});

test('estimates agree with ClickHouse on indexed reads', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--format', 'JSONEachRow', '--output_format_json_quote_64bit_integers', '0',
    '--multiquery', '--query', [...setup, ...queries.map((sql) => 'EXPLAIN ESTIMATE ' + sql)].join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map(JSON.parse);
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const actual = [];
    for (const sql of queries) actual.push(...(await engine.execute('EXPLAIN ESTIMATE ' + sql)).rows);
    assert.deepEqual(JSON.parse(JSON.stringify(actual, (_, value) => typeof value === 'bigint' ? Number(value) : value)), expected);
  });
});
