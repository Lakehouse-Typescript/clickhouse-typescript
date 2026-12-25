import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../../dist/index.js';
import { formatResult } from '../../dist/protocol/text-formats.js';

export async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-aggregates-'));
  const store = new MergeTreeStore(root);
  try {
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The result of a query in the TabSeparated format, without the last line end. */
export async function queryText(engine, sql) {
  const { body } = formatResult(await engine.execute(sql), 'TabSeparated', 0);
  return body.toString().replace(/\n$/, '');
}

/** Checks queries against text or `[errorName, message]` that was copied from ClickHouse 26.10.2.103. */
export async function checkCases(engine, cases) {
  for (const [sql, expected] of cases) {
    if (typeof expected === 'string') {
      assert.equal(await queryText(engine, sql), expected, sql);
      continue;
    }
    const [errorName, message] = expected;
    await assert.rejects(async () => queryText(engine, sql), (error) => {
      assert.equal(error.errorName, errorName, `${sql}: ${error.message}`);
      assert.equal(error.message, message, sql);
      return true;
    }, sql);
  }
}

/** One test for each function: `{ name: cases }`. */
export function testCases(groups) {
  for (const [name, cases] of Object.entries(groups)) {
    test(name, async () => { await withEngine(async (engine) => { await checkCases(engine, cases); }); });
  }
}
