import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-ordering-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('array sorting and extrema indexes preserve source values and tie order', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arraySort([4,1,3,2]) AS ascending, arrayReverseSort([4,1,3,2]) AS descending, ' +
      'arraySort(x->x%2,[1,2,3,4]) AS keyed, arrayReverseSort(x->x%2,[1,2,3,4]) AS reverse_keyed, ' +
      'arraySort((x,y)->y,[10,20,30],[2,1,2]) AS paired, ' +
      'arrayReverseSort((x,y)->y,[10,20,30],[2,1,2]) AS reverse_paired, ' +
      'arrayMinIndex([5,3,3,7]) AS min_index, arrayMaxIndex([5,7,7,3]) AS max_index, ' +
      "arrayMinIndex(CAST([NULL,2,NULL],'Array(Nullable(UInt8))')) AS nullable_min_index, " +
      "arrayMaxIndex(CAST([NULL,NULL],'Array(Nullable(UInt8))')) AS null_index, " +
      'arrayMinIndex(CAST([] AS Array(UInt8))) AS empty_index, ' +
      'arrayEnumerateUniq([1,1,1,2,2,2],[1,1,2,1,1,2]) AS unique_positions',
    );
    assert.deepEqual(result.rows[0], {
      ascending: [1,2,3,4], descending: [4,3,2,1], keyed: [2,4,1,3], reverse_keyed: [1,3,2,4],
      paired: [20,10,30], reverse_paired: [10,30,20], min_index: 2, max_index: 2,
      nullable_min_index: 2, null_index: 1, empty_index: 0, unique_positions: [1,2,1,1,2,1],
    });
    const types = await engine.execute(
      'SELECT toTypeName(arraySort([2,1])) AS sorted, ' +
      'toTypeName(arrayMinIndex([2,1])) AS min_index, ' +
      'toTypeName(arrayEnumerateUniq([1,1])) AS enumerated',
    );
    assert.deepEqual(types.rows[0], {
      sorted: 'Array(UInt8)', min_index: 'UInt32', enumerated: 'Array(UInt32)',
    });
  });
});

test('array sorting places infinities, NaN and null in ClickHouse order', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT arraySort([1,toFloat64('nan'),2,NULL,3,toFloat64('nan'),-4,toFloat64('inf'),toFloat64('-inf')]) AS ascending, " +
      "arrayReverseSort([1,toFloat64('nan'),2,NULL,3,toFloat64('nan'),-4,toFloat64('inf'),toFloat64('-inf')]) AS descending",
    );
    assert.deepEqual(result.rows[0], {
      ascending: [-Infinity,-4,1,2,3,Infinity,NaN,NaN,null],
      descending: [Infinity,3,2,1,-4,-Infinity,NaN,NaN,null],
    });
  });
});

test('array ordering operations match ClickHouse results and types', { skip: !binary }, async () => {
  const expressions = [
    'arraySort([4,1,3,2])',
    'arrayReverseSort([4,1,3,2])',
    'arraySort(x->x%2,[1,2,3,4])',
    'arrayReverseSort(x->x%2,[1,2,3,4])',
    'arraySort((x,y)->y,[10,20,30],[2,1,2])',
    'arrayReverseSort((x,y)->y,[10,20,30],[2,1,2])',
    'arrayMinIndex([5,3,3,7])',
    'arrayMaxIndex([5,7,7,3])',
    "arrayMinIndex(CAST([NULL,2,NULL],'Array(Nullable(UInt8))'))",
    "arrayMaxIndex(CAST([NULL,NULL],'Array(Nullable(UInt8))'))",
    "arrayMinIndex(CAST([] AS Array(UInt8)))",
    'arrayEnumerateUniq([1,1,1,2,2,2],[1,1,2,1,1,2])',
    "arraySort([1,toFloat64('nan'),2,NULL,3,toFloat64('nan'),-4,toFloat64('inf'),toFloat64('-inf')])",
    "arrayReverseSort([1,toFloat64('nan'),2,NULL,3,toFloat64('nan'),-4,toFloat64('inf'),toFloat64('-inf')])",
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
