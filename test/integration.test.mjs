import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ClickHouseEngine, MergeTreeStore, createHttpServer, closeHttpServer,
  createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { insertNativeRemote, queryNativeRemote } from '../dist/protocol/native-client.js';

async function createEngine(root) {
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  return new ClickHouseEngine(store);
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('MergeTree data and delete masks survive reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-persistence-'));
  try {
    const engine = await createEngine(root);
    await engine.execute('CREATE TABLE events (id UInt64, label String) ENGINE = MergeTree ORDER BY id');
    await engine.execute("INSERT INTO events VALUES (1, 'a'), (2, 'b'), (3, 'c')");
    await engine.execute('DELETE FROM events WHERE id = 2');
    const reopened = await createEngine(root);
    assert.deepEqual(
      (await reopened.execute('SELECT id, label FROM events ORDER BY id')).rows,
      [{ id: 1n, label: 'a' }, { id: 3n, label: 'c' }],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP sessions and Native TCP share persistent data', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-servers-'));
  let http;
  let native;
  try {
    const engine = await createEngine(root);
    http = createHttpServer(engine);
    native = createNativeTcpServer(engine);
    const httpPort = await listen(http);
    const nativePort = await listen(native);
    const request = async (sql, session) => {
      const url = new URL(`http://127.0.0.1:${httpPort}/`);
      if (session) url.searchParams.set('session_id', session);
      return fetch(url, { method: 'POST', body: sql });
    };
    assert.equal((await request('CREATE TABLE events (id UInt64, label String) ENGINE = MergeTree ORDER BY id')).status, 200);
    const replica = {
      host: '127.0.0.1', port: nativePort, user: 'default', password: '', secure: false, compression: false,
    };
    await insertNativeRemote(replica, 'INSERT INTO events VALUES', ['id', 'label'], ['UInt64', 'String'], [
      { id: 7n, label: 'native' },
    ]);
    const response = await request('SELECT id, label FROM events FORMAT JSONEachRow');
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse((await response.text()).trim()), { id: 7, label: 'native' });
    assert.deepEqual((await queryNativeRemote(replica, 'SELECT id, label FROM events')).rows, [
      { id: 7n, label: 'native' },
    ]);
    assert.equal((await request('CREATE TEMPORARY TABLE scratch (n UInt8) ENGINE = Memory', 'one')).status, 200);
    assert.equal((await request('INSERT INTO scratch VALUES (9)', 'one')).status, 200);
    assert.equal((await request('SELECT n FROM scratch', 'one')).status, 200);
    assert.equal((await request('SELECT n FROM scratch', 'two')).status, 404);
  } finally {
    if (http) await closeHttpServer(http);
    if (native) await closeNativeTcpServer(native);
    await rm(root, { recursive: true, force: true });
  }
});

test('Decimal precision survives storage and Native transport', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-decimal-'));
  let native;
  try {
    const engine = await createEngine(root);
    await engine.execute('CREATE TABLE amounts (id UInt8, amount Decimal(5, 2)) ENGINE = MergeTree ORDER BY id');
    await engine.execute("INSERT INTO amounts VALUES (1, '123456.78'), (2, '1.25')");
    const reopened = await createEngine(root);
    const result = await reopened.execute('SELECT amount FROM amounts ORDER BY id');
    assert.deepEqual(result.columnTypes, ['Decimal(5, 2)']);
    assert.deepEqual(result.rows, [{ amount: 12345678n }, { amount: 125n }]);
    native = createNativeTcpServer(reopened);
    const port = await listen(native);
    const remote = { host: '127.0.0.1', port, user: 'default', password: '', secure: false, compression: false };
    const received = await queryNativeRemote(remote, 'SELECT amount FROM amounts ORDER BY id');
    assert.deepEqual(received.columnTypes, ['Decimal(5, 2)']);
    assert.deepEqual(received.rows, [{ amount: '123456.78' }, { amount: '1.25' }]);
  } finally {
    if (native) await closeNativeTcpServer(native);
    await rm(root, { recursive: true, force: true });
  }
});

test('conditional aggregate states survive merges and Native transport', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-conditional-'));
  let native;
  try {
    const engine = await createEngine(root);
    await engine.execute('CREATE TABLE states (id UInt8, s AggregateFunction(minIf, UInt64, UInt8)) ' +
      'ENGINE = AggregatingMergeTree ORDER BY id');
    await engine.execute('INSERT INTO states SELECT toUInt8(1), minIfState(number,number%2=0) FROM numbers(5)');
    await engine.execute('INSERT INTO states SELECT toUInt8(1), minIfState(number+10,number%2=0) FROM numbers(5)');
    await engine.execute('OPTIMIZE TABLE states FINAL');
    const reopened = await createEngine(root);
    native = createNativeTcpServer(reopened);
    const port = await listen(native);
    const remote = { host: '127.0.0.1', port, user: 'default', password: '', secure: false, compression: false };
    assert.deepEqual((await queryNativeRemote(remote, 'SELECT minIfMerge(s) AS n FROM states')).rows, [{ n: 0n }]);
  } finally {
    if (native) await closeNativeTcpServer(native);
    await rm(root, { recursive: true, force: true });
  }
});

test('nullable tuples survive storage and Native transport', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-tuples-'));
  let native;
  let http;
  try {
    const engine = await createEngine(root);
    await engine.execute('CREATE TABLE tuples (id UInt8, value Nullable(Tuple(UInt64, String))) ENGINE = MergeTree ORDER BY id');
    await engine.execute("INSERT INTO tuples VALUES (1, (42, 'a')), (2, NULL)");
    const reopened = await createEngine(root);
    native = createNativeTcpServer(reopened);
    const port = await listen(native);
    const remote = { host: '127.0.0.1', port, user: 'default', password: '', secure: false, compression: false };
    assert.deepEqual((await queryNativeRemote(remote, 'SELECT value FROM tuples ORDER BY id')).rows, [
      { value: [42n, 'a'] }, { value: null },
    ]);
    http = createHttpServer(reopened);
    const httpPort = await listen(http);
    const json = await fetch(`http://127.0.0.1:${httpPort}/`, {
      method: 'POST', body: 'SELECT value FROM tuples ORDER BY id FORMAT JSONEachRow',
    });
    assert.equal(await json.text(), '{"value":[42,"a"]}\n{"value":null}\n');
    const tsv = await fetch(`http://127.0.0.1:${httpPort}/`, {
      method: 'POST', body: 'SELECT value FROM tuples ORDER BY id FORMAT TSV',
    });
    assert.equal(await tsv.text(), "(42,'a')\n\\N\n");
  } finally {
    if (native) await closeNativeTcpServer(native);
    if (http) await closeHttpServer(http);
    await rm(root, { recursive: true, force: true });
  }
});

test('Dynamic Decimal values survive storage and Native transport', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-dynamic-decimal-'));
  let native;
  try {
    const engine = await createEngine(root);
    await engine.execute('CREATE TABLE values_table (id UInt8, value Dynamic) ENGINE = MergeTree ORDER BY id');
    await engine.execute("INSERT INTO values_table SELECT 1, CAST(CAST('1.25' AS Decimal(5, 2)) AS Dynamic)");
    const reopened = await createEngine(root);
    const query = "SELECT dynamicType(value) AS type, toString(dynamicElement(value, 'Decimal(5, 2)')) AS amount FROM values_table";
    assert.deepEqual((await reopened.execute(query)).rows, [{ type: 'Decimal(5, 2)', amount: '1.25' }]);
    native = createNativeTcpServer(reopened);
    const port = await listen(native);
    const remote = { host: '127.0.0.1', port, user: 'default', password: '', secure: false, compression: false };
    assert.deepEqual((await queryNativeRemote(remote, query)).rows, [{ type: 'Decimal(5, 2)', amount: '1.25' }]);
  } finally {
    if (native) await closeNativeTcpServer(native);
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP JSON renders named map entries from arrayJoin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-map-'));
  let http;
  try {
    const engine = await createEngine(root);
    http = createHttpServer(engine);
    const port = await listen(http);
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      body: "SELECT arrayJoin(map('a', 1, 'b', 2)) AS entry FORMAT JSONEachRow",
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.text()).trim().split('\n').map((line) => JSON.parse(line)), [
      { entry: { keys: 'a', values: 1 } }, { entry: { keys: 'b', values: 2 } },
    ]);
  } finally {
    if (http) await closeHttpServer(http);
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP inserts accept settings before input formats', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-input-'));
  let http;
  try {
    const engine = await createEngine(root);
    await engine.execute('CREATE TABLE input (n UInt8) ENGINE = Memory');
    http = createHttpServer(engine);
    const port = await listen(http);
    const url = new URL(`http://127.0.0.1:${port}/`);
    url.searchParams.set('query', 'INSERT INTO input SETTINGS input_format_values_interpret_expressions = 1 FORMAT Values');
    assert.equal((await fetch(url, { method: 'POST', body: '(1 + 1), (3)' })).status, 200);
    url.searchParams.delete('query');
    assert.equal((await fetch(url, { method: 'POST', body: 'INSERT INTO input FORMAT JSONEachRow\n{"n":4}\n' })).status, 200);
    assert.deepEqual((await engine.execute('SELECT n FROM input ORDER BY n')).rows, [{ n: 2 }, { n: 3 }, { n: 4 }]);
  } finally {
    if (http) await closeHttpServer(http);
    await rm(root, { recursive: true, force: true });
  }
});

test('range limits are scoped to HTTP and Native queries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-range-settings-'));
  let http;
  let native;
  try {
    const engine = await createEngine(root);
    http = createHttpServer(engine);
    native = createNativeTcpServer(engine);
    const httpPort = await listen(http);
    const nativePort = await listen(native);
    const url = new URL(`http://127.0.0.1:${httpPort}/`);
    url.searchParams.set('function_range_max_elements_in_block', '2');
    assert.equal((await fetch(url, { method: 'POST', body: 'SELECT range(3)' })).status, 400);
    url.searchParams.set('function_range_max_elements_in_block', '3');
    assert.equal((await fetch(url, { method: 'POST', body: 'SELECT range(3)' })).status, 200);
    const replica = { host: '127.0.0.1', port: nativePort, user: 'default', password: '', secure: false, compression: false };
    await assert.rejects(queryNativeRemote(replica, 'SELECT range(3) AS r', [
      { name: 'function_range_max_elements_in_block', value: '2', important: true },
    ]));
    assert.deepEqual((await queryNativeRemote(replica, 'SELECT range(3) AS r', [
      { name: 'function_range_max_elements_in_block', value: '3', important: true },
    ])).rows, [{ r: [0, 1, 2] }]);
    assert.deepEqual((await engine.execute('SELECT range(3) AS r')).rows, [{ r: [0, 1, 2] }]);
  } finally {
    if (http) await closeHttpServer(http);
    if (native) await closeNativeTcpServer(native);
    await rm(root, { recursive: true, force: true });
  }
});
