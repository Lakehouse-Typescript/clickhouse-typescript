import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  ClickHouseEngine, MergeTreeStore, closeHttpServer, closeNativeTcpServer, createHttpServer, createNativeTcpServer,
} from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const insert = "INSERT INTO target SELECT x * 2, upper(s) FROM input('x UInt64, s String')";

async function withServers(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-input-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const http = createHttpServer(engine);
  const native = createNativeTcpServer(engine);
  http.listen(0, '127.0.0.1');
  native.listen(0, '127.0.0.1');
  await Promise.all([once(http, 'listening'), once(native, 'listening')]);
  const request = async (sql, body) => {
    const base = 'http://127.0.0.1:' + http.address().port + '/';
    const response = await fetch(base + (body === undefined || sql === undefined ? '' : '?query=' + encodeURIComponent(sql)), {
      method: 'POST', body: body ?? sql,
    });
    const data = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, data.toString());
    return data;
  };
  try {
    await engine.execute('CREATE TABLE target (id UInt64, label String) ENGINE=Memory');
    await run(engine, request, native.address().port);
  } finally {
    await Promise.all([closeHttpServer(http), closeNativeTcpServer(native), engine.closeReplication()]);
    await rm(root, { recursive: true, force: true });
  }
}

test('input transforms rows within INSERT SELECT and nested queries', async () => {
  await withServers(async (engine) => {
    await engine.execute(insert + ' FORMAT CSV', { inputData: '1,alpha\n2,beta\n' });
    await engine.execute("INSERT INTO target SELECT x, s FROM (SELECT * FROM input({structure:String})) FORMAT TSV", {
      inputData: '5\tgamma\n', queryParameters: { structure: 'x UInt64, s String' },
    });
    assert.deepEqual((await engine.execute('SELECT * FROM target ORDER BY id')).rows, [
      { id: 2n, label: 'ALPHA' }, { id: 4n, label: 'BETA' }, { id: 5n, label: 'gamma' },
    ]);
    await assert.rejects(() => engine.execute("SELECT * FROM input('x UInt64')"), /INSERT SELECT/);
    await assert.rejects(() => engine.execute(insert), /FORMAT must be specified/);
    await assert.rejects(() => engine.execute(
      "INSERT INTO target SELECT a.x, a.s FROM input('x UInt64, s String') a " +
      "CROSS JOIN input('x UInt64, s String') b FORMAT CSV", { inputData: '1,a\n' }), /only once/);
    await assert.rejects(() => engine.execute("INSERT INTO target SELECT * FROM input('x UInt64, x String') FORMAT CSV"), /unique/);
    await assert.rejects(() => engine.execute("INSERT INTO FUNCTION input('x UInt64') VALUES (1)"));
  });
});

test('HTTP input accepts text and binary formats with inline and parameter queries', async () => {
  await withServers(async (engine, request) => {
    const select = 'SELECT toUInt64(number) AS x, toString(number) AS s FROM numbers(3)';
    for (const format of ['CSV', 'TSV', 'JSONEachRow', 'RowBinary', 'Native', 'Parquet', 'Arrow', 'ArrowStream']) {
      const data = await request(select + ' FORMAT ' + format);
      await request(insert + ' FORMAT ' + format, data);
      await request(undefined, Buffer.concat([Buffer.from(insert + ' FORMAT ' + format + '\n'), data]));
    }
    const rows = (await engine.execute('SELECT * FROM target ORDER BY id')).rows;
    assert.equal(rows.length, 48);
    assert.ok(rows.every(({ id, label }) => String(id / 2n) === label));
  });
});

test('input resolves omitted defaults and can be materialized for repeated reads', async () => {
  await withServers(async (engine) => {
    const source = "input('x UInt64 DEFAULT length(s), s String')";
    await engine.execute('INSERT INTO target SELECT x, s FROM ' + source + ' FORMAT CSVWithNames', {
      inputData: 's\nhello\nworld!\n',
    });
    await engine.execute('INSERT INTO target SELECT x, s FROM ' + source + ' FORMAT CSV', {
      inputData: ',abc\n',
    });
    await engine.execute('INSERT INTO target SETTINGS input_format_defaults_for_omitted_fields=0 ' +
      'SELECT x, s FROM ' + source + ' FORMAT JSONEachRow', { inputData: '{"s":"zero"}\n' });
    const cte = "INSERT INTO target WITH c AS (SELECT * FROM input('x UInt64, s String')) " +
      'SELECT a.x, a.s FROM c a CROSS JOIN c b FORMAT CSV';
    await assert.rejects(() => engine.execute(cte, { inputData: '7,once\n' }), /only once/);
    await engine.execute(cte.replace('c AS (', 'c AS MATERIALIZED (').replace(' FORMAT CSV',
      ' SETTINGS enable_materialized_cte=1 FORMAT CSV'), { inputData: '7,once\n' });
    assert.deepEqual((await engine.execute('SELECT * FROM target ORDER BY id')).rows, [
      { id: 0n, label: 'zero' }, { id: 3n, label: 'abc' }, { id: 5n, label: 'hello' },
      { id: 6n, label: 'world!' }, { id: 7n, label: 'once' },
    ]);
    assert.equal((await engine.execute("DESCRIBE input('x UInt64 DEFAULT 9')")).rows[0].default_expression, '9');
  });
});

test('input scopes stay isolated and honor target privileges', async () => {
  await withServers(async (engine) => {
    await engine.execute('CREATE USER writer');
    await assert.rejects(() => engine.execute(insert + ' FORMAT CSV', { currentUser: 'writer', inputData: '1,a\n' }), /INSERT/);
    await engine.execute('GRANT INSERT ON default.target TO writer');
    await Promise.all(Array.from({ length: 12 }, (_, index) => engine.execute(insert + ' FORMAT CSV', {
      currentUser: 'writer', inputData: index + ',item' + index + '\n',
    })));
    const rows = (await engine.execute('SELECT * FROM target ORDER BY id')).rows;
    assert.deepEqual(rows.map(({ id, label }) => [Number(id), label]),
      Array.from({ length: 12 }, (_, index) => [index * 2, 'ITEM' + index]));
  });
});

test('native ClickHouse client sends input blocks for INSERT SELECT', { skip: !binary }, async () => {
  await withServers(async (engine, _request, port) => {
    const operation = promisify(execFile)(binary, [
      'client', '--host', '127.0.0.1', '--port', String(port), '--query', insert + ' FORMAT CSV',
    ], { timeout: 30_000 });
    operation.child.stdin.end('3,delta\n4,epsilon\n');
    await operation;
    assert.deepEqual((await engine.execute('SELECT * FROM target ORDER BY id')).rows, [
      { id: 6n, label: 'DELTA' }, { id: 8n, label: 'EPSILON' },
    ]);
  });
});
