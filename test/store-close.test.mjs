import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function filesOf(directory) {
  return (await readdir(directory, { recursive: true })).sort();
}

test('a closed store has finished its merges and writes nothing any more', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-store-close-'));
  try {
    const store = new MergeTreeStore(root, { oldPartsLifetimeSeconds: 0 });
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE t (k UInt32) ENGINE = MergeTree ORDER BY k');
    for (let part = 0; part < 12; part += 1) await engine.execute(`INSERT INTO t SELECT number FROM numbers(${part * 100}, 100)`);
    await Promise.all([engine.closeReplication(), store.close()]);
    const files = await filesOf(root);
    assert.deepEqual(files.filter((name) => /tmp/.test(name)), []);
    await delay(200);
    assert.deepEqual(await filesOf(root), files);
    await assert.rejects(engine.execute('SELECT count() FROM t'), /open/);

    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const { rows } = await new ClickHouseEngine(reopened).execute('SELECT count() AS c, sum(k) AS s FROM t');
    assert.deepEqual(rows.map(({ c, s }) => [Number(c), Number(s)]), [[1200, 719400]]);
    await reopened.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
