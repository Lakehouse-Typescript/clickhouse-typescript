import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, validateAggregateFunctionState, ClickHouseEngine, MergeTreeStore,
  createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { convertVersionedNativeState } from '../dist/storage/aggregate-state.js';
import { decodeRowBinaryValue, encodeRowBinary, encodeRowBinaryValue } from '../dist/protocol/row-binary.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-deterministic-'));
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

function rows(count, start = 0) {
  return Array.from({ length: count }, (_, i) => [BigInt(start + i), BigInt(start + i)]);
}

test('deterministic quantiles support levels, aliases, nullable values and conditions', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT quantileDeterministic(number,number) AS a,quantilesDeterministic(1,0,0.25)(number,number) AS b,' +
      'medianDeterministicIf(number,number,number%2=0) AS c,' +
      'toTypeName(quantileDeterministic(toDate(number),number)) AS d FROM numbers(10)',
    );
    assert.deepEqual(result.rows, [{ a: 4.5, b: [9, 0, 2.25], c: 4, d: 'Date' }]);
    const empty = (await engine.execute(
      'SELECT quantileDeterministic(number,number) AS a,' +
      'quantileDeterministic(toNullable(number),number) AS b,' +
      'quantilesDeterministic(0,1)(number,number) AS c FROM numbers(0)',
    )).rows[0];
    assert.ok(Number.isNaN(empty.a));
    assert.equal(empty.b, null);
    assert.ok(empty.c.every(Number.isNaN));
    for (const sql of [
      'SELECT quantileDeterministic(number) FROM numbers(1)',
      'SELECT quantileDeterministic(number,toInt64(1)) FROM numbers(1)',
      'SELECT quantileDeterministic(toDecimal32(1,2),number) FROM numbers(1)',
      'SELECT quantilesDeterministic(number,number) FROM numbers(1)',
      'SELECT quantileDeterministic(2)(number,number) FROM numbers(1)',
      'SELECT quantiledeterministic(number,number) FROM numbers(1)',
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('deterministic states preserve samples, merge and validate both versions', () => {
  const current = aggregateFunctionDataType('quantileDeterministic', ['UInt64', 'UInt64'], [0.5]);
  const legacy = aggregateFunctionDataType('quantileDeterministic', ['UInt64', 'UInt64'], [0.5], 0);
  const left = aggregateFunctionStateForRows(current, rows(7000));
  const right = aggregateFunctionStateForRows(current, rows(13000, 7000));
  const whole = aggregateFunctionStateForRows(current, rows(20000));
  const merged = mergeAggregateFunctionStates(current, left, right);
  assert.equal(finalizeAggregateFunctionState(current, merged), finalizeAggregateFunctionState(current, whole));
  assert.ok(whole[whole.length - 1] > 0);
  const old = aggregateFunctionStateForRows(legacy, rows(10));
  assert.equal(old.length + 1, aggregateFunctionStateForRows(current, rows(10)).length);
  const upgraded = convertVersionedNativeState(current, old, 'read');
  assert.deepEqual(convertVersionedNativeState(current, upgraded, 'write'), Buffer.from(old));
  assert.equal(finalizeAggregateFunctionState(legacy, old), 4.5);
  const invalid = Buffer.from(whole);
  invalid[invalid.length - 1] = 32;
  assert.throws(() => validateAggregateFunctionState(current, invalid));
  assert.throws(() => validateAggregateFunctionState(current, whole.subarray(0, -1)));
  const encoded = encodeRowBinaryValue(current, whole);
  const decoded = decodeRowBinaryValue(current, Buffer.concat([encoded, Buffer.from([99])]));
  assert.equal(decoded.nextOffset, encoded.length);
  assert.deepEqual(Buffer.from(decoded.value), Buffer.from(whole));
});

test('native revisions carry the matching deterministic state version', async () => {
  const type = aggregateFunctionDataType('quantileDeterministic', ['UInt64', 'UInt64']);
  const state = aggregateFunctionStateForRows(type, rows(20000));
  const result = { columns: ['s'], columnTypes: [type], rows: [{ s: state }] };
  for (const revision of [54490, 54491]) {
    const bytes = encodeNativeBlock(result, { protocolRevision: revision, blockInfo: true });
    const [block] = await decodeNativeBlocks(bytes, revision);
    const received = block.rows[0].s;
    if (revision === 54490) {
      assert.ok(!block.columnTypes[0].includes('(1,'));
      assert.deepEqual(convertVersionedNativeState(type, received, 'read'), Buffer.concat([
        Buffer.from(state).subarray(0, -1), Buffer.from([0]),
      ]));
    } else {
      assert.equal(block.columnTypes[0], type);
      assert.deepEqual(Buffer.from(received), Buffer.from(state));
    }
  }
});

test('merging legacy deterministic states retains the new sampling degree', { skip: !reference }, async () => {
  const legacy = aggregateFunctionDataType('quantileDeterministic', ['UInt64', 'UInt64'], undefined, 0);
  const current = aggregateFunctionDataType('quantileDeterministic', ['UInt64', 'UInt64']);
  const first = aggregateFunctionStateForRows(legacy, rows(6000));
  const second = aggregateFunctionStateForRows(legacy, rows(6000, 6000));
  const input = Buffer.concat([first, second]);
  const expected = native('SELECT quantileDeterministicMergeState(s) FROM table', input, [
    '--input-format', 'RowBinary', '--structure', 's AggregateFunction(0, quantileDeterministic, UInt64, UInt64)',
  ]);
  assert.ok(expected[expected.length - 1] > 0);
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE legacy (s AggregateFunction(0, quantileDeterministic, UInt64, UInt64)) ENGINE=Memory');
    await engine.execute('INSERT INTO legacy SELECT CAST(quantileDeterministicState(number,number) AS ' +
      'AggregateFunction(0, quantileDeterministic, UInt64, UInt64)) FROM numbers(6000)');
    await engine.execute('INSERT INTO legacy SELECT CAST(quantileDeterministicState(number+6000,number+6000) AS ' +
      'AggregateFunction(0, quantileDeterministic, UInt64, UInt64)) FROM numbers(6000)');
    const result = await engine.execute('SELECT quantileDeterministicMergeState(s) AS s FROM legacy', { nativeOutput: true });
    assert.equal(result.columnTypes[0], current);
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), expected);
  });
});

test('deterministic quantiles and serialized states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const n of [0, 1, 10, 8192, 8193, 20000]) {
      const sql = 'SELECT quantilesDeterministic(1,0,0.25,0.5,0.99)(number,number) AS q,' +
        'quantileDeterministicState(number,number) AS s FROM numbers(' + n + ')';
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'),
        native(sql), 'rows ' + n);
    }
    const expressions = [
      'quantileDeterministicState(toInt8(number)-toInt8(5),number)',
      'quantileDeterministicState(toUInt128(number),toUInt128(number))',
      'quantileDeterministicState(toInt256(number),number)',
      'quantileDeterministicState(toFloat32(number)/7,number)',
      'quantileDeterministicState(toFloat64(number)/7,number)',
      'quantileDeterministicState(toBool(number%2),number)',
      'quantilesDeterministic(0,0.5,1)(toDate(number),number)',
      'quantilesDeterministic(0,0.5,1)(toDateTime(number),number)',
      'quantileDeterministicIfState(toNullable(number),number,number%2=0)',
      'quantilesDeterministicIfOrNull(0,1)(if(number%2=0,NULL,number),number,toUInt8(0))',
    ];
    const sql = 'SELECT ' + expressions.map((expression, i) => expression + ' AS c' + i).join(',') +
      ' FROM numbers(9)';
    assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql));
  });
});

test('plural deterministic states retain their nullable wrapper for empty input', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const count of [0, 1, 5]) {
      const sql = 'SELECT quantilesDeterministicState(0,1)(number,toNullable(number)) AS a,' +
        'quantilesDeterministicIfState(0,1)(toNullable(number),number,toUInt8(0)) AS b,' +
        'quantilesDeterministicIfOrNullState(0,1)(toNullable(number),number,toUInt8(0)) AS c FROM numbers(' + count + ')';
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql));
    }
  });
});

test('deterministic states exchange with ClickHouse in both directions', { skip: !reference }, async () => {
  const type = aggregateFunctionDataType('quantileDeterministic', ['UInt64', 'UInt64']);
  const ours = aggregateFunctionStateForRows(type, rows(20000));
  const theirs = native('SELECT quantileDeterministicState(number,number) FROM numbers(20000)');
  assert.deepEqual(Buffer.from(ours), theirs);
  const output = native('SELECT quantileDeterministicMerge(s) FROM table', ours, [
    '--input-format', 'RowBinary', '--structure', 's AggregateFunction(1, quantileDeterministic, UInt64, UInt64)',
  ]);
  const expected = Buffer.alloc(8);
  expected.writeDoubleLE(finalizeAggregateFunctionState(type, theirs));
  assert.deepEqual(output, expected);
});

test('deterministic states persist and exchange over the native protocol', { skip: !reference }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-deterministic-native-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const server = createNativeTcpServer(engine);
  try {
    await engine.execute('CREATE TABLE states (id UInt8,s AggregateFunction(quantileDeterministic, UInt64, UInt64)) ' +
      'ENGINE=AggregatingMergeTree ORDER BY id');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(reference, ['client', '--host', '127.0.0.1', '--port',
        String(server.address().port), '--query', query], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    const state = native('SELECT quantileDeterministicState(number,number) FROM numbers(10)');
    const type = aggregateFunctionDataType('quantileDeterministic', ['UInt64', 'UInt64']);
    const legacy = convertVersionedNativeState(type, state, 'write');
    await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([1]), legacy]));
    const result = await run('SELECT s FROM states FORMAT RowBinary');
    assert.deepEqual(result.stdout, legacy);
    await engine.execute('OPTIMIZE TABLE states FINAL');
    const merged = await run('SELECT quantileDeterministicMerge(s) FROM states FORMAT RowBinary');
    assert.deepEqual(merged.stdout, native('SELECT quantileDeterministic(number,number) FROM numbers(10)'));
  } finally {
    await closeNativeTcpServer(server);
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});
