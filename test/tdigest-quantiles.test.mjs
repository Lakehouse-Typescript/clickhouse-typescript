import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, validateAggregateFunctionState, ClickHouseEngine, MergeTreeStore,
} from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-tdigest-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function native(sql) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--query', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('t-digest quantiles handle singleton ranks, weights, and empty input', async () => {
  await withEngine(async (engine) => {
    const rows = (await engine.execute(
      'SELECT quantileTDigest(number) AS median,quantilesTDigest(1,0,0.5,0.5)(number) AS levels,' +
      'quantileTDigestWeighted(number,toUInt8(1)) AS weighted,' +
      'toTypeName(quantileTDigest(toNullable(number))) AS scalar_type,' +
      'toTypeName(quantilesTDigest(0.5)(toNullable(number))) AS array_type FROM numbers(10)',
    )).rows;
    assert.deepEqual(rows, [{ median: 4, levels: [9, 0, 4, 4], weighted: 4,
      scalar_type: 'Nullable(Float32)', array_type: 'Array(Float32)' }]);
    const empty = (await engine.execute(
      'SELECT quantileTDigest(number) AS a,quantileTDigest(toNullable(number)) AS b,' +
      'quantilesTDigest(0,1)(number) AS c,quantileTDigestOrNull(number) AS d FROM numbers(0)',
    )).rows[0];
    assert.ok(Number.isNaN(empty.a));
    assert.equal(empty.b, null);
    assert.ok(empty.c.every(Number.isNaN));
    assert.equal(empty.d, null);
    for (const sql of [
      'SELECT quantilesTDigest(number) FROM numbers(1)',
      'SELECT quantileTDigest(2)(number) FROM numbers(1)',
      'SELECT quantileTDigest(toInt128(1))',
      'SELECT quantileTDigestWeighted(1,toInt8(1))',
      'SELECT quantileTDigest(toDecimal32(1,2))',
      'SELECT quantiletdigest(1)',
      'SELECT quantileTDigest(toDateTime(4294967295))',
    ]) await assert.rejects(engine.execute(sql));
    assert.deepEqual((await engine.execute(
      'SELECT medianTDigest(number) AS a,medianTDigestWeighted(number,toUInt8(1)) AS b,' +
      'arrayMap(x->toUInt32(x),quantilesTDigest(0,1)(toDateTime(4294967295))) AS c FROM numbers(1)',
    )).rows, [{ a: 0, b: 0, c: [0, 0] }]);
  });
});

test('t-digest states merge and validate their centroid representation', () => {
  const type = aggregateFunctionDataType('quantilesTDigestWeighted', ['Float64', 'UInt8'], [0, 0.5, 1]);
  const left = aggregateFunctionStateForRows(type, [[1, 1], [2, 2]]);
  const right = aggregateFunctionStateForRows(type, [[3, 1], [NaN, 1], [100, 0]]);
  assert.equal(Buffer.from(left).toString('hex'), '020000803f0000803f0000004000000040');
  const merged = mergeAggregateFunctionStates(type, left, right);
  assert.deepEqual(finalizeAggregateFunctionState(type, merged), [1, 2, 3]);
  assert.deepEqual(Buffer.from(validateAggregateFunctionState(type, merged)), Buffer.from(merged));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.from(merged).subarray(0, -1)));
  const invalid = Buffer.from(left);
  invalid.writeFloatLE(0, 5);
  assert.throws(() => validateAggregateFunctionState(type, invalid));
});

test('t-digest results and state bytes agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['numbers(0)', ['number', 'toNullable(number)', 'toDate(number)', 'toDateTime(number)']],
      ['numbers(10)', ['number', 'toInt64(number)-5', 'toFloat64(number)/3', 'toNullable(number)', 'toDate(number)', 'toDateTime(number)']],
      ['numbers(2049)', ['number', 'toFloat64((number*7919)%1031)/13', 'toNullable(toInt64(number)-1000)']],
      ['numbers(10000)', ['toFloat64((number*7919)%10007)/7', 'toFloat32(number%73)']],
    ];
    for (const [source, values] of cases) {
      const expressions = values.flatMap((value, index) => [
        `quantileTDigest(${value}) AS a${index}`,
        `quantilesTDigest(1,0,0.1,0.5,0.9,0.5)(${value}) AS b${index}`,
        `quantileTDigestState(${value}) AS c${index}`,
        `quantilesTDigestWeightedState(0.1,0.5,0.9)(${value},toUInt8(number%5)) AS d${index}`,
        `quantilesTDigestWeighted(0.1,0.5,0.9)(${value},toUInt8(number%5)) AS e${index}`,
        `quantileTDigestIfState(${value},number%2=0) AS f${index}`,
      ]);
      const sql = 'SELECT ' + expressions.join(',') + ' FROM ' + source;
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql), source);
    }
  });
});

test('t-digest persisted states merge after reopening', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE states (k UInt8,s AggregateFunction(quantileTDigest, UInt64)) ' +
      'ENGINE = AggregatingMergeTree ORDER BY k');
    await engine.execute('INSERT INTO states SELECT 1,quantileTDigestState(number) FROM numbers(5)');
    await engine.execute('INSERT INTO states SELECT 1,quantileTDigestState(number+5) FROM numbers(5)');
    await engine.execute('OPTIMIZE TABLE states FINAL');
    assert.deepEqual((await engine.execute('SELECT quantileTDigestMerge(0.5)(s) AS value FROM states')).rows, [{ value: 4 }]);
  });
});

test('t-digest nullable fill combinators preserve empty states', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const n of [0, 3]) {
      const expressions = ['CAST(NULL,\'Nullable(UInt8)\')', 'if(number%2=0,NULL,number)', 'number'].flatMap((value, i) =>
        [0, 1].flatMap((condition) => [
          `quantilesTDigestIfOrNull(0,1)(${value},toUInt8(${condition})) AS a${i}${condition}`,
          `quantilesTDigestIfOrNullState(0,1)(${value},toUInt8(${condition})) AS b${i}${condition}`,
          `quantilesTDigestOrNullIfState(0,1)(${value},toUInt8(${condition})) AS c${i}${condition}`,
        ]));
      const sql = 'SELECT ' + expressions.join(',') + ' FROM numbers(' + n + ')';
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql));
    }
  });
});

test('t-digest states exchange with ClickHouse in both directions', { skip: !reference }, () => {
  const type = aggregateFunctionDataType('quantileTDigest', ['UInt64']);
  const ours = aggregateFunctionStateForRows(type, Array.from({ length: 3000 }, (_, i) => [BigInt(i)]));
  const theirs = native('SELECT quantileTDigestState(number) FROM numbers(3000)');
  assert.deepEqual(Buffer.from(ours), theirs);
  const input = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--input-format', 'RowBinary', '--structure', 's AggregateFunction(quantileTDigest, UInt64)',
    '--query', 'SELECT quantileTDigestMerge(s) FROM table FORMAT RowBinary'], { input: ours, timeout: 60_000 });
  assert.ifError(input.error);
  assert.equal(input.status, 0, input.stderr.toString());
  const value = finalizeAggregateFunctionState(type, theirs);
  const expected = Buffer.alloc(4);
  expected.writeFloatLE(value);
  assert.deepEqual(input.stdout, expected);
});
