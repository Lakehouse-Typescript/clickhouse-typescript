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
