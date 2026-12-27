import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, closeNativeTcpServer, createNativeTcpServer } from '../dist/index.js';

test('remote reads table functions of another server and keeps the codes of its errors', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-remote-sources-'));
  const stores = ['near', 'far'].map((name) => new MergeTreeStore(join(root, name)));
  let server;
  try {
    for (const store of stores) await store.open();
    const [near, far] = stores.map((store) => new ClickHouseEngine(store));
    server = createNativeTcpServer(far);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const place = `'127.0.0.1:${server.address().port}'`;
    await far.execute("CREATE TABLE words (k Int32, s String) ENGINE = MergeTree ORDER BY k AS SELECT 1 AS k, 'x' AS s");
    const values = async (sql) => (await near.execute(sql)).rows.map((row) => Object.values(row).map(String));
    const code = async (sql) => near.execute(sql).then(() => undefined, (error) => error.code);

    assert.deepEqual(await values(`SELECT count() FROM remote(${place}, numbers(9))`), [['9']]);
    assert.deepEqual(await values(`SELECT * FROM remote(${place}, view(SELECT number AS x FROM numbers(2))) ORDER BY x`), [['0'], ['1']]);
    assert.deepEqual(await values(`SELECT t.b FROM remote(${place}, format(JSONEachRow, '{"a":1,"b":"y"}')) AS t WHERE t.a = 1`), [['y']]);
    assert.deepEqual(await values(`SELECT * FROM remote(${place}, default.words)`), [['1', 'x']]);
    assert.equal(await code(`SELECT * FROM remote(${place}, default.nope)`), 60);
    assert.equal(await code(`SELECT nope FROM remote(${place}, default.words)`), 47);
    assert.equal(await code(`SELECT * FROM remote(${place}, view(SELECT throwIf(1)))`), 395);
  } finally {
    if (server !== undefined) await closeNativeTcpServer(server);
    await Promise.all(stores.map((store) => store.close()));
    await rm(root, { recursive: true, force: true });
  }
});

test('remote Native reads a single large block with duplicate column names', async () => {
  const { queryNativeRemote } = await import('../dist/protocol/native-client.js');
  const count = 150_000;
  // Serve one block as a remote server with a larger block size would.
  const server = createNativeTcpServer({
    authenticateUser: async () => true,
    databaseExists: async () => true,
    sessionDatabase: () => undefined,
    releaseTemporarySession: async () => {},
    execute: async () => ({
      kind: 'rows', columns: ['x', 'x'], columnTypes: ['UInt32', 'UInt32'],
      rows: Array.from({ length: count }, (_, x) => ({ x })),
      columnValues: Array.from({ length: count }, (_, x) => [x, x + 1]),
    }),
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const remote = { host: '127.0.0.1', port: server.address().port, user: 'default', password: '', secure: false, compression: false };
    const result = await queryNativeRemote(remote, 'SELECT number AS x, number + 1 AS x FROM numbers(150000)');
    assert.equal(result.rows.length, count);
    assert.deepEqual(result.columnValues[0], [0, 1]);
    assert.deepEqual(result.columnValues.at(-1), [count - 1, count]);
  } finally { await closeNativeTcpServer(server); }
});

test('Native reads preserve a split field, simultaneous lookahead and the next packet', async () => {
  const { NativeStreamReader } = await import('../dist/protocol/native-stream-reader.js');
  const chunks = [Buffer.of(3, 1), Buffer.alloc(0), Buffer.of(2), Buffer.of(3, 4, 5, 6)];
  const reader = new class extends NativeStreamReader {
    async nextChunk() {
      if (chunks.length === 0) throw new Error('disconnected');
      return chunks.shift();
    }
  }(8);
  assert.deepEqual(await Promise.all([reader.peekByte(), reader.peekByte()]), [3, 3]);
  reader.skipByte();
  assert.equal((await reader.readBytes(0)).length, 0);
  assert.deepEqual(await reader.readBytes(4), Buffer.of(1, 2, 3, 4));
  assert.deepEqual(reader.peekBytes(), Buffer.of(5, 6));
  await assert.rejects(reader.readBytes(9), /length/);
  assert.deepEqual(await reader.readBytes(2), Buffer.of(5, 6));
  await assert.rejects(reader.readBytes(1), /disconnected/);
});
