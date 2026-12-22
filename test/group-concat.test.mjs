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
import { decodeRowBinaryValue, encodeRowBinary, encodeRowBinaryValue } from '../dist/protocol/row-binary.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-group-concat-'));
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

function native(sql, input, extra = []) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    ...extra, '--query', sql + ' FORMAT RowBinary'], { input, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('groupConcat handles aliases, limits, empty strings and nulls', async () => {
  await withEngine(async (engine) => {
    const row = (await engine.execute(
      "SELECT groupConcat(toString(number), '|') AS a,group_concat('|',2)(number) AS b," +
      "string_agg(toString(number), ':') AS c,groupConcatIf('|')(number,number%2=0) AS d," +
      "groupConcat('|',3)(arrayElement(['','a','','b',''],number+1)) AS e," +
      "groupConcat(nullIf(toString(number),'2'), ',') AS f FROM numbers(5)",
    )).rows[0];
    assert.deepEqual(row, { a: '0|1|2|3|4', b: '0|1', c: '0:1:2:3:4', d: '0|2|4', e: 'a|', f: '0,1,3,4' });
    const empty = (await engine.execute(
      "SELECT groupConcat(number) AS a,groupConcat(toNullable(number)) AS b," +
      "groupConcatIf('|')(number,toUInt8(0)) AS c FROM numbers(0)",
    )).rows[0];
    assert.deepEqual(empty, { a: '', b: null, c: '' });
    for (const sql of [
      "SELECT groupConcat(number,concat('|','!')) FROM numbers(2)",
      "SELECT groupConcat(number,1) FROM numbers(2)",
      "SELECT groupConcat('|',0)(number) FROM numbers(2)",
      "SELECT groupConcat('|',2.0)(number) FROM numbers(2)",
      "SELECT groupConcat(1)(number) FROM numbers(2)",
      "SELECT groupConcatIf(number,'|',1) FROM numbers(2)",
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('groupConcat states merge with limits and round trip', async () => {
  for (const parameters of [undefined, ['|'], ['|', 4n]]) {
    const type = aggregateFunctionDataType('groupConcat', ['String'], parameters);
    const a = aggregateFunctionStateForRows(type, [[''], ['a'], ['']]);
    const b = aggregateFunctionStateForRows(type, [[''], ['b'], ['c']]);
    const merged = mergeAggregateFunctionStates(type, a, b);
    assert.equal(finalizeAggregateFunctionState(type, merged), parameters?.length === 2 ? 'a||' :
      parameters === undefined ? 'abc' : 'a||b|c');
    assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
    assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, -1)));
    const bytes = encodeRowBinaryValue(type, merged);
    const decoded = decodeRowBinaryValue(type, Buffer.concat([bytes, Buffer.from([42])]));
    assert.equal(decoded.nextOffset, bytes.length);
    assert.deepEqual(Buffer.from(decoded.value), Buffer.from(merged));
    const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: merged }] },
      { protocolRevision: 54491, blockInfo: true });
    const [received] = await decodeNativeBlocks(block, 54491);
    assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(merged));
  }
});

test('groupConcat preserves binary delimiters and their state signatures', async () => {
  await withEngine(async (engine) => {
    const sql = "SELECT groupConcat(number, '\\xFF') AS x," +
      "toTypeName(groupConcatState('\\xFF')(number)) AS t FROM numbers(3)";
    const row = (await engine.execute(sql)).rows[0];
    assert.deepEqual(row.x, Buffer.from([48, 255, 49, 255, 50]));
    assert.deepEqual(row.t, Buffer.concat([Buffer.from("AggregateFunction(groupConcat('"), Buffer.from([255]),
      Buffer.from("'), UInt64)")]));
    if (reference) {
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql));
    }
  });
  const type = aggregateFunctionDataType('groupConcat', ['String'], [Buffer.from([255]), 2n]);
  const state = aggregateFunctionStateForRows(type, [['a'], ['b'], ['c']]);
  assert.deepEqual(finalizeAggregateFunctionState(type, state), Buffer.from([97, 255, 98]));
});

test('groupConcat results and serialized states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      "groupConcat(number)", "groupConcat(number,'|')", "group_concat('|',3)(number)",
      "string_agg(toString(number), ':')", "groupConcatIf('|',2)(number,number%2=0)",
      "groupConcat('|',3)(nullIf(toString(number),'2'))",
      "groupConcat(arrayElement(['','a','','b',''],number%5+1),'|')",
      "groupConcat(toFixedString(toString(number%10),4),'|')",
      "groupConcat(toFloat32(number%13)/7,'|')", "groupConcat(toFloat64(number%13)/7,'|')",
      "groupConcat(toDecimal32(number%13,2),'|')", "groupConcat(toDate(number%60000),'|')",
      "groupConcat([toDecimal32('1.20',2),toDecimal32('0.00',2)],'|')",
      "groupConcat(tuple('a\\'b',toDate('2020-01-02'),true),'|')",
      "groupConcat(map('x',toDecimal32('1.20',2)),'|')",
      "groupConcatState('|',3)(toString(number))",
      "groupConcatState('|')(toNullable(nullIf(toString(number),'2')))",
      "groupConcatIfState('|',3)(toNullable(toString(number)),number%2=0)",
    ];
    for (const count of [0, 1, 2, 5, 13]) {
      const sql = 'SELECT ' + expressions.map((expr, index) => expr + ' AS c' + index).join(',') +
        ' FROM numbers(' + count + ')';
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql),
        'rows ' + count);
    }
  });
});

test('groupConcat states exchange with ClickHouse', { skip: !reference }, () => {
  for (const parameters of [undefined, ['|'], ['|', 3n]]) {
    const type = aggregateFunctionDataType('groupConcat', ['String'], parameters);
    const param = parameters === undefined ? '' : parameters.length === 1 ? "('|')" : "('|',3)";
    const rows = [[''], ['a'], [''], ['b'], ['c']];
    const ours = aggregateFunctionStateForRows(type, rows);
    const values = "arrayElement(['','a','','b','c'],number+1)";
    assert.deepEqual(Buffer.from(ours), native('SELECT groupConcatState' + param + '(' + values + ') FROM numbers(5)'));
    const result = native('SELECT groupConcatMerge' + param + '(s) FROM table', ours, [
      '--input-format', 'RowBinary', '--structure', 's ' + type,
    ]);
    assert.deepEqual(result, encodeRowBinaryValue('String', finalizeAggregateFunctionState(type, ours)));
  }
});
