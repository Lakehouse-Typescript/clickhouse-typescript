import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, ClickHouseEngine,
  finalizeAggregateFunctionState, mergeAggregateFunctionStates, MergeTreeStore,
} from '../dist/index.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

function native(sql, input) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4', ...sql],
    { input, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-dynamic-aggregates-'));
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

test('Variant nulls remain values in aggregates', async () => {
  await withEngine(async (engine) => {
    const variant = 'CAST(NULL AS Variant(UInt64, String))';
    const nullable = 'CAST(NULL AS Nullable(UInt64))';
    const result = await engine.execute(
      `SELECT count(${variant}) AS c, countDistinct(${variant}) AS d, groupArray(${variant}) AS a,
       groupUniqArray(${variant}) AS u, groupArrayDistinct(${variant}) AS g,
       groupArrayLast(2)(${variant}) AS l, topK(2)(${variant}) AS k,
       count(${nullable}) AS nc, groupArray(${nullable}) AS na`,
    );
    assert.deepEqual(result.rows, [{ c: 1n, d: 1n, a: [null], u: [null], g: [null],
      l: [null], k: [null], nc: 0n, na: [] }]);
    assert.deepEqual((await engine.execute(
      `SELECT groupArrayArray([${variant}]) AS a, countOrNull(${variant}) AS c`,
    )).rows, [{ a: [null], c: 1n }]);
  });
});

test('dynamic, variant and JSON aggregate states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const cases = [
      'CAST(NULL AS Variant(UInt64, String))',
      'CAST(toUInt64(42) AS Variant(UInt64, String))',
      "CAST('abc' AS Variant(UInt64, String))",
      'CAST(NULL AS Dynamic)', 'CAST(toUInt64(42) AS Dynamic)', "CAST('abc' AS Dynamic)",
      "CAST('{}' AS JSON)", `CAST('{"a":1}' AS JSON)`,
      `CAST('{"a":1,"b":"abc","c":true}' AS JSON)`,
      `CAST('{"a":1,"b":"abc","x":2}' AS JSON(a UInt64, b String))`,
    ];
    const functions = [
      ['count'], ['uniq'], ['uniqExact'], ['uniqHLL12'], ['uniqCombined'], ['uniqCombined64'],
      ['uniqUpTo', 5n], ['groupArray'], ['groupUniqArray'], ['groupArrayLast', 2n],
      ['topK', 2n], ['groupArrayDistinct'], ['any'], ['anyLast'], ['anyHeavy'],
    ];
    for (const expression of cases) {
      const result = await engine.execute(`SELECT ${expression} AS v`);
      const type = result.columnTypes[0];
      const value = result.rows[0].v;
      const calls = functions.map(([name, parameter]) =>
        `hex(${name}State${parameter === undefined ? '' : `(${parameter})`}(${expression}))`);
      const expected = native(['--query', `SELECT ${calls.join(',')} FORMAT TSV`]).toString().trim().split('\t');
      for (const [index, [name, parameter]] of functions.entries()) {
        const stateType = aggregateFunctionDataType(name, [type], parameter === undefined ? undefined : [parameter]);
        const state = aggregateFunctionStateForRows(stateType, [[value]]);
        const referenceState = Buffer.from(expected[index], 'hex');
        if (type.startsWith('JSON') && ['any', 'anyLast', 'anyHeavy'].includes(name)) {
          assert.deepEqual(finalizeAggregateFunctionState(stateType, state),
            finalizeAggregateFunctionState(stateType, referenceState), `${name} ${expression}`);
        } else {
          assert.equal(Buffer.from(state).toString('hex').toUpperCase(), expected[index], `${name} ${expression}`);
        }
      }
    }
  });
});

test('JSON single-value states exchange across implementations', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const expression = `CAST('{"a":1,"b":"abc","c":true}' AS JSON)`;
    const result = await engine.execute(`SELECT ${expression} AS v`);
    const type = aggregateFunctionDataType('any', [result.columnTypes[0]]);
    const local = aggregateFunctionStateForRows(type, [[result.rows[0].v]]);
    const remote = native(['--query', `SELECT anyState(${expression}) FORMAT RowBinary`]);
    assert.deepEqual(finalizeAggregateFunctionState(type, local), finalizeAggregateFunctionState(type, remote));
    const output = native(['--structure', `s ${type}`, '--input-format', 'RowBinary', '--query',
      'SELECT toJSONString(anyMerge(s)) FROM table FORMAT TSVRaw'], Buffer.from(local));
    const expected = native(['--query', `SELECT toJSONString(any(${expression})) FORMAT TSVRaw`]);
    assert.deepEqual(JSON.parse(output.toString()), JSON.parse(expected.toString()));
  });
});

test('Variant aggregate states merge across implementations', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const type = aggregateFunctionDataType('groupArray', ['Variant(String, UInt64)']);
    const local = aggregateFunctionStateForRows(type, [[null]]);
    const remote = native(['--query',
      "SELECT groupArrayState(CAST(toUInt64(42) AS Variant(String, UInt64))) FORMAT RowBinary"]);
    const merged = mergeAggregateFunctionStates(type, local, remote);
    assert.equal(finalizeAggregateFunctionState(type, merged).length, 2);
    const output = native(['--structure', `s ${type}`, '--input-format', 'RowBinary', '--query',
      'SELECT length(groupArrayMerge(s)) FROM table'], Buffer.from(merged));
    assert.equal(output.toString().trim(), '2');
  });
});

test('sorted and indexed aggregates serialize dynamic fields', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'CAST(NULL AS Dynamic)', 'CAST(toUInt64(42) AS Dynamic)', 'CAST(toInt64(-129) AS Dynamic)',
      'CAST(toFloat32(1.5) AS Dynamic)', "CAST('abc' AS Dynamic)",
      'CAST([toUInt64(1),toUInt64(256)] AS Dynamic)', "CAST(tuple(toUInt64(1),'x') AS Dynamic)",
      "CAST(CAST('a' AS Enum8('a'=1,'b'=2)) AS Dynamic)",
      "CAST(toFixedString('abc',4) AS Dynamic)", "CAST(toDate32('2020-01-01') AS Dynamic)",
      "CAST(toDateTime64('2020-01-01 00:00:00.123',3) AS Dynamic)",
      "CAST(map('x',toUInt64(1)) AS Dynamic)",
      `CAST('{"a":1,"b":"abc","c":true}' AS JSON)`,
      `CAST('{"a":1,"b":"abc","x":2}' AS JSON(a UInt64, b String))`,
    ];
    for (const expression of expressions) {
      const result = await engine.execute(`SELECT ${expression} AS v`);
      const type = result.columnTypes[0];
      const value = result.rows[0].v;
      const sorted = aggregateFunctionDataType('groupArraySorted', [type], [2n]);
      const indexed = aggregateFunctionDataType('groupArrayInsertAt', [type, 'UInt64']);
      const sortedState = aggregateFunctionStateForRows(sorted, [[value]]);
      const indexedState = aggregateFunctionStateForRows(indexed, [[value, 0n]]);
      const expected = native(['--query',
        `SELECT hex(groupArraySortedState(2)(${expression})),` +
        `hex(groupArrayInsertAtState(${expression},toUInt64(0))) FORMAT TSV`]).toString().trim().split('\t');
      assert.equal(Buffer.from(sortedState).toString('hex').toUpperCase(), expected[0], expression);
      assert.equal(Buffer.from(indexedState).toString('hex').toUpperCase(), expected[1], expression);
      assert.deepEqual(finalizeAggregateFunctionState(sorted, Buffer.from(expected[0], 'hex')),
        finalizeAggregateFunctionState(sorted, sortedState), expression);
    }
  });
});

test('sorted dynamic values use ClickHouse field ordering', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      `SELECT groupArraySorted(10)(v) AS a FROM (SELECT arrayJoin([
        CAST('z' AS Dynamic),CAST(toInt64(1) AS Dynamic),CAST(toUInt64(2) AS Dynamic),
        CAST(toFloat64(-5) AS Dynamic),CAST(NULL AS Dynamic)]) AS v)`,
    );
    assert.deepEqual(result.rows[0].a.map((value) => value.type),
      ['Nothing', 'UInt8', 'Int8', 'Float64', 'String']);
  });
});

test('sorted dynamic decimals compare values at a common scale', async () => {
  await withEngine(async (engine) => {
    for (const [values, type, value] of [
      [["toDecimal64('1.9',1)", "toDecimal64('1.23',2)"], 'Decimal(18, 2)', 123n],
      [["toDecimal64('1.23',2)", "toDecimal64('1.9',1)"], 'Decimal(18, 2)', 123n],
      [["toDecimal64('-1.9',1)", "toDecimal64('-1.23',2)"], 'Decimal(18, 1)', -19n],
      [["toDecimal32('1.9',1)", "toDecimal32('1.23',2)"], 'Decimal(9, 2)', 123n],
    ]) {
      const list = values.map((value) => `CAST(${value} AS Dynamic)`).join(',');
      const query = `SELECT groupArraySortedState(1)(v) AS s FROM (SELECT arrayJoin([${list}]) AS v)`;
      const state = (await engine.execute(query)).rows[0].s;
      const stateType = aggregateFunctionDataType('groupArraySorted', ['Dynamic'], [1n]);
      const [field] = finalizeAggregateFunctionState(stateType, state);
      assert.equal(field.type, type);
      assert.equal(field.value, value);
      if (reference) assert.deepEqual(Buffer.from(state), native(['--query', `${query} FORMAT RowBinary`]));
    }
  });
});

test('indexed aggregates replace null fields at the same position', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      `SELECT groupArrayInsertAt(v,toUInt64(0)) AS a FROM (SELECT arrayJoin([
        CAST(NULL AS Dynamic),CAST(toUInt64(42) AS Dynamic)]) AS v)`,
    );
    assert.equal(result.rows[0].a[0].type, 'UInt8');
    assert.equal(result.rows[0].a[0].value, 42);
    const type = aggregateFunctionDataType('groupArrayInsertAt', ['Dynamic', 'UInt64']);
    const empty = aggregateFunctionStateForRows(type, [[null, 0n]]);
    const value = await engine.execute('SELECT CAST(toUInt64(42) AS Dynamic) AS v');
    const filled = aggregateFunctionStateForRows(type, [[value.rows[0].v, 0n]]);
    assert.equal(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, empty, filled))[0].value, 42);
  });
});
