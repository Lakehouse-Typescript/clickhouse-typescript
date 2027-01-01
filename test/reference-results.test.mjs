import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, closeHttpServer, createHttpServer, MergeTreeStore } from '../dist/index.js';

// The answers were recorded from ClickHouse 26.10 with scripts/record-reference-results.mjs. A number is the code of an error.
const directory = new URL('./fixtures/reference/', import.meta.url);

for (const file of await readdir(directory)) {
  test(`queries about ${file.slice(0, -5).replaceAll('-', ' ')} answer like ClickHouse`, async (t) => {
    // Yearless inputs use the query date. Replay them in the reference capture year.
    t.mock.method(Date, 'now', () => Date.UTC(2026, 11, 31, 12));
    const expected = JSON.parse(await readFile(new URL(file, directory), 'utf8'));
    const root = await mkdtemp(join(tmpdir(), 'clickhouse-reference-'));
    const store = new MergeTreeStore(root);
    await store.open();
    const server = createHttpServer(new ClickHouseEngine(store));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = `http://127.0.0.1:${server.address().port}/?default_format=TabSeparatedWithNamesAndTypes&session_timezone=UTC`;
      const actual = {};
      for (const query of Object.keys(expected)) {
        const response = await fetch(url, { method: 'POST', body: query });
        const text = await response.text();
        actual[query] = response.ok ? text : Number(/^Code: (\d+)/.exec(text)?.[1]);
      }
      assert.deepEqual(actual, expected);
    } finally {
      await closeHttpServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });
}
