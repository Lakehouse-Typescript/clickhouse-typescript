import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  ClickHouseEngine, MergeTreeStore, createHttpServer, closeHttpServer, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { lockDataDirectory } from '../dist/server/data-directory-lock.js';

test('a live data directory lock survives a second attempt in the same process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-lock-'));
  const status = join(root, 'status');
  try {
    const stale = process.platform === 'linux' ? `PID: ${process.pid}\nStart: 0\n` : 'incomplete';
    await writeFile(status, stale);
    await writeFile(`${status}.recovery`, stale);
    const unlock = lockDataDirectory(root);
    const owner = await readFile(status, 'utf8');
    assert.throws(() => lockDataDirectory(root), { errorName: 'CANNOT_OPEN_FILE' });
    assert.equal(await readFile(status, 'utf8'), owner);
    unlock();
    const release = lockDataDirectory(root);
    unlock();
    assert.throws(() => lockDataDirectory(root), { errorName: 'CANNOT_OPEN_FILE' });
    release();
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const kind of ['HTTP session', 'HTTP close_session', 'HTTP anonymous', 'Native']) {
  test(`${kind} shutdown waits for temporary session cleanup`, { timeout: 10000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'clickhouse-close-'));
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const native = kind === 'Native';
    const server = native ? createNativeTcpServer(engine) : createHttpServer(engine);
    const close = native ? closeNativeTcpServer : closeHttpServer;
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const release = engine.releaseTemporarySession.bind(engine);
    let releases = 0;
    engine.releaseTemporarySession = async (settings) => {
      releases++;
      started.resolve();
      await gate.promise;
      await release(settings);
    };
    let client;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address();
      if (native) {
        client = createConnection(port, '127.0.0.1');
        await once(server, 'connection');
      } else {
        const params = kind === 'HTTP session' ? 'session_id=test' : kind === 'HTTP close_session' ? 'session_id=test&close_session=1' : '';
        const response = await fetch(`http://127.0.0.1:${port}/?${params}`, {
          method: 'POST', body: 'CREATE TEMPORARY TABLE scratch (x UInt8)',
        });
        assert.equal(response.status, 200, await response.text());
      }
      let closed = false;
      const closing = close(server).then(() => { closed = true; });
      await started.promise;
      await setImmediate();
      assert.equal(closed, false);
      gate.resolve();
      await closing;
      assert.equal(releases, 1);
      assert.deepEqual(await store.listDatabases(), ['default']);
    } finally {
      gate.resolve();
      client?.destroy();
      await close(server);
      await engine.closeReplication();
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('store shutdown waits for open block scans and deferred part removal', { timeout: 10000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-scan-close-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const scan = store.scanBlocks('default', 'events');
  try {
    await engine.execute('CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO events VALUES (1), (2)');
    assert.equal((await scan.next()).done, false);
    await store.truncateTable('default', 'events', { removePartsImmediately: true });
    await engine.closeReplication();
    let closed = false;
    const closing = store.close().then(() => { closed = true; });
    await setImmediate();
    assert.equal(closed, false);
    await scan.return();
    await closing;
    assert.equal(closed, true);
  } finally {
    await scan.return();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
