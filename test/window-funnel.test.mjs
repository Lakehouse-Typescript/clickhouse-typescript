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
import { decodeRowBinaryValue, encodeRowBinary } from '../dist/protocol/row-binary.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-funnel-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine, root);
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

test('windowFunnel finds ordered events and applies its modes', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT windowFunnel(2)(number,number%5=0,number%5=1,number%5=2) AS a,' +
      'windowFunnel(1)(number,number%5=0,number%5=1,number%5=2) AS b FROM numbers(10)',
    );
    assert.deepEqual(result.rows, [{ a: 3, b: 2 }]);
    assert.deepEqual((await engine.execute(
      "SELECT windowFunnel(10)(number,toUInt8(1),toUInt8(1),toUInt8(1)) AS a," +
      "windowFunnel(10,'strict_once')(number,toUInt8(1),toUInt8(1),toUInt8(1)) AS b," +
      "windowFunnel(10,'strict_increase')(number,toUInt8(1),toUInt8(1),toUInt8(1)) AS c FROM numbers(1)",
    )).rows, [{ a: 3, b: 1, c: 1 }]);
    assert.deepEqual((await engine.execute(
      "SELECT windowFunnel(10,'strict_order')(number,number=0,number=2,(number=1 OR number=3)) AS a," +
      "windowFunnel(10,'strict_order','allow_reentry')(number,number=0,number=2,(number=1 OR number=3)) AS b " +
      'FROM numbers(4)',
    )).rows, [{ a: 1, b: 3 }]);
    assert.deepEqual((await engine.execute(
      'SELECT windowFunnel(5)(toNullable(number),toUInt8(0),toUInt8(0)) AS a FROM numbers(0)',
    )).rows, [{ a: null }]);
    for (const sql of [
      "SELECT windowFunnel(5,'allow_reentry')(number,toUInt8(1)) FROM numbers(1)",
      "SELECT windowFunnel(5,'strict')(number,toUInt8(1)) FROM numbers(1)",
      'SELECT windowFunnel(0.5)(number,toUInt8(1)) FROM numbers(1)',
      'SELECT windowFunnel(5)(number,toBool(1)) FROM numbers(1)',
      'SELECT windowFunnel(5)(toDateTime64(1,3),toUInt8(1))',
      'SELECT windowfunnel(5)(number,toUInt8(1)) FROM numbers(1)',
    ]) await assert.rejects(engine.execute(sql), sql);
  });
});

test('windowFunnel states merge and round trip through both binary formats', async () => {
  const type = aggregateFunctionDataType('windowFunnel', ['UInt64', 'UInt8', 'UInt8', 'UInt8'], [5n, 'strict_once']);
  const a = aggregateFunctionStateForRows(type, [[0n, 1, 0, 0], [1n, 0, 1, 0]]);
  const b = aggregateFunctionStateForRows(type, [[2n, 0, 0, 1]]);
  const merged = mergeAggregateFunctionStates(type, a, b);
  assert.equal(finalizeAggregateFunctionState(type, merged), 3);
  assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
  assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, -1)));
  const decoded = decodeRowBinaryValue(type, Buffer.concat([merged, Buffer.from([42])]));
  assert.equal(decoded.nextOffset, merged.length);
  const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: merged }] },
    { protocolRevision: 54493, blockInfo: true });
  const [received] = await decodeNativeBlocks(block, 54493);
  assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(merged));
  assert.deepEqual(Buffer.from(createEmptyAggregateFunctionState(type)).subarray(0, 9), Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 0]));
});

test('windowFunnel modes and state bytes agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const modes = ['', ",'strict_order'", ",'strict_increase'", ",'strict_deduplication'", ",'strict_once'",
      ",'strict_once','strict_order','allow_reentry','strict_increase'"];
    const inputs = [
      'number,number%5=0,number%5=1,number%5=2',
      'cityHash64(number)%17,number%2=0,number%3=0,number%4=0',
      'toDate(number%20),number%5=0,number%5=1,number%5=2',
      'if(number%4=0,CAST(NULL AS Nullable(UInt64)),toNullable(number)),toUInt8(number%3=0),toUInt8(number%3=1)',
    ];
    for (const args of inputs) for (const count of [0, 1, 12]) {
      const fields = modes.flatMap((mode, index) => {
        const state = `windowFunnelState(5${mode})(${args})`;
        return [`windowFunnel(5${mode})(${args}) AS v${index}`, `${state} AS s${index}`,
          `finalizeAggregation(${state}) AS f${index}`, `toTypeName(${state}) AS t${index}`];
      });
      const sql = `SELECT ${fields.join(',')} FROM numbers(${count})`;
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql), args + ' ' + count);
    }
  });
});

test('windowFunnel states exchange with ClickHouse', { skip: !reference }, () => {
  for (const modes of [[], ['strict_once'], ['strict_order'], ['strict_once', 'strict_order', 'allow_reentry']]) {
    const type = aggregateFunctionDataType('windowFunnel', ['UInt64', 'UInt8', 'UInt8'], [5n, ...modes]);
    const states = [
      aggregateFunctionStateForRows(type, [[0n, 1, 0], [2n, 0, 1]]),
      aggregateFunctionStateForRows(type, [[3n, 1, 0], [4n, 0, 1]]),
    ];
    const merged = mergeAggregateFunctionStates(type, createEmptyAggregateFunctionState(type), states[0]);
    const result = mergeAggregateFunctionStates(type, merged, states[1]);
    const parameters = [5, ...modes.map((mode) => `'${mode}'`)].join(',');
    const input = Buffer.concat(states.map((state) => Buffer.from(state)));
    const schema = ['--input-format', 'RowBinary', '--structure', 's ' + type];
    assert.deepEqual(native(`SELECT windowFunnelMergeState(${parameters})(s) FROM table`, input, schema), Buffer.from(result));
    assert.deepEqual(native(`SELECT windowFunnelMerge(${parameters})(s) FROM table`, input, schema),
      Buffer.from([finalizeAggregateFunctionState(type, result)]));
  }
});
