import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { tupleFields } from '../dist/storage/types.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-vectors-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('array norms, distances, normalization, and dot products', async () => {
  await withEngine(async (engine) => {
    const { rows } = await engine.execute(
      'SELECT L1Norm([3,-4]) AS l1,L2Norm([3,4]) AS l2,L2SquaredNorm([3,4]) AS squared,' +
      'LinfNorm([3,-4]) AS linf,LpNorm([3,4],3) AS lp,L2Distance([3,4],[0,0]) AS distance,' +
      'dotProduct([3,4],[1,2]) AS dot,cosineDistance([1,0],[0,1]) AS cosine,' +
      'L2Normalize([3,4]) AS normalized,toTypeName(L2Norm(CAST([3,4] AS Array(Float32)))) AS float_type',
    );
    assert.deepEqual(rows[0], {
      l1: 7, l2: 5, squared: 25, linf: 4, lp: 4.497941445275415, distance: 5,
      dot: 11, cosine: 1, normalized: [0.6, 0.8], float_type: 'Float32',
    });
  });
});

test('tuple vectors preserve scalar arithmetic types and support aliases', async () => {
  await withEngine(async (engine) => {
    const { rows } = await engine.execute(
      'SELECT normL1((3,-4)) AS l1,toTypeName(L1Norm((3,-4))) AS l1_type,' +
      'toTypeName(L2SquaredNorm((3,4))) AS squared_type,' +
      'toTypeName(distanceL2Squared((3,4),(1,2))) AS distance_type,' +
      'toTypeName(normalizeL1((3,4))) AS normalized_type,normalizeL2((3,4)) AS normalized,' +
      'toString(scalarProduct((3,4),(1,2))) AS dot,' +
      "LpNorm(tuple(),'x') AS empty,toTypeName(LpNorm(tuple(),'x')) AS empty_type," +
      'cosineDistance((CAST(1 AS Nullable(Int32)),2),(3,4)) AS nullable_cosine',
    );
    assert.deepEqual(rows[0], {
      l1: 7, l1_type: 'UInt16', squared_type: 'UInt32', distance_type: 'Int64',
      normalized_type: 'Tuple(Float64, Float64)', normalized: [0.6, 0.8], dot: '11',
      empty: 0, empty_type: 'UInt8', nullable_cosine: null,
    });
  });
});

test('empty and zero vectors retain ClickHouse values', async () => {
  await withEngine(async (engine) => {
    const { rows } = await engine.execute(
      'SELECT L2Norm(CAST([] AS Array(UInt8))) AS norm,' +
      'L2Normalize(CAST([] AS Array(Float32))) AS normalized,' +
      'L2Normalize([0,0]) AS zero_normalized,cosineDistance([0,0],[1,2]) AS zero_cosine,' +
      'cosineDistance(CAST([] AS Array(Float32)),CAST([] AS Array(Float32))) AS empty_cosine',
    );
    assert.equal(rows[0].norm, 0);
    assert.deepEqual(rows[0].normalized, []);
    assert.ok(rows[0].zero_normalized.every(Number.isNaN));
    assert.ok(Number.isNaN(rows[0].zero_cosine));
    assert.ok(Number.isNaN(rows[0].empty_cosine));
  });
});

test('vector functions validate sizes, numeric types, and constant powers', async () => {
  await withEngine(async (engine) => {
    for (const query of [
      'SELECT L2Distance([1],[1,2])',
      'SELECT L2Distance([1],(1,))',
      'SELECT L2Distance((1,2),(1,))',
      'SELECT L1Norm([toUInt128(1)])',
      'SELECT arrayDotProduct([toUInt128(1)],[toUInt128(2)])',
      'SELECT dotProduct([toUInt128(1)],[toUInt128(2)])',
      'SELECT LpNorm((toUInt128(1),),2)',
      'SELECT LinfNorm((toUInt128(1),toUInt128(2)))',
      'SELECT LpNorm([1,2],0)',
      'SELECT LpNorm([1,2],0.5)',
      "SELECT LpNorm([1,2],toFloat64('inf'))",
      'SELECT LpNorm([1,2],number) FROM numbers(2)',
      'SELECT toTypeName(LpNorm([1,2],0))',
      "SELECT L1Norm(['a','b'])",
    ]) await assert.rejects(engine.execute(query), undefined, query);
  });
});

test('single-element and trailing-comma tuple literals parse consistently', async () => {
  await withEngine(async (engine) => {
    const { rows } = await engine.execute('SELECT (1,) AS one,(1,2,) AS two,tuple() AS empty');
    assert.deepEqual(rows[0], { one: [1], two: [1, 2], empty: [] });
    await assert.rejects(engine.execute('SELECT (1,,)'));
    await assert.rejects(engine.execute('SELECT tuple(1,)'));
  });
});

function normalize(value, type) {
  if (value === null) return null;
  if (type.startsWith('Nullable(')) return normalize(value, type.slice(9, -1));
  if (type.startsWith('Tuple(') && Array.isArray(value)) {
    const fields = tupleFields(type);
    return value.map((item, index) => normalize(item, fields[index].type));
  }
  if (type.startsWith('Array(') && Array.isArray(value)) {
    return value.map((item) => normalize(item, type.slice(6, -1)));
  }
  if (type.startsWith('Decimal(') && typeof value === 'bigint') {
    return Number(value) / 10 ** Number(/,\s*(\d+)\)/.exec(type)?.[1] ?? 0);
  }
  if (typeof value === 'bigint') return Number(value);
  return typeof value === 'number' && !Number.isFinite(value) ? null : value;
}

function approximatelyEqual(actual, expected) {
  if (Array.isArray(actual) && Array.isArray(expected)) {
    return actual.length === expected.length && actual.every((value, index) => approximatelyEqual(value, expected[index]));
  }
  if (typeof actual === 'number' && typeof expected === 'number') {
    return Math.abs(actual - expected) <= 1e-6 * Math.max(1, Math.abs(actual), Math.abs(expected));
  }
  return actual === expected;
}

test('vector values and types match ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const shapes = [
      ['[3,4]', '[1,2]'],
      ['[toFloat32(1.2),toFloat32(-2.3)]', '[toUInt16(2),toUInt16(3)]'],
      ['(toUInt8(3),toInt16(-4))', '(toInt8(1),toUInt16(2))'],
      ["(toDecimal32('1.2',1),toDecimal32('-2.3',1))", "(toDecimal32('2.4',1),toDecimal32('3.1',1))"],
      ['(CAST(1 AS Nullable(Int8)),2)', '(toInt8(2),3)'],
      ['tuple()', 'tuple()'],
      ['CAST([] AS Array(Float32))', 'CAST([] AS Array(Float32))'],
    ];
    const names = [
      'L1Norm', 'L2Norm', 'L2SquaredNorm', 'LpNorm', 'LinfNorm',
      'L1Normalize', 'L2Normalize', 'LpNormalize', 'LinfNormalize',
      'L1Distance', 'L2Distance', 'L2SquaredDistance', 'LpDistance', 'LinfDistance',
      'cosineDistance', 'dotProduct',
    ];
    const expressions = names.flatMap((name) => shapes.map(([left, right]) => {
      const args = [left];
      if (name.endsWith('Distance') || name === 'dotProduct') args.push(right);
      if (name.startsWith('Lp')) args.push('3');
      return `${name}(${args.join(',')})`;
    }));
    const valid = expressions.filter((expression) => !expression.startsWith('cosineDistance(tuple()'));
    for (let start = 0; start < valid.length; start += 10) {
      const batch = valid.slice(start, start + 10);
      const query = 'SELECT ' + batch.flatMap((expression, index) => [
        `${expression} AS v${index}`, `toTypeName(${expression}) AS t${index}`,
      ]).join(',');
      const reference = spawnSync(binary, [
        'local', '--max_threads', '1', '--output_format_json_quote_64bit_integers=0',
        '--query', query + ' FORMAT JSONEachRow',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const expected = JSON.parse(reference.stdout);
      const actual = (await engine.execute(query)).rows[0];
      for (let index = 0; index < batch.length; index++) {
        const expression = batch[index];
        assert.equal(actual[`t${index}`], expected[`t${index}`], expression);
        const value = normalize(actual[`v${index}`], actual[`t${index}`]);
        assert.ok(approximatelyEqual(value, expected[`v${index}`]),
          `${expression} returned ${JSON.stringify(value)} instead of ${JSON.stringify(expected[`v${index}`])}`);
      }
    }
  });
});
