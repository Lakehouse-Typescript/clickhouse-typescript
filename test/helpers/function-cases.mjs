import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../../dist/index.js';

const SETTINGS = " SETTINGS session_timezone='UTC', enable_ipcrypt=1";

export async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-functions-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

/** Declares a test for each function. A case is [expression, type name, result of toString]. */
export function testFunctionCases(functions) {
  for (const [name, cases] of Object.entries(functions)) {
    test(`${name} matches ClickHouse`, () => withEngine(async (engine) => {
      for (const [expression, type, text] of cases) {
        const { rows } = await engine.execute(
          `SELECT toTypeName(${expression}) AS type, toString(${expression}) AS text${SETTINGS}`);
        assert.deepEqual({ ...rows[0] }, { type, text }, expression);
      }
    }));
  }
}

/** Declares one test for calls that must fail. A case is [expression, error name]. */
export function testFunctionErrors(title, cases) {
  test(title, () => withEngine(async (engine) => {
    for (const [expression, errorName] of cases) {
      await assert.rejects(engine.execute(`SELECT ${expression}${SETTINGS}`), (error) => {
        assert.equal(error.errorName, errorName, `${expression}: ${error.message}`);
        return true;
      });
    }
  }));
}
