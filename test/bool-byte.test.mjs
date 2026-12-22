import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, ClickHouseEngine, MergeTreeStore,
  createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';

const query = 'SELECT v,toString(v) AS s,toUInt8(v) AS raw,toUInt8(toBool(v)) AS b,' +
  'toUInt8(CAST(v AS Bool)) AS c,toUInt8(min(v)) AS mi,toUInt8(max(v)) AS ma,' +
  'sum(v) AS total,avg(v) AS average FROM t WHERE id=1 GROUP BY v';
const setup = [
  'CREATE TABLE t (id UInt8,v Bool) ENGINE=SummingMergeTree ORDER BY id',
  'INSERT INTO t VALUES (1,true),(1,true),(1,true),(2,0),(3,2)',
];

test('Bool sums retain their byte through merges and SQL conversions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bool-byte-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    for (const sql of setup) await engine.execute(sql);
    assert.deepEqual((await engine.execute(query)).rows, [
      { v: true, s: 'true', raw: 3, b: 1, c: 1, mi: 3, ma: 3, total: 3n, average: 3 },
    ]);
    assert.deepEqual((await engine.execute('SELECT id,toUInt8(v) AS n FROM t ORDER BY id')).rows,
      [{ id: 1, n: 3 }, { id: 3, n: 1 }]);
    await engine.execute('OPTIMIZE TABLE t FINAL');
    await engine.execute('CREATE TABLE copy (id UInt8,v Bool) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO copy SELECT id,v FROM t');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    assert.deepEqual((await new ClickHouseEngine(reopened).execute('SELECT id,toUInt8(v) AS n FROM copy ORDER BY id')).rows,
      [{ id: 1, n: 3 }, { id: 3, n: 1 }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Bool wrapping and aggregate state bytes agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  const sql = [...setup, query + ' FORMAT JSONEachRow'].join('; ');
  const reference = spawnSync(binary, ['local', '--max_threads', '2', '--multiquery', '--query', sql], {
    encoding: 'utf8', timeout: 60_000,
  });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr);
  assert.deepEqual(JSON.parse(reference.stdout), {
    v: true, s: 'true', raw: 3, b: 1, c: 1, mi: 3, ma: 3, total: 3, average: 3,
  });
  for (const name of ['min', 'max', 'any']) {
    const state = spawnSync(binary, ['local', '--max_threads', '2', '--multiquery', '--query',
      [...setup, 'SELECT ' + name + 'State(v) FROM t WHERE id=1 FORMAT RowBinary'].join('; ')], { timeout: 60_000 });
    assert.equal(state.status, 0, state.stderr.toString());
    const type = aggregateFunctionDataType(name, ['Bool']);
    assert.deepEqual(Buffer.from(aggregateFunctionStateForRows(type, [[3]])), state.stdout, name);
  }
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bool-wrap-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute(setup[0]);
    await engine.execute('INSERT INTO t SELECT toUInt8(1),toBool(1) FROM numbers(256)');
    assert.deepEqual((await engine.execute('SELECT * FROM t')).rows, []);
    const wrapped = spawnSync(binary, ['local', '--max_threads', '2', '--multiquery', '--query',
      [setup[0], 'INSERT INTO t SELECT toUInt8(1),toBool(1) FROM numbers(256)', 'SELECT count() FROM t'].join('; ')],
    { encoding: 'utf8', timeout: 60_000 });
    assert.equal(wrapped.status, 0, wrapped.stderr);
    assert.equal(wrapped.stdout.trim(), '0');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('native and RowBinary preserve noncanonical Bool bytes', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bool-wire-'));
  let server;
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE t (id UInt8,v Bool) ENGINE=MergeTree ORDER BY id');
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (sql, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(process.env.CLICKHOUSE_REFERENCE_BINARY, ['client', '--host', '127.0.0.1',
        '--port', String(server.address().port), '--query', sql], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    await run('INSERT INTO t FORMAT RowBinary', Buffer.from([1, 3]));
    const native = await run('SELECT id,v FROM t FORMAT Native');
    await run('INSERT INTO t FORMAT Native', native.stdout);
    const result = await run('SELECT v FROM t FORMAT RowBinary');
    assert.deepEqual(result.stdout, Buffer.from([3, 3]));
    assert.deepEqual((await engine.execute('SELECT toUInt8(v) AS n FROM t')).rows, [{ n: 3 }, { n: 3 }]);
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
