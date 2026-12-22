import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-reduce-in-ranges-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayReduceInRanges aggregates clipped slices and aligned arrays', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT arrayReduceInRanges('sum', [(1,5),(2,3),(3,4),(4,4)], [1000000,200000,30000,4000,500,60,7]) AS sums, " +
      "arrayReduceInRanges('avg', [(1,3),(2,3)], [1,2,3,4]) AS averages, " +
      "arrayReduceInRanges('groupArray', [(1,3),(2,3)], [1,2,3,4]) AS grouped, " +
      "arrayReduceInRanges('sum', [(toInt8(-1),toUInt64(2)),(toInt8(0),toUInt64(2)),(toInt8(1),toUInt64(0)),(toInt8(20),toUInt64(2))], [1,2,3]) AS boundaries, " +
      "arrayReduceInRanges('corr', [(1,2),(2,2)], [1,2,3], [1,3,5]) AS correlation, " +
      "arrayReduceInRanges('sum', CAST([], 'Array(Tuple(UInt64,UInt64))'), [1,2]) AS empty_ranges",
    );
    const row = result.rows[0];
    assert.deepEqual(row.sums, [1234500n, 234000n, 34560n, 4567n]);
    assert.deepEqual(row.averages, [2, 3]);
    assert.deepEqual(row.grouped, [[1, 2, 3], [2, 3, 4]]);
    assert.deepEqual(row.boundaries, [3n, 0n, 0n, 0n]);
    assert.deepEqual(row.correlation, [1, 1]);
    assert.deepEqual(row.empty_ranges, []);

    const type = await engine.execute(
      "SELECT toTypeName(arrayReduceInRanges('sum', [(1,2)], [toInt8(1),toInt8(2)])) AS result_type",
    );
    assert.equal(type.rows[0].result_type, 'Array(Int64)');

    const dynamicRanges = await engine.execute(
      "SELECT arrayReduceInRanges('sum', [(number+1,toUInt64(2))], [1,2,3,4]) AS values FROM numbers(3)",
    );
    assert.deepEqual(dynamicRanges.rows.map((item) => item.values), [[3n], [5n], [7n]]);

    await assert.rejects(
      engine.execute("SELECT arrayReduceInRanges('sum', [(1,-1)], [1,2])"),
      /Second tuple member.*must be uints/,
    );
    await assert.rejects(
      engine.execute("SELECT arrayReduceInRanges('sum', [(1,2,3)], [1,2,3])"),
      /tuple \(index, length\)/,
    );
    await assert.rejects(
      engine.execute("SELECT arrayReduceInRanges('corr', [(1,2)], [1,2,3], [1,2])"),
      /must be equal/,
    );
    await assert.rejects(
      engine.execute("SELECT arrayReduceInRanges('sum', [(1,2)])"),
      /aggregate name, ranges, and one or more Arrays/,
    );
  });
});

test('arrayReduceInRanges matches ClickHouse values and result types', { skip: !binary }, async () => {
  const expressions = [
    "arrayReduceInRanges('sum', [(1,5),(2,3),(3,4),(4,4)], [1000000,200000,30000,4000,500,60,7])",
    "arrayReduceInRanges('avg', [(1,3),(2,3)], [1,2,3,4])",
    "arrayReduceInRanges('groupArray', [(1,3),(2,3)], [1,2,3,4])",
    "arrayReduceInRanges('sum', [(1,0),(0,2),(3,99)], [1,2,3,4])",
    "arrayReduceInRanges('sum', [(toInt8(-1),toUInt64(2)),(toInt8(-4),toUInt64(2)),(toInt8(-5),toUInt64(2))], [1,2,3])",
    "arrayReduceInRanges('corr', [(1,2),(2,2)], [1,2,3], [1,3,5])",
    "arrayReduceInRanges('sum', CAST([], 'Array(Tuple(UInt64,UInt64))'), [1,2])",
    "arrayReduceInRanges('sum', [(toUInt64(18446744073709551615),toUInt64(18446744073709551615))], [1,2,3])",
  ];

  await withEngine(async (engine) => {
    const normalizeBigInts = (value) => Array.isArray(value)
      ? value.map(normalizeBigInts)
      : typeof value === 'bigint' ? Number(value) : value;
    for (const expression of expressions) {
      const query = `SELECT ${expression} AS value,toTypeName(${expression}) AS type`;
      const reference = spawnSync(binary, [
        'local', '--query', `${query} SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow`,
      ], { timeout: 60000, env: { ...process.env, TMPDIR: '/dev/shm' } });
      assert.equal(reference.status, 0, reference.stderr.toString());
      const expected = JSON.parse(reference.stdout.toString());
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(actual.type, expected.type, expression);
      assert.deepEqual(normalizeBigInts(actual.value), expected.value, expression);
    }
  });
});
