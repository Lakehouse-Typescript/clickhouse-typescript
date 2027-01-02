import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-remove-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayRemove removes every matching value and preserves the source type', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT arrayRemove([1,2,2,3],2) AS values, array_remove(['a',NULL,'b',NULL],NULL) AS nulls, " +
      'arrayRemove([1,2],2.0) AS mixed_type, ' +
      "arrayRemove([-0.,0.,1.],-0.) AS signed_zero, " +
      "arrayRemove([toFloat64('nan'),toFloat64('nan'),1.],toFloat64('nan')) AS nan_values",
    );
    assert.deepEqual(result.rows[0], {
      values: [1,3], nulls: ['a','b'], mixed_type: [1], signed_zero: [1], nan_values: [NaN,NaN,1],
    });
    const types = await engine.execute(
      'SELECT toTypeName(arrayRemove([1,2],2)) AS removed, ' +
      'toTypeName(arrayRemoveAt([1,2],2)) AS removed_at',
    );
    assert.deepEqual(types.rows[0], { removed: 'Array(UInt8)', removed_at: 'Array(UInt8)' });
  });
});

test('arrayRemoveAt supports positive and negative indexes with bounds checks', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayRemoveAt([1,2,3,4],2) AS second, arrayRemoveAt([1,2,3,4],-1) AS last, ' +
      'arrayRemoveAt([1,2,3,4],10) AS outside, arrayRemoveAt([1,2,3,4],-5) AS negative_outside, ' +
      'arrayRemoveAt([],1) AS empty_array',
    );
    assert.deepEqual(result.rows[0], {
      second: [1,3,4], last: [1,2,3], outside: [1,2,3,4], negative_outside: [1,2,3,4], empty_array: [],
    });
    const missing = await engine.execute('SELECT arrayRemoveAt(NULL,1) AS v, toTypeName(arrayRemoveAt(NULL,1)) AS t');
    assert.deepEqual(missing.rows, [{ v: null, t: 'Nullable(Nothing)' }]);
    await assert.rejects(engine.execute('SELECT arrayRemoveAt([1,2,3],0)'), /1-based/);
    await assert.rejects(engine.execute('SELECT arrayRemoveAt([1,2,3],CAST(1 AS Nullable(Int64)))'), /non-nullable/);
  });
});

test('array removal functions match ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    'arrayRemove([1,2,2,3],2)',
    "array_remove(['a',NULL,'b',NULL],NULL)",
    'arrayRemove([1,2],2.0)',
    'arrayRemove([-0.,0.,1.],-0.)',
    "arrayRemove([toFloat64('nan'),toFloat64('nan'),1.],toFloat64('nan'))",
    'arrayRemoveAt([1,2,3,4],2)',
    'arrayRemoveAt([1,2,3,4],-1)',
    'arrayRemoveAt([1,2,3,4],10)',
    'arrayRemoveAt([1,2,3,4],-5)',
    'arrayRemoveAt([],1)',
    'arrayRemoveAt(CAST([NULL,1,NULL],\'Array(Nullable(UInt8))\'),2)',
  ];
  const serialize = (value) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? Number(item) : item);
  await withEngine(async (engine) => {
    for (const expression of expressions) {
      const query = `SELECT ${expression} AS value,toTypeName(${expression}) AS type`;
      const reference = spawnSync(binary, [
        'local', '--query', `${query} SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow`,
      ], { timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr.toString());
      const expected = JSON.parse(reference.stdout.toString());
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(serialize(actual), serialize(expected), expression);
    }
  });
});
