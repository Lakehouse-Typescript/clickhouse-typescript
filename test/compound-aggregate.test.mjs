import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary } from '../dist/protocol/row-binary.js';
import { aggregateFunctionStateForRows, validateAggregateFunctionState } from '../dist/storage/aggregate-state.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-compound-aggregate-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function reference(sql, format) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--query', sql + ' FORMAT ' + format], { timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

const wireSql = `SELECT number%3 AS g,anyState([number%3,number%3]) AS a,
  anyHeavyState(CAST([number%3] AS Dynamic)) AS b,
  anyState(CAST(NULL AS Variant(String,UInt8))) AS c,
  argMaxState(CAST(toString(number%3) AS Dynamic),number%4) AS d,
  anyHeavyState(CAST('{"a":{"b":1}}' AS JSON)) AS e,
  anyState(tuple(CAST(toString(number%3) AS Dynamic),number%3)) AS f,
  argMinState([toString(number%3)],number%4) AS h
  FROM numbers(12) GROUP BY g ORDER BY g`;

test('compound aggregate states retain ClickHouse value encodings', async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT hex(anyState([1,2])) AS a,' +
      "hex(argMaxState(tuple('a',toUInt16(2)),toUInt64(7))) AS b," +
      'hex(argMaxState(CAST(NULL AS Variant(String,UInt8)),1)) AS c,' +
      "hex(anyHeavyState(CAST('x' AS Dynamic))) AS d," +
      `hex(anyHeavyState(CAST('{"a":1}' AS JSON))) AS e`;
    assert.deepEqual((await engine.execute(sql)).rows, [{
      a: '01020102', b: '0101610200010700000000000000', c: '01FF0101',
      d: '011501780100000000000000', e: '010101610A01000000000000000100000000000000',
    }]);
    assert.deepEqual((await engine.execute(
      'SELECT any(CAST(NULL AS Variant(String,UInt8))) AS a,' +
      'argMax(CAST(NULL AS Variant(String,UInt8)),1) AS b',
    )).rows, [{ a: null, b: null }]);
    for (const sql of [
      "SELECT min(CAST('x' AS Dynamic))",
      "SELECT max([CAST('x' AS Dynamic)])",
      "SELECT argMax('x',CAST('x' AS Variant(String,UInt8)))",
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('compound state validation rejects incomplete and trailing bytes', () => {
  for (const [type, rows] of [
    ['AggregateFunction(any, Array(UInt8))', [[[1, 2, 3]]]],
    ['AggregateFunction(anyHeavy, Array(UInt8))', [[[1, 2, 3]]]],
    ['AggregateFunction(argMax, Array(UInt8), Tuple(UInt8, String))', [[[1, 2], [3, 'x']]]],
  ]) {
    const state = aggregateFunctionStateForRows(type, rows);
    assert.deepEqual(validateAggregateFunctionState(type, state), Buffer.from(state));
    for (let length = 0; length < state.length; length++) {
      assert.throws(() => validateAggregateFunctionState(type, state.subarray(0, length)));
    }
    assert.throws(() => validateAggregateFunctionState(type, Buffer.concat([state, Buffer.from([0])])));
    const invalidFlag = Buffer.from(state);
    invalidFlag[0] = 2;
    assert.throws(() => validateAggregateFunctionState(type, invalidFlag));
  }
});

test('compound states persist and merge after reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE states (k UInt8, a AggregateFunction(anyHeavy, Dynamic),' +
      'b AggregateFunction(argMax, Tuple(String, UInt16), UInt64), c AggregateFunction(any, JSON)) ' +
      'ENGINE = AggregatingMergeTree ORDER BY k');
    await engine.execute("INSERT INTO states SELECT 1,anyHeavyState(CAST('x' AS Dynamic))," +
      "argMaxState(tuple('a',toUInt16(2)),number),anyState(CAST('{\"a\":1}' AS JSON)) FROM numbers(2)");
    await engine.execute("INSERT INTO states SELECT 1,anyHeavyState(CAST('x' AS Dynamic))," +
      "argMaxState(tuple('b',toUInt16(3)),number+2),anyState(CAST('{\"a\":1}' AS JSON)) FROM numbers(2)");
    await engine.execute('OPTIMIZE TABLE states FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const rows = (await new ClickHouseEngine(reopened).execute(
      'SELECT hex(anyHeavyMergeState(a)) AS a,hex(argMaxMergeState(b)) AS b,hex(anyMergeState(c)) AS c FROM states',
    )).rows;
    assert.deepEqual(rows, [{
      a: '011501780400000000000000', b: '0101620300010300000000000000', c: '010101610A0100000000000000',
    }]);
  });
});

test('compound states round-trip through Native and RowBinary', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(wireSql, { nativeOutput: true });
    assert.deepEqual((await decodeNativeBlocks(encodeNativeBlock(result), 0))[0].rows, result.rows);
    assert.deepEqual(decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result), result.rows);
  });
});

test('min and max prefer finite values and non-null elements', async () => {
  await withEngine(async (engine) => {
    const pairs = [
      ['[NULL,1]', '[0,1]', [0, 1]],
      ['tuple(CAST(NULL AS Nullable(UInt8)),1)', 'tuple(CAST(0 AS Nullable(UInt8)),1)', [0, 1]],
      ["[toFloat64('nan')]", '[toFloat64(1)]', [1]],
      ["toFloat64('nan')", 'toFloat64(1)', 1],
    ];
    for (const [missing, present, expected] of pairs) {
      for (const reversed of [false, true]) {
        const key = `if(number=0,${reversed ? present : missing},${reversed ? missing : present})`;
        const winner = reversed ? '0' : '1';
        const sql = `SELECT min(${key}) AS lo,max(${key}) AS hi,` +
          `argMin(toString(number),${key}) AS a,argMax(toString(number),${key}) AS b FROM numbers(2)`;
        assert.deepEqual((await engine.execute(sql)).rows[0], { lo: expected, hi: expected, a: winner, b: winner });
        if (binary) {
          const states = `SELECT hex(minState(${key})) AS lo,hex(maxState(${key})) AS hi,` +
            `hex(argMinState(toString(number),${key})) AS a,hex(argMaxState(toString(number),${key})) AS b FROM numbers(2)`;
          assert.deepEqual((await engine.execute(states)).rows[0], JSON.parse(reference(states, 'JSONEachRow').toString()));
        }
      }
    }
  });
});

test('compound state merges preserve their null and NaN ordering', async () => {
  await withEngine(async (engine) => {
    for (const [first, second, low, high, firstIsLow] of [
      ['[NULL,1]', '[0,1]', [null, 1], [0, 1], true],
      ["[toFloat64('nan')]", '[toFloat64(1)]', [1], [NaN], false],
    ]) {
      for (const reversed of [false, true]) {
        const key = `if(number=0,${reversed ? second : first},${reversed ? first : second})`;
        const source = `(SELECT number,minState(${key}) AS a,maxState(${key}) AS b,` +
          `argMinState(toString(number),${key}) AS c,argMaxState(toString(number),${key}) AS d ` +
          'FROM numbers(2) GROUP BY number ORDER BY number)';
        const result = await engine.execute(
          'SELECT minMerge(a) AS lo,maxMerge(b) AS hi,argMinMerge(c) AS x,argMaxMerge(d) AS y FROM ' + source,
        );
        const lowIndex = firstIsLow !== reversed ? '0' : '1';
        assert.deepEqual(result.rows[0], { lo: low, hi: high, x: lowIndex, y: lowIndex === '0' ? '1' : '0' });
        if (binary) {
          const sql = 'SELECT hex(minMergeState(a)) AS lo,hex(maxMergeState(b)) AS hi,' +
            'hex(argMinMergeState(c)) AS x,hex(argMaxMergeState(d)) AS y FROM ' + source;
          assert.deepEqual((await engine.execute(sql)).rows[0], JSON.parse(reference(sql, 'JSONEachRow').toString()));
        }
      }
    }
  });
});

test('compound states and JSON comparisons match ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(wireSql, { nativeOutput: true });
    assert.deepEqual(encodeNativeBlock(result), reference(wireSql, 'Native'));
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference(wireSql, 'RowBinary'));
    assert.deepEqual((await decodeNativeBlocks(reference(wireSql, 'Native'), 0))[0].rows, result.rows);
    assert.deepEqual(decodeRowBinary(reference(wireSql, 'RowBinary'), 'RowBinary', result), result.rows);
    const docs = ['{}', '{"a":1}', '{"a":2}', '{"a":1.0}', '{"a":"1"}', '{"b":0}', '{"a":[1,2]}'];
    for (let index = 0; index + 1 < docs.length; index++) {
      const sql = "SELECT min(j) AS lo,max(j) AS hi FROM (SELECT CAST(arrayElement(['" +
        docs[index] + "','" + docs[index + 1] + "'],number+1) AS JSON) AS j FROM numbers(2))";
      const expected = JSON.parse(reference(sql, 'JSONEachRow').toString());
      const actual = (await engine.execute(sql)).rows[0];
      assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
    }
  });
});
