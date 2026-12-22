import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-summary-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('array summaries handle values, lambdas, empty inputs and nullable extrema', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arraySum([1,2,3]) AS total, arrayAvg([1,2,3]) AS average, ' +
      'arrayMin([3,1,2]) AS minimum, arrayMax([3,1,2]) AS maximum, ' +
      'arrayProduct([1,2,3]) AS product, arraySum((x,y)->x+y,[1,1],[1,1]) AS paired_sum, ' +
      'arrayAvg((x,y)->x*y,[2,3],[2,3]) AS paired_average, ' +
      'arrayMin(x->x/-1,[4,8,12]) AS lambda_min, ' +
      "arrayMin(CAST([NULL,2,NULL],'Array(Nullable(UInt8))')) AS nullable_min, " +
      "arrayMax(CAST([NULL,NULL],'Array(Nullable(UInt8))')) AS nullable_empty",
    );
    assert.deepEqual(result.rows[0], {
      total: 6n, average: 2, minimum: 1, maximum: 3, product: 6,
      paired_sum: 4n, paired_average: 6.5, lambda_min: -12,
      nullable_min: 2, nullable_empty: null,
    });
    const empty = await engine.execute(
      "SELECT arraySum(CAST([],'Array(UInt8)')) AS total, " +
      "arrayAvg(CAST([],'Array(UInt8)')) AS average, " +
      "arrayProduct(CAST([],'Array(UInt8)')) AS product, " +
      "arrayMin(CAST([],'Array(UInt8)')) AS minimum, " +
      "arrayMax(CAST([],'Array(UInt8)')) AS maximum",
    );
    assert.deepEqual(empty.rows[0], { total: 0n, average: 0, product: 0, minimum: 0, maximum: 0 });
    const types = await engine.execute(
      'SELECT toTypeName(arraySum([1,2])) AS total, toTypeName(arrayAvg([1,2])) AS average, ' +
      'toTypeName(arrayMin([1,2])) AS minimum, toTypeName(arrayProduct([1,2])) AS product, ' +
      'toTypeName(arraySum([true,false])) AS booleans',
    );
    assert.deepEqual(types.rows[0], {
      total: 'UInt64', average: 'Float64', minimum: 'UInt8', product: 'Float64', booleans: 'UInt64',
    });
    await assert.rejects(engine.execute("SELECT arraySum(CAST([1,NULL],'Array(Nullable(UInt8))'))"), /supported Array/);
  });
});

test('array summaries match ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    'arraySum([1,2,3])',
    'arrayAvg([1,2,3])',
    'arrayMin([3,1,2])',
    'arrayMax([3,1,2])',
    'arrayProduct([1,2,3])',
    'arraySum(x->x*2,[1,2,3])',
    'arraySum((x,y)->x+y,[1,1],[1,1])',
    'arrayAvg((x,y)->x*y,[2,3],[2,3])',
    'arrayMin(x->x/-1,[4,8,12])',
    'arrayMax((x,y)->x/y,[4,8,12],[1,2,1])',
    'arraySum([toFloat32(1),toFloat32(2)])',
    'arraySum([true,false])',
    'arrayAvg([toDecimal32(125,2),toDecimal32(175,2)])',
    'arrayMin([toFloat64(\'nan\'),1.])',
    'arrayMax([toFloat64(\'nan\'),1.])',
    "arrayMin(CAST([NULL,2,NULL],'Array(Nullable(UInt8))'))",
    "arrayMax(CAST([NULL,NULL],'Array(Nullable(UInt8))'))",
    "arraySum(CAST([],'Array(UInt8)'))",
    "arrayAvg(CAST([],'Array(UInt8)'))",
    "arrayProduct(CAST([],'Array(UInt8)'))",
    "arrayMin(CAST([],'Array(UInt8)'))",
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
