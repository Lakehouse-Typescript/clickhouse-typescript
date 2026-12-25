import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-core-ops-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('array transformations preserve order, nesting, nulls and inferred types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT arrayReverse([1,2,3]) AS reversed, arraySlice([1,2,3,4],-3,2) AS sliced, " +
      "arrayDistinct([1,2,1,3,2]) AS distinct, arrayUniq([1,2,1,3,2]) AS unique_count, " +
      "arrayUniq(['a','b','a'],[1,2,1]) AS tuple_count, " +
      "arrayZip([1,2],['x','y']) AS zipped, arrayFlatten([[[1,2]],[[3]]]) AS flat, " +
      "arrayPushBack([toUInt8(1)],300) AS pushed, arrayPushFront([1],NULL) AS pushed_null, " +
      "arrayPopBack([1,2,3]) AS pop_back, arrayPopFront([1,2,3]) AS pop_front",
    );
    assert.deepEqual(result.rows[0], {
      reversed: [3, 2, 1], sliced: [2, 3], distinct: [1, 2, 3], unique_count: 3,
      tuple_count: 2, zipped: [[1, 'x'], [2, 'y']], flat: [1, 2, 3], pushed: [1, 300],
      pushed_null: [null, 1], pop_back: [1, 2], pop_front: [2, 3],
    });
    const types = await engine.execute(
      "SELECT toTypeName(arrayZip([1],['x'])) AS zipped, " +
      "toTypeName(arrayPushBack([toUInt8(1)],300)) AS promoted, " +
      "toTypeName(arrayPushFront([1],NULL)) AS nullable, " +
      "toTypeName(arrayFlatten([[[1]]])) AS flat",
    );
    assert.deepEqual(types.rows[0], {
      zipped: 'Array(Tuple(UInt8, String))', promoted: 'Array(UInt16)', nullable: 'Array(Nullable(UInt8))', flat: 'Array(UInt8)',
    });
  });
});

test('array slicing, flattening and unique-count edge cases', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT arraySlice([1,2,3],0,2) AS zero, arraySlice([1,2,3],-9,2) AS early, " +
      "arraySlice([1,2,3,4],2,-1) AS open_end, arrayFlatten([1,2,3]) AS unchanged, " +
      "arrayUniq([toFloat64('nan'),toFloat64('nan'),-0.,0.]) AS float_count, " +
      "arrayDistinct([toFloat64('nan'),toFloat64('nan'),-0.,0.]) AS float_values",
    );
    assert.deepEqual(result.rows[0], {
      zero: [], early: [], open_end: [2, 3], unchanged: [1, 2, 3], float_count: 3,
      float_values: [NaN, -0, 0],
    });
    await assert.rejects(engine.execute('SELECT arrayZip([1],[2,3])'), /different array sizes/);
    await assert.rejects(engine.execute('SELECT arraySlice([1,2],1.5)'), /integer/);
  });
});

test('array core operations match ClickHouse results and types', { skip: !binary }, async () => {
  const expressions = [
    'arrayReverse([1,2,3])',
    'arraySlice([1,2,3,4],-3,2)',
    'arraySlice([1,2,3,4],2,-1)',
    'slice([1,2,3],0,2)',
    'arrayDistinct([1,2,1,3,2])',
    "arrayUniq(['a','b','a'],[1,2,1])",
    "arrayZip([1,2],['x','y'])",
    'arrayFlatten([[[1,2]],[[3]]])',
    'arrayFlatten([[tuple(1,2)],[tuple(3,4)]])',
    'arrayPushBack([toUInt8(1)],300)',
    'arrayPushFront([1],NULL)',
    'arrayPopBack([1,2,3])',
    'arrayPopFront([1,2,3])',
    'arrayPopBack(CAST([],\'Array(UInt8)\'))',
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
