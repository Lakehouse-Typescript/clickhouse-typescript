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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-dd-'));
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
    ...extra, '--query', sql + ' FORMAT RowBinary'], { input, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('DDSketch quantiles handle levels, aliases, empty input and conditions', async () => {
  await withEngine(async (engine) => {
    const row = (await engine.execute(
      'SELECT quantileDD(0.5)(toFloat64(1)) AS a,medianDD(0.5)(toFloat64(1)) AS b,' +
      'quantilesDD(0.5,1,0,0.5)(toFloat64(1)) AS c,' +
      'quantileDDIf(0.5)(number,number=0) AS d,' +
      'toTypeName(quantileDD(0.01)(toDateTime(number))) AS type FROM numbers(3)',
    )).rows[0];
    assert.deepEqual(row, { a: 1.5, b: 1.5, c: [1.5, 1.5, 1.5], d: 0, type: 'DateTime' });
    const empty = (await engine.execute(
      'SELECT quantileDD(0.01)(number) AS a,quantileDD(0.01)(toNullable(number)) AS b,' +
      'quantilesDD(0.01,0,1)(number) AS c,quantileDDOrNull(0.01)(number) AS d FROM numbers(0)',
    )).rows[0];
    assert.ok(Number.isNaN(empty.a));
    assert.equal(empty.b, null);
    assert.ok(empty.c.every(Number.isNaN));
    assert.equal(empty.d, null);
    for (const sql of [
      'SELECT quantileDD(number) FROM numbers(1)',
      'SELECT quantileDD(0)(number) FROM numbers(1)',
      'SELECT quantileDD(1)(number) FROM numbers(1)',
      'SELECT quantileDD(0.0000001)(number) FROM numbers(1)',
      'SELECT quantilesDD(0.01)(number) FROM numbers(1)',
      'SELECT quantileDD(0.01,2)(number) FROM numbers(1)',
      'SELECT quantileDD(0.01)(toInt128(1))',
      'SELECT quantileDD(0.01)(toDecimal32(1,2))',
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('DDSketch states merge, preserve wire boundaries and reject malformed data', async () => {
  const type = aggregateFunctionDataType('quantileDD', ['Float64'], [0.01, 0.5]);
  const rows = Array.from({ length: 100 }, (_, i) => [i - 50]);
  const left = aggregateFunctionStateForRows(type, rows.slice(0, 40));
  const right = aggregateFunctionStateForRows(type, rows.slice(40));
  const whole = aggregateFunctionStateForRows(type, rows);
  const merged = mergeAggregateFunctionStates(type, left, right);
  assert.deepEqual(Buffer.from(merged), Buffer.from(whole));
  assert.equal(finalizeAggregateFunctionState(type, merged), finalizeAggregateFunctionState(type, whole));
  assert.doesNotThrow(() => validateAggregateFunctionState(type, whole));
  assert.throws(() => validateAggregateFunctionState(type, whole.subarray(0, -1)));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.concat([whole, Buffer.from([0])])));
  for (const [offset, value] of [[0, 0], [9, 1]]) {
    const broken = Buffer.from(whole);
    broken[offset] = value;
    assert.throws(() => validateAggregateFunctionState(type, broken));
  }
  const encoded = encodeRowBinaryValue(type, whole);
  const decoded = decodeRowBinaryValue(type, Buffer.concat([encoded, Buffer.from([99])]));
  assert.equal(decoded.nextOffset, encoded.length);
  assert.deepEqual(Buffer.from(decoded.value), Buffer.from(whole));
  const result = { columns: ['s'], columnTypes: [type], rows: [{ s: whole }] };
  const [block] = await decodeNativeBlocks(encodeNativeBlock(result, { protocolRevision: 54491, blockInfo: true }), 54491);
  assert.deepEqual(Buffer.from(block.rows[0].s), Buffer.from(whole));
});

test('DDSketch merges respect the requested accuracy', async () => {
  await withEngine(async (engine) => {
    const row = (await engine.execute(
      'SELECT quantileDDMerge(0.1)(s) AS a,quantileDDMerge(0.01)(s) AS b,' +
      'toTypeName(quantileDDMergeState(0.1)(s)) AS type ' +
      'FROM (SELECT quantileDDState(0.01)(toFloat64(number)) AS s FROM numbers(100))',
    )).rows[0];
    assert.notEqual(row.a, row.b);
    assert.match(row.type, /quantileDD\(0\.1/);
  });
});

test('DDSketch bin boundaries and serialized states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const count of [0, 1, 10, 100, 1000, 10000]) {
      const sql = 'SELECT quantileDDState(0.5)(number) AS a,' +
        'quantileDDState(0.01)(toFloat64(number)/7-6) AS b,' +
        'quantilesDD(0.01,0,0.1,0.5,0.9,1)(toFloat64(number)/7-6) AS c FROM numbers(' + count + ')';
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql), 'rows ' + count);
    }
    const expressions = [
      'quantileDDState(0.01)(if(number%2=0,toFloat64(0),-toFloat64(number)/3))',
      'quantilesDD(0.01,0,0.5,1)(toDate(number))',
      'quantilesDD(0.01,0,0.5,1)(toDateTime(number))',
      'quantileDDIfState(0.01)(toNullable(number),number%2=0)',
      'quantilesDDIfOrNullState(0.01,0,1)(toNullable(number),toUInt8(0))',
    ];
    const sql = 'SELECT ' + expressions.map((expression, i) => expression + ' AS c' + i).join(',') + ' FROM numbers(9)';
    assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql));
  });
});

test('DDSketch states exchange with ClickHouse and merge at different accuracies', { skip: !reference }, async () => {
  const type = aggregateFunctionDataType('quantileDD', ['Float64'], [0.01]);
  const rows = Array.from({ length: 100 }, (_, i) => [i]);
  const ours = aggregateFunctionStateForRows(type, rows);
  const theirs = native('SELECT quantileDDState(0.01)(toFloat64(number)) FROM numbers(100)');
  assert.deepEqual(Buffer.from(ours), theirs);
  const merged = native('SELECT quantileDDMergeState(0.1)(s) FROM table', ours, [
    '--input-format', 'RowBinary', '--structure', 's AggregateFunction(quantileDD(0.01), Float64)',
  ]);
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT quantileDDMergeState(0.1)(s) AS s FROM ' +
      '(SELECT quantileDDState(0.01)(toFloat64(number)) AS s FROM numbers(100))', { nativeOutput: true },
    );
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), merged);
  });
});
