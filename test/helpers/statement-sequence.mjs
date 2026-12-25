import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../../dist/index.js';
import { describeError } from '../../dist/error-classification.js';
import { formatResult } from '../../dist/protocol/text-formats.js';

const DATABASE = 'demo';

async function outcome(engine, sql) {
  try {
    const result = await engine.execute(sql, { defaultDatabase: DATABASE });
    const format = /\bFORMAT (\w+)$/.exec(sql)?.[1] ?? 'TabSeparatedRaw';
    return formatResult(result, format, 0).body.toString().trimEnd();
  } catch (error) {
    return describeError(error).code;
  }
}

/**
 * Runs statements in order in an empty database. Every step is [statement, text in the format TabSeparatedRaw] or
 * [statement, error code]; the expected values are the ones of ClickHouse 26.10.
 */
export function testStatements(name, steps) {
  test(name, async () => {
    const root = await mkdtemp(join(tmpdir(), 'clickhouse-statements-'));
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    try {
      await engine.execute(`CREATE DATABASE ${DATABASE}`);
      for (const [sql, expected] of steps) assert.deepEqual(await outcome(engine, sql), expected, sql);
    } finally {
      await engine.closeReplication();
      await store.close?.();
      await rm(root, { recursive: true, force: true });
    }
  });
}
