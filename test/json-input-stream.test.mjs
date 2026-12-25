import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, createHttpServer, closeHttpServer } from '../dist/index.js';

async function withDatabase(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-json-input-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const server = createHttpServer(engine);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(engine, async (sql) => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/', { method: 'POST', body: sql });
      const body = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, 200, body.toString());
      return body;
    });
  } finally {
    await closeHttpServer(server);
    await rm(root, { recursive: true, force: true });
  }
}

test('JSONEachRow reads object streams, raw string fields, and defaults', async () => {
  await withDatabase(async (engine, request) => {
    await engine.execute('CREATE TABLE t (n UInt8,s String,z Nullable(UInt8)) ENGINE=Memory');
    await engine.execute('INSERT INTO t FORMAT JSONEachRow', {
      inputData: '[{ "n": "42", "s": { "a" : 1 }, "extra": 9 },\n{"n":true,"s":[ 1, 2 ],"z":3}]',
    });
    assert.equal((await request('SELECT * FROM t FORMAT JSONCompactEachRow')).toString(),
      '[42, "{ \\"a\\" : 1 }", null]\n[1, "[ 1, 2 ]", 3]\n');
    await assert.rejects(engine.execute('INSERT INTO t FORMAT JSONEachRow', {
      inputData: '{"n":1,"n":2}',
    }), /Duplicate field found while parsing JSONEachRow format: n/);
    await assert.rejects(engine.execute('INSERT INTO t SETTINGS input_format_skip_unknown_fields=0 FORMAT JSONEachRow', {
      inputData: '{"extra":1}',
    }), /Unknown field found while parsing JSONEachRow format: extra/);
    await assert.rejects(engine.execute('INSERT INTO t FORMAT JSONEachRow', {
      inputData: '[] trailing',
    }), /Cannot parse input: expected/);
  });
});

test('compact JSON rows can span lines and use stream separators', async () => {
  await withDatabase(async (engine, request) => {
    await engine.execute('CREATE TABLE t (n UInt8) ENGINE=Memory');
    await engine.execute('INSERT INTO t FORMAT JSONCompactEachRow', { inputData: '[\n1\n][2], [3];[4];' });
    assert.equal((await request('SELECT * FROM t FORMAT TSV')).toString(), '1\n2\n3\n4\n');
  });
});

test('JSON input streams agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withDatabase(async (engine, request) => {
    const structure = 'n UInt8,s String,z Nullable(UInt8)';
    await engine.execute('CREATE TABLE t (' + structure + ') ENGINE=Memory');
    const cases = [
      ['JSONEachRow', '[{"n":"42","s":{ "a" : 1 },"extra":2},{"n":true,"s":[ 1, 2 ],"z":3}]'],
      ['JSONEachRow', '{\n"n":null,"s":1.2500\n}{"n":2,"s":true,"z":null};'],
      ['JSONCompactEachRow', '[\n"42",{ "a" : 1 },null\n][true,[ 1, 2 ],3];'],
    ];
    for (const [format, input] of cases) {
      await engine.execute('TRUNCATE TABLE t');
      await engine.execute('INSERT INTO t FORMAT ' + format, { inputData: input });
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--structure', structure, '--input-format', format,
        '--query', 'SELECT * FROM table FORMAT JSONCompactEachRow',
      ], { input, timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(await request('SELECT * FROM t FORMAT JSONCompactEachRow'), reference.stdout, format);
    }
  });
});
