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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-retention-'));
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

test('retention records events across rows and skips nullable rows', async () => {
  await withEngine(async (engine) => {
    const row = (await engine.execute(
      'SELECT retention(toUInt8(number=0),toUInt8(number=1),toUInt8(number=2)) AS a,' +
      'retention(toUInt8(number=1),toUInt8(number=0),toUInt8(0)) AS b,' +
      'retention(toUInt8(0),toUInt8(1)) AS c,' +
      'retention(toNullable(toUInt8(number=0)),CAST(NULL AS Nullable(UInt8))) AS d ' +
      'FROM numbers(3)',
    )).rows[0];
    assert.deepEqual(row, { a: [1, 1, 1], b: [1, 1, 0], c: [0, 0], d: [0, 0] });
    const empty = (await engine.execute(
      'SELECT retention(toUInt8(number=0),toUInt8(number=1)) AS a,' +
      'retentionOrNull(toUInt8(number=0),toUInt8(number=1)) AS b FROM numbers(0)',
    )).rows[0];
    assert.deepEqual(empty, { a: [0, 0], b: [] });
    for (const sql of [
      'SELECT retention(1)', 'SELECT retention(toUInt16(1),toUInt8(1))',
      'SELECT retention(1,2)(toUInt8(1),toUInt8(1))',
      'SELECT retention(' + Array(33).fill('toUInt8(1)').join(',') + ')',
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('retention states merge and round trip through both binary formats', async () => {
  const types = Array(32).fill('UInt8');
  const type = aggregateFunctionDataType('retention', types);
  const a = aggregateFunctionStateForRows(type, [types.map((_, i) => Number(i === 0))]);
  const b = aggregateFunctionStateForRows(type, [types.map((_, i) => Number(i === 31))]);
  const merged = mergeAggregateFunctionStates(type, a, b);
  assert.deepEqual(Buffer.from(merged), Buffer.from([1, 0, 0, 128]));
  assert.deepEqual(finalizeAggregateFunctionState(type, merged), types.map((_, i) => Number(i === 0 || i === 31)));
  assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
  assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, 3)));
  const bytes = encodeRowBinaryValue(type, merged);
  const decoded = decodeRowBinaryValue(type, Buffer.concat([bytes, Buffer.from([42])]));
  assert.equal(decoded.nextOffset, bytes.length);
  assert.deepEqual(Buffer.from(decoded.value), Buffer.from(merged));
  const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: merged }] },
    { protocolRevision: 54491, blockInfo: true });
  const [received] = await decodeNativeBlocks(block, 54491);
  assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(merged));
});

test('retention results and states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'retention(toUInt8(number=0),toUInt8(number=1),toUInt8(number=2))',
      'retention(toNullable(toUInt8(number=0)),toUInt8(number=1))',
      'retention(toNullable(toUInt8(number=0)),CAST(NULL AS Nullable(UInt8)))',
      'retentionIf(toUInt8(number=0),toUInt8(number=1),toUInt8(number%2=0))',
      'retentionOrNull(toUInt8(number=0),toUInt8(number=1))',
      'retentionIfOrNull(toUInt8(number=0),toUInt8(number=1),toUInt8(number>100))',
      'retentionIfOrDefault(toUInt8(number=0),toUInt8(number=1),toUInt8(number>100))',
      'retentionState(toUInt8(number=0),toUInt8(number=1))',
      'retentionState(toNullable(toUInt8(number=0)),toUInt8(number=1))',
      'retentionIfState(toNullable(toUInt8(number=0)),toUInt8(number=1),toUInt8(number%2=0))',
      'retentionStateIf(toNullable(toUInt8(number=0)),toUInt8(number=1),toUInt8(number%2=0))',
    ];
    for (const count of [0, 1, 3, 10]) {
      const sql = 'SELECT ' + expressions.map((expr, index) => expr + ' AS c' + index).join(',') +
        ' FROM numbers(' + count + ')';
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql),
        'rows ' + count);
    }
  });
});

test('retention states exchange with ClickHouse', { skip: !reference }, () => {
  const type = aggregateFunctionDataType('retention', ['UInt8', 'UInt8', 'UInt8']);
  const state = aggregateFunctionStateForRows(type, [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
  assert.deepEqual(Buffer.from(state), native(
    'SELECT retentionState(toUInt8(number=0),toUInt8(number=1),toUInt8(number=2)) FROM numbers(3)',
  ));
  assert.deepEqual(native('SELECT retentionMerge(s) FROM table', state, [
    '--input-format', 'RowBinary', '--structure', 's ' + type,
  ]), encodeRowBinaryValue('Array(UInt8)', finalizeAggregateFunctionState(type, state)));
});
