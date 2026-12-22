import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, createEmptyAggregateFunctionState,
  finalizeAggregateFunctionState, mergeAggregateFunctionStates, validateAggregateFunctionState,
  ClickHouseEngine, MergeTreeStore,
} from '../dist/index.js';
import { decodeRowBinaryValue, encodeRowBinaryValue } from '../dist/protocol/row-binary.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { bitmapIntegerLayout, decodeBitmap, encodeBitmap } from '../dist/storage/bitmap.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bitmap-'));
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
    '--query', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('bitmap functions preserve values, types and set operations', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT bitmapToArray(bitmapBuild([5,2,9,5])) AS built,' +
      'bitmapToArray(bitmapAnd(bitmapBuild([5,2,9]),bitmapBuild([2,3]))) AS both,' +
      'bitmapToArray(bitmapOr(bitmapBuild([5,2,9]),bitmapBuild([2,3]))) AS either,' +
      'bitmapToArray(bitmapXor(bitmapBuild([5,2,9]),bitmapBuild([2,3]))) AS xor_values,' +
      'bitmapToArray(bitmapAndnot(bitmapBuild([5,2,9]),bitmapBuild([2,3]))) AS difference,' +
      'bitmapAndCardinality(bitmapBuild([5,2,9]),bitmapBuild([2,3])) AS intersection_size,' +
      'bitmapHasAll(bitmapBuild([5,2,9]),bitmapBuild([2,3])) AS contains_all,' +
      'bitmapHasAny(bitmapBuild([5,2,9]),bitmapBuild([2,3])) AS contains_any,' +
      'bitmapContains(bitmapBuild([5,2,9]),2) AS contains_two,' +
      'bitmapToArray(bitmapSubsetLimit(bitmapBuild([9,1,8,2,7,3,6,4,5]),0,4)) AS limited,' +
      'bitmapToArray(subBitmap(bitmapBuild([9,1,8,2,7,3,6,4,5]),2,4)) AS offset_values,' +
      'bitmapToArray(bitmapTransform(bitmapBuild([1,2,3]),[1,2],[2,4])) AS transformed,' +
      'bitmapToArray(bitmapBuild([toInt8(-1),0,1,-128])) AS signed_values,' +
      'bitmapToArray(bitmapBuild([true,false])) AS bool_values',
    );
    assert.deepEqual(result.rows, [{
      built: [5, 2, 9], both: [2], either: [5, 2, 9, 3], xor_values: [3, 5, 9],
      difference: [5, 9], intersection_size: 1n, contains_all: 0, contains_any: 1, contains_two: 1,
      limited: [3, 1, 4, 2], offset_values: [3, 4, 5, 6], transformed: [3, 4],
      signed_values: [-1, 0, 1, -128], bool_values: [true, false],
    }]);
    assert.equal(result.columnTypes.at(-1), 'Array(Bool)');
    for (const sql of [
      'SELECT bitmapBuild([1.5])', 'SELECT bitmapContains(bitmapBuild([1]),1.5)',
      'SELECT bitmapAnd(bitmapBuild([toUInt8(1)]),bitmapBuild([toUInt16(1)]))',
      'SELECT bitmapSubsetLimit(bitmapBuild([1]),-1,2)',
      'SELECT bitmapToArray(bitmapTransform(bitmapBuild([1]),[1],[1,2]))',
      'SELECT bitmapbuild([1])', 'SELECT groupbitmap(number) FROM numbers(1)',
      'SELECT groupBitmap(toFloat64(number)) FROM numbers(1)',
    ]) await assert.rejects(engine.execute(sql), sql);
  });
});

test('bitmap aggregate states merge and round trip across binary formats', async () => {
  const base = aggregateFunctionDataType('groupBitmap', ['UInt32']);
  const a = aggregateFunctionStateForRows(base, [[5], [2], [9]]);
  const b = aggregateFunctionStateForRows(base, [[2], [3]]);
  assert.equal(finalizeAggregateFunctionState(base, mergeAggregateFunctionStates(base, a, b)), 4);
  for (const [name, count] of [['groupBitmapAnd', 1], ['groupBitmapOr', 4], ['groupBitmapXor', 3]]) {
    const type = aggregateFunctionDataType(name, [base]);
    const left = aggregateFunctionStateForRows(type, [[a]]);
    const right = aggregateFunctionStateForRows(type, [[b]]);
    const merged = mergeAggregateFunctionStates(type, left, right);
    assert.equal(finalizeAggregateFunctionState(type, merged), count);
    assert.equal(merged[0], 49);
    assert.equal(createEmptyAggregateFunctionState(type)[0], 48);
    assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
    const decoded = decodeRowBinaryValue(type, Buffer.concat([merged, Buffer.from([42])]));
    assert.equal(decoded.nextOffset, merged.length);
    const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: merged }, { s: left }] },
      { protocolRevision: 54493, blockInfo: true });
    const [received] = await decodeNativeBlocks(block, 54493);
    assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(merged));
    assert.deepEqual(Buffer.from(received.rows[1].s), Buffer.from(left));
    assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, -1)));
  }
  const layout = bitmapIntegerLayout('Int64');
  const type = aggregateFunctionDataType('groupBitmap', ['Int64']);
  const rows = Array.from({ length: 100 }, (_, i) => [(BigInt(i) << 32n) - 50n]);
  const state = aggregateFunctionStateForRows(type, rows);
  const bitmap = decodeBitmap(state, 0, layout);
  assert.deepEqual(encodeBitmap(bitmap), Buffer.from(state));
  assert.equal(finalizeAggregateFunctionState(type, state), 100n);
});

test('bitmap results and states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'bitmapBuild([toInt8(-1),0,1,-128])', 'bitmapToArray(bitmapBuild([true,false]))',
      'bitmapToArray(bitmapSubsetLimit(bitmapBuild([9,1,8,2,7,3,6,4,5]),0,4))',
      'bitmapToArray(bitmapTransform(bitmapBuild([1,2,3]),[1,2],[2,4]))',
      'bitmapMin(bitmapBuild(CAST([], \'Array(Int8)\')))',
      'bitmapContains(bitmapBuild([toInt8(-1)]),toInt8(-1))',
      ...['And', 'Or', 'Xor', 'Andnot'].flatMap((op) => [
        'bitmap' + op + '(bitmapBuild([5,2,9]),bitmapBuild([2,3]))',
        'bitmap' + op + 'Cardinality(bitmapBuild([5,2,9]),bitmapBuild([2,3]))',
      ]),
    ];
    const check = async (expressions, from = '') => {
      const sql = 'SELECT ' + expressions.map((expr, i) => expr + ' AS v' + i).join(',') + from;
      const result = await engine.execute(sql, { nativeOutput: true });
      const bytes = native(sql);
      let offset = 0;
      for (let i = 0; i < expressions.length; i++) {
        const type = result.columnTypes[i];
        const value = result.rows[0][result.columns[i]];
        const decoded = decodeRowBinaryValue(type, bytes, offset);
        assert.deepEqual(Buffer.from(encodeRowBinaryValue(type, value)), bytes.subarray(offset, decoded.nextOffset), expressions[i]);
        offset = decoded.nextOffset;
      }
      assert.equal(offset, bytes.length);
    };
    await check(expressions);
    for (const type of ['UInt8', 'Int16', 'UInt32', 'Int64', 'UInt64', 'Bool']) {
      const value = type === 'Bool' ? 'toBool(number%2)' : 'to' + type + '(number%43)';
      for (const count of [0, 1, 32, 33, 100]) {
        await check(['groupBitmap(' + value + ')', 'groupBitmapState(' + value + ')',
          'groupBitmapIfState(' + value + ',number%2=0)', 'groupBitmapStateIf(' + value + ',number%2=0)'],
        ' FROM numbers(' + count + ')');
      }
    }
    const from = ' FROM (SELECT groupBitmapState(toUInt32(number%5)) AS s FROM numbers(7) GROUP BY number%3)';
    await check(['groupBitmapAnd(s)', 'groupBitmapOr(s)', 'groupBitmapXor(s)',
      'groupBitmapAndState(s)', 'groupBitmapOrState(s)', 'groupBitmapXorState(s)',
      'groupBitmapAndIfState(s,1)', 'groupBitmapAndStateIf(s,0)',
      'bitmapToArray(groupBitmapOrState(s))'], from);
  });
});

test('portable roaring states exchange with ClickHouse', { skip: !reference }, () => {
  for (const [type, values, expression] of [
    ['UInt32', Array.from({ length: 6000 }, (_, i) => i * 2), 'toUInt32(number*2)'],
    ['UInt32', Array.from({ length: 6000 }, (_, i) => i), 'toUInt32(number)'],
    ['Int16', Array.from({ length: 5000 }, (_, i) => i - 2500), 'toInt16(toInt64(number)-2500)'],
    ['UInt64', Array.from({ length: 200 }, (_, i) => BigInt(i) * 4294967297n), 'toUInt64(number)*4294967297'],
  ]) {
    const stateType = aggregateFunctionDataType('groupBitmap', [type]);
    const local = aggregateFunctionStateForRows(stateType, values.map((value) => [value]));
    const remote = native('SELECT groupBitmapState(' + expression + ') FROM numbers(' + values.length + ')');
    assert.deepEqual(Buffer.from(local), remote, type);
    assert.equal(finalizeAggregateFunctionState(stateType, remote), type.endsWith('64') ? BigInt(values.length) : values.length);
    const merged = mergeAggregateFunctionStates(stateType, remote, local);
    assert.equal(finalizeAggregateFunctionState(stateType, merged), type.endsWith('64') ? BigInt(values.length) : values.length);
  }
});
