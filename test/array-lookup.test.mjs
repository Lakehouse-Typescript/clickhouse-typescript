import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-lookup-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('array lookup, membership, and nullable indexing handle nulls and common types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT indexOf([5,4,1,3],3) AS position, countEqual([1,3,NULL,NULL],NULL) AS null_count, ' +
      'hasAll([],[]) AS empty_subset, hasAll([1,NULL],[NULL]) AS null_subset, ' +
      'hasAny([1],[NULL]) AS no_overlap, hasAny([1.0,2],[1]) AS numeric_overlap, ' +
      'arrayElementOrNull([1,2],[0,1,3]) AS nullable_indexes, ' +
      "arrayElementOrNull(map('a',1),'missing') AS missing_map_value, " +
      'arrayElementOrNull([[1],[2]],9) AS nested_default',
    );
    assert.deepEqual(result.rows[0], {
      position: 4n, null_count: 2n, empty_subset: 1, null_subset: 1, no_overlap: 0, numeric_overlap: 1,
      nullable_indexes: [null, 1, null], missing_map_value: null, nested_default: [],
    });
    const types = await engine.execute(
      "SELECT toTypeName(indexOf([1,2],2)) AS position, " +
      "toTypeName(countEqual([1,2],2)) AS count, " +
      "toTypeName(arrayElementOrNull([1,2],3)) AS nullable_index",
    );
    assert.deepEqual(types.rows[0], {
      position: 'UInt64', count: 'UInt64', nullable_index: 'Nullable(UInt8)',
    });
    await assert.rejects(engine.execute("SELECT hasAll([1],['a'])"), /incompatible/);
  });
});

test('float NaN follows ClickHouse comparison and lookup behavior', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toFloat64('nan')=toFloat64('nan') AS equal, " +
      "toFloat64('nan')!=toFloat64('nan') AS not_equal, " +
      "toFloat64('nan')<1. AS less, toFloat64('nan')>1. AS greater, " +
      "isNull(nullIf(toFloat64('nan'),toFloat64('nan'))) AS nullif_is_null, " +
      "has([toFloat64('nan')],toFloat64('nan')) AS has_nan, " +
      "indexOf([toFloat64('nan')],toFloat64('nan')) AS index_nan, " +
      "countEqual([toFloat64('nan'),toFloat64('nan')],toFloat64('nan')) AS count_nan, " +
      "[toFloat64('nan')]=[toFloat64('nan')] AS array_equal, " +
      "has([1.0],toFloat64('nan')) AS finite_has_nan",
    );
    assert.deepEqual(result.rows[0], {
      equal: 0, not_equal: 1, less: 0, greater: 0, nullif_is_null: 0, has_nan: 0, index_nan: 0n,
      count_nan: 0n, array_equal: 1, finite_has_nan: 0,
    });
  });
});

test('array lookup and membership results match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    'indexOf([5,4,1,3],3)',
    'indexOf([1,3,NULL,NULL],NULL)',
    'countEqual([1,3,NULL,NULL],NULL)',
    'hasAll([],[])',
    'hasAll([1,NULL],[NULL])',
    'hasAny([1],[NULL])',
    'hasAny([1.0,2],[1])',
    'arrayElementOrNull([1,2],0)',
    'arrayElementOrNull([1,2],-1)',
    'arrayElementOrNull([1,2],[0,1,3])',
    "arrayElementOrNull(map('a',1),'missing')",
    'arrayElementOrNull([[1],[2]],9)',
    "has([toFloat64('nan')],toFloat64('nan'))",
    "indexOf([toFloat64('nan')],toFloat64('nan'))",
    "countEqual([toFloat64('nan'),toFloat64('nan')],toFloat64('nan'))",
    "toFloat64('nan')=toFloat64('nan')",
    "toFloat64('nan')!=toFloat64('nan')",
    "[toFloat64('nan')]=[toFloat64('nan')]",
    "isNull(nullIf(toFloat64('nan'),toFloat64('nan')))",
  ];
  await withEngine(async (engine) => {
    for (const expression of expressions) {
      const query = `SELECT ${expression} AS value,toTypeName(${expression}) AS type`;
      const reference = spawnSync(binary, [
        'local', '--query', `${query} SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow`,
      ], { timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr.toString());
      const expected = JSON.parse(reference.stdout.toString());
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(
        JSON.stringify(actual, (_key, value) => typeof value === 'bigint' ? Number(value) : value),
        JSON.stringify(expected),
        expression,
      );
    }
  });
});
