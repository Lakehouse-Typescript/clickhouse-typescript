import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-set-ops-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('array set operations preserve difference order and unique set values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayIntersect([3,1,2,1],[2,3,4,2]) AS intersection, ' +
      'arrayExcept([3,1,2,1],[2,3]) AS difference, ' +
      'arrayUnion([3,1,2,1],[2,3,4,2]) AS union_values, ' +
      'array_union([2,3],[3,4]) AS union_alias, ' +
      'arraySymmetricDifference([1,2,3],[2,3,4],[3,4,5]) AS symmetric_difference, ' +
      'arrayJaccardIndex([1,1,2],[2,2,3]) AS similarity',
    );
    assert.deepEqual(result.rows[0], {
      intersection: [3,2], difference: [1,1], union_values: [3,1,2,4], union_alias: [2,3,4],
      symmetric_difference: [1,2,4,5], similarity: 1 / 3,
    });
  });
});

test('array set operations support nullable values and NaN keys', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayIntersect([NULL,1],[NULL,2]) AS nullable_intersection, ' +
      'arrayExcept([1,NULL,2,NULL],[NULL,2]) AS nullable_difference, ' +
      'arrayUnion([NULL,1],[1,NULL,2]) AS nullable_union, ' +
      "arrayIntersect([toFloat64('nan'),1.],[toFloat64('nan')]) AS nan_intersection, " +
      "arrayExcept([toFloat64('nan'),toFloat64('nan'),1.],[toFloat64('nan')]) AS nan_difference, " +
      "arrayUnion([toFloat64('nan'),toFloat64('nan'),1.],[toFloat64('nan')]) AS nan_union",
    );
    const row = result.rows[0];
    assert.deepEqual(row.nullable_intersection, [null]);
    assert.deepEqual(row.nullable_difference, [1]);
    assert.deepEqual(row.nullable_union, [null,1,2]);
    assert.deepEqual(row.nan_intersection, [NaN]);
    assert.deepEqual(row.nan_difference, [1]);
    assert.deepEqual(row.nan_union, [NaN,1]);
  });
});

test('array set operation result types and empty arrays match ClickHouse', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT toTypeName(arrayExcept([toInt16(1)],[toInt16(2)])) AS except_type, ' +
      'toTypeName(arrayIntersect([], [1])) AS empty_intersection_type, ' +
      'toTypeName(arrayUnion([], [1])) AS union_type, ' +
      'toTypeName(arrayUnion([1],[2.0])) AS mixed_union_type, ' +
      'toTypeName(arrayJaccardIndex([1],[1.0])) AS jaccard_type, ' +
      'arrayIntersect([], [1]) AS empty_intersection, arrayUnion([], [1]) AS empty_union, ' +
      'arrayJaccardIndex(CAST([] AS Array(UInt8)),CAST([] AS Array(UInt8))) AS empty_jaccard',
    );
    assert.deepEqual(result.rows[0], {
      except_type: 'Array(Int16)', empty_intersection_type: 'Array(Nothing)', union_type: 'Array(UInt8)',
      mixed_union_type: 'Array(Float64)', jaccard_type: 'Float64', empty_intersection: [], empty_union: [1],
      empty_jaccard: NaN,
    });
    await assert.rejects(
      engine.execute('SELECT arrayExcept([toInt32(1)],[toInt64(1)])'),
      /same type/,
    );
  });
});

test('array set operations match ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    { sql: 'arrayIntersect([3,1,2,1],[2,3,4,2])', unordered: true },
    { sql: 'arrayIntersect([1,2,3],[2,3,4],[3,4,5])', unordered: true },
    { sql: 'arrayExcept([3,1,2,1],[2,3])', unordered: false },
    { sql: 'arrayUnion([3,1,2,1],[2,3,4,2])', unordered: true },
    { sql: 'array_union([2,3],[3,4])', unordered: true },
    { sql: 'arraySymmetricDifference([1,2,3],[2,3,4],[3,4,5])', unordered: true },
    { sql: 'arrayJaccardIndex([1,1,2],[2,2,3])', unordered: false },
    { sql: 'arrayJaccardIndex(CAST([] AS Array(UInt8)),CAST([] AS Array(UInt8)))', unordered: false },
    { sql: 'arrayIntersect([NULL,1],[NULL,2])', unordered: true },
    { sql: 'arrayExcept([1,NULL,2,NULL],[NULL,2])', unordered: false },
    { sql: 'arrayUnion([NULL,1],[1,NULL,2])', unordered: true },
    { sql: "arrayIntersect([toFloat64('nan'),1.],[toFloat64('nan')])", unordered: true },
    { sql: "arrayExcept([toFloat64('nan'),toFloat64('nan'),1.],[toFloat64('nan')])", unordered: false },
    { sql: "arrayUnion([toFloat64('nan'),toFloat64('nan'),1.],[toFloat64('nan')])", unordered: true },
    { sql: 'arrayUnion([1],[2.0])', unordered: true },
    { sql: 'arrayIntersect([], [1])', unordered: true },
  ];
  const serialize = (value) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? Number(item) : item);
  await withEngine(async (engine) => {
    for (const { sql, unordered } of expressions) {
      const query = `SELECT ${sql} AS value,toTypeName(${sql}) AS type`;
      const reference = spawnSync(binary, [
        'local', '--query', `${query} SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow`,
      ], { timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr.toString());
      const expected = JSON.parse(reference.stdout.toString());
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(actual.type, expected.type, sql);
      if (unordered && Array.isArray(actual.value) && Array.isArray(expected.value)) {
        assert.deepEqual(actual.value.map(serialize).sort(), expected.value.map(serialize).sort(), sql);
      } else {
        assert.equal(serialize(actual.value), serialize(expected.value), sql);
      }
    }
  });
});
