import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionInfo, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore,
} from '../dist/index.js';

test('groupArrayArray flattens arrays and merges bounded states', () => {
  const type = aggregateFunctionDataType('array_concat_agg', ['Array(Nullable(UInt8))']);
  assert.equal(type, 'AggregateFunction(groupArrayArray, Array(Nullable(UInt8)))');
  assert.deepEqual(aggregateFunctionInfo(type), {
    functionName: 'grouparrayarray', argumentTypes: ['Array(Nullable(UInt8))'],
  });

  const state = aggregateFunctionStateForRows(type, [[[1, null, 2]]]);
  assert.equal(Buffer.from(state).toString('hex'), '020102');
  assert.deepEqual(finalizeAggregateFunctionState(type, state), [1, 2]);

  const bounded = aggregateFunctionDataType('groupArrayArray', ['Array(Nullable(UInt8))'], [3n]);
  const left = aggregateFunctionStateForRows(bounded, [[[1, null, 2]]]);
  const right = aggregateFunctionStateForRows(bounded, [[[3, 4]]]);
  assert.deepEqual(finalizeAggregateFunctionState(bounded, mergeAggregateFunctionStates(bounded, left, right)), [1, 2, 3]);

  const conditional = aggregateFunctionDataType('array_concat_aggIf', ['Array(Nullable(UInt8))', 'UInt8']);
  const selected = aggregateFunctionStateForRows(conditional, [[[1, null, 2], 1], [[3, 4], 0]]);
  assert.deepEqual(finalizeAggregateFunctionState(conditional, selected), [1, 2]);
});

test('groupArrayArray SQL supports aliases, limits, combinators, and simple states', async () => {
  const root = await mkdtemp(join(tmpdir(), 'group-array-array-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const source = "(SELECT CAST([1, NULL, 2], 'Array(Nullable(UInt8))') AS arr, 1 AS keep " +
      "UNION ALL SELECT CAST([3, 4], 'Array(Nullable(UInt8))'), 0 " +
      "UNION ALL SELECT CAST([], 'Array(Nullable(UInt8))'), 1)";

    const result = await engine.execute(
      'SELECT groupArrayArray(arr) AS a, array_concat_agg(arr) AS b, ' +
      'array_concat_agg(2)(arr) AS c, groupArrayArrayIf(3)(arr, keep) AS d, ' +
      'array_concat_aggIf(3)(arr, keep) AS e FROM ' + source,
    );
    assert.deepEqual(result.rows[0], { a: [1, 2, 3, 4], b: [1, 2, 3, 4], c: [1, 2], d: [1, 2], e: [1, 2] });

    const states = await engine.execute(
      'SELECT toTypeName(groupArrayArrayState(2)(arr)) AS a, ' +
      'toTypeName(array_concat_aggState(2)(arr)) AS b, ' +
      'toTypeName(array_concat_aggIfState(2)(arr, keep)) AS c, ' +
      'toTypeName(groupArrayArraySimpleState(arr)) AS d, ' +
      'toTypeName(array_concat_aggSimpleState(arr)) AS e, ' +
      'toTypeName(groupArrayArraySimpleStateIf(arr, keep)) AS f, ' +
      'toTypeName(array_concat_aggSimpleStateIf(arr, keep)) AS g FROM ' + source,
    );
    assert.deepEqual(states.rows[0], {
      a: 'AggregateFunction(groupArrayArray(2), Array(Nullable(UInt8)))',
      b: 'AggregateFunction(groupArrayArray(2), Array(Nullable(UInt8)))',
      c: 'AggregateFunction(groupArrayArrayIf(2), Array(Nullable(UInt8)), UInt8)',
      d: 'SimpleAggregateFunction(groupArrayArray, Array(UInt8))',
      e: 'SimpleAggregateFunction(groupArrayArray, Array(UInt8))',
      f: 'SimpleAggregateFunction(groupArrayArray, Array(UInt8))',
      g: 'SimpleAggregateFunction(groupArrayArray, Array(UInt8))',
    });

    const merged = await engine.execute(
      'SELECT array_concat_aggMerge(s) AS a FROM ' +
      `(SELECT array_concat_aggState(arr) AS s FROM ${source} GROUP BY keep)`,
    );
    assert.deepEqual(merged.rows[0].a, [1, 2, 3, 4]);

    const boundedMerge = await engine.execute(
      'SELECT array_concat_aggMerge(2)(s) AS a, ' +
      'toTypeName(array_concat_aggMergeState(2)(s)) AS t FROM ' +
      `(SELECT array_concat_aggState(2)(arr) AS s FROM ${source} GROUP BY keep)`,
    );
    assert.deepEqual(boundedMerge.rows[0], {
      a: [1, 2], t: 'AggregateFunction(groupArrayArray(2), Array(Nullable(UInt8)))',
    });

    const mergeState = await engine.execute(
      'SELECT toTypeName(array_concat_aggMergeState(s)) AS t FROM ' +
      `(SELECT array_concat_aggState(arr) AS s FROM ${source} GROUP BY keep)`,
    );
    assert.equal(mergeState.rows[0].t, 'AggregateFunction(groupArrayArray, Array(Nullable(UInt8)))');

    await engine.execute('CREATE TABLE arrays (id UInt8, values SimpleAggregateFunction(array_concat_agg, Array(UInt8))) ' +
      'ENGINE = AggregatingMergeTree ORDER BY id');
    await engine.execute('INSERT INTO arrays VALUES (1, [1, 2]), (1, [3])');
    await engine.execute('OPTIMIZE TABLE arrays FINAL');
    assert.deepEqual((await engine.execute('SELECT values FROM arrays')).rows[0].values, [1, 2, 3]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('groupArrayArray state bytes match ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  const reference = spawnSync(binary, ['local', '--query',
    'SELECT groupArrayArrayState([toNullable(toUInt8(1)), CAST(NULL AS Nullable(UInt8)), ' +
    'toNullable(toUInt8(2))]) FORMAT RowBinary'], { timeout: 60_000 });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr.toString());
  const type = aggregateFunctionDataType('groupArrayArray', ['Array(Nullable(UInt8))']);
  const state = aggregateFunctionStateForRows(type, [[[1, null, 2]]]);
  assert.deepEqual(Buffer.from(state), reference.stdout);
});
