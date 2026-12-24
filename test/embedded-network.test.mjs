import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

test('embedded SQL runs when interface enumeration is unavailable', async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), 'clickhouse-embedded-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root);
  await store.open();
  const interfaces = t.mock.method(os, 'networkInterfaces', () => {
    throw new Error('interface enumeration unavailable');
  });
  syncBuiltinESMExports();
  try {
    const engine = new ClickHouseEngine(store);
    t.after(() => engine.closeReplication());
    assert.deepEqual((await engine.execute('SELECT 42 AS answer')).rows, [{ answer: 42 }]);
    assert.equal(interfaces.mock.callCount(), 0);
  } finally {
    interfaces.mock.restore();
    syncBuiltinESMExports();
  }
});
