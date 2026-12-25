import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, closeHttpServer, createHttpServer, MergeTreeStore } from '../dist/index.js';
import { runSequence } from './helpers/sequences.mjs';

// The answers were recorded from ClickHouse 26.10 with scripts/record-reference-sequences.mjs. A number is the code of an error.
const directory = new URL('./fixtures/sequences/', import.meta.url);

for (const file of await readdir(directory)) {
  test(`statements about ${file.slice(0, -5).replaceAll('-', ' ')} act like in ClickHouse`, async () => {
    const expected = JSON.parse(await readFile(new URL(file, directory), 'utf8'));
    const root = await mkdtemp(join(tmpdir(), 'clickhouse-sequence-'));
    const store = new MergeTreeStore(root);
    await store.open();
    const server = createHttpServer(new ClickHouseEngine(store));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = `http://127.0.0.1:${server.address().port}/`;
      assert.deepEqual(await runSequence(url, 'sequence', expected.map(([statement]) => statement)), expected);
    } finally {
      await closeHttpServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });
}
