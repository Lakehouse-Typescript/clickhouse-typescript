import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';

test('weighted exact states combine weights and preserve zero weights', () => {
  const type = aggregateFunctionDataType('quantilesExactWeighted', ['UInt16', 'UInt64'], [0, 0.5, 1]);
  const a = aggregateFunctionStateForRows(type, [[3, 2n], [1, 4n]]);
  const b = aggregateFunctionStateForRows(type, [[2, 1n], [1, 1n], [0, 0n]]);
  assert.deepEqual(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, a, b)), [0, 1, 3]);
  const floats = aggregateFunctionDataType('quantileExactWeighted', ['Float64', 'UInt8'], [0.5]);
  const zeros = aggregateFunctionStateForRows(floats, [[0, 1], [-0, 1]]);
  assert.equal(zeros[0], 2);
  const sameFloat = aggregateFunctionDataType('quantileExactWeighted', ['Float32', 'UInt8'], [0.5]);
  assert.equal(aggregateFunctionStateForRows(sameFloat, [[0.1, 1], [Math.fround(0.1), 2]])[0], 1);
  const decimal = aggregateFunctionDataType('quantilesExactWeightedInterpolated', ['Decimal(9, 2)', 'UInt8'], [0, 0.25, 0.5, 0.75, 1]);
  const decimalState = aggregateFunctionStateForRows(decimal, [[-200n, 1], [-100n, 1], [0n, 1], [100n, 1]]);
  assert.deepEqual(finalizeAggregateFunctionState(decimal, decimalState), [-200n, -125n, -50n, 25n, 100n]);
  const wideDate = aggregateFunctionDataType('quantileExactWeightedInterpolated', ['DateTime64(9)', 'UInt8'], [0.5]);
  assert.equal(finalizeAggregateFunctionState(wideDate, aggregateFunctionStateForRows(wideDate, [[9007199254740993n, 1], [9007199254740996n, 1]])), 9007199254740994n);
  const empty = aggregateFunctionDataType('quantileExactWeightedInterpolated', ['Nullable(UInt64)', 'UInt8'], [0.5]);
  assert.ok(Number.isNaN(finalizeAggregateFunctionState(empty, aggregateFunctionStateForRows(empty, [[1n, 0]]))));
  assert.equal(finalizeAggregateFunctionState(empty, aggregateFunctionStateForRows(empty, [[null, 1]])), null);
  assert.throws(() => aggregateFunctionStateForRows(type, [[1, 0xffff_ffff_ffff_ffffn], [1, 1n]]));
});

test('weighted exact quantiles support SQL, conditionals and state releveling', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-weighted-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute(
      'SELECT quantileExactWeighted(0.5)(number,number) AS a, ' +
      'quantilesExactWeighted(0,0.5,1)(number,toBool(number)) AS b, ' +
      'quantileExactWeightedIf(0.5)(number,number,number>1) AS c FROM numbers(4)',
    );
    assert.deepEqual(result.rows, [{ a: 2n, b: [0n, 2n, 3n], c: 3n }]);
    const interpolated = await engine.execute(
      'SELECT quantileExactWeightedInterpolated(0.5)(number,toUInt8(1)) AS a, ' +
      'quantilesExactWeightedInterpolated(0,0.25,0.5,0.75,1)(number,number) AS b, ' +
      'toTypeName(quantileExactWeightedInterpolated(0.5)(toDecimal32(number,2),number)) AS t FROM numbers(4)',
    );
    assert.deepEqual(interpolated.rows, [{ a: 1.5, b: [1, 2, 2.5, 3, 3], t: 'Decimal(9, 2)' }]);
    await assert.rejects(engine.execute('SELECT quantileExactWeightedInterpolatedMerge(0.5)(s) FROM ' +
      '(SELECT quantileExactWeightedState(0.5)(number,number) AS s FROM numbers(3))'));
    const merged = await engine.execute(
      'SELECT quantilesExactWeightedMerge(0,0.5,1)(s) AS a, ' +
      'toTypeName(quantilesExactWeightedMergeState(0,1)(s)) AS t FROM ' +
      '(SELECT quantileExactWeightedState(0.25)(number,number) AS s FROM numbers(4) GROUP BY number%2)',
    );
    assert.deepEqual(merged.rows, [{ a: [0n, 2n, 3n], t: 'AggregateFunction(quantilesExactWeighted(0, 1), UInt64, UInt64)' }]);
    await assert.rejects(engine.execute('SELECT quantileExactWeighted(0.5)(number,toInt64(1)) FROM numbers(2)'));
    await assert.rejects(engine.execute('SELECT quantileExactWeighted(0.5)(number) FROM numbers(2)'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('weighted exact states exchange with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-weighted-native-'));
  let server;
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, s AggregateFunction(quantileExactWeighted(0.5), UInt16, UInt8)) ENGINE = MergeTree ORDER BY id');
    const reference = spawnSync(binary, ['local', '-q',
      'SELECT quantileExactWeightedState(0.5)(toUInt16(number%3),toUInt8(number+1)) FROM numbers(5) FORMAT RowBinary',
    ], { timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(binary, [
        'client', '--host', '127.0.0.1', '--port', String(server.address().port), '--query', query,
      ], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([1]), reference.stdout]));
    await engine.execute('INSERT INTO states SELECT 2, quantileExactWeightedState(0.5)(toUInt16(number),toUInt8(number+1)) FROM numbers(4)');
    const bytes = await run('SELECT s FROM states WHERE id=2 FORMAT RowBinary');
    const decoded = spawnSync(binary, ['local', '--structure', 's AggregateFunction(quantileExactWeighted(0.5), UInt16, UInt8)',
      '--input-format', 'RowBinary', '-q', 'SELECT quantileExactWeightedMerge(0.9)(s) FROM table'],
    { input: bytes.stdout, timeout: 60_000 });
    assert.ifError(decoded.error);
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    assert.equal(decoded.stdout.toString(), '3\n');
    const merged = await run('SELECT quantileExactWeightedMerge(0.5)(s) FROM states WHERE id=1');
    assert.equal(merged.stdout.toString(), '1\n');
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});


test('weighted interpolated decimal and date states agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, () => {
  for (const [valueType, rows, expected] of [
    ['Decimal(9, 2)', [[-200n, 1], [-100n, 1], [0n, 1], [100n, 1]], -50n],
    ['DateTime64(9)', [[9007199254740993n, 1], [9007199254740996n, 1]], 9007199254740994n],
  ]) {
    const type = aggregateFunctionDataType('quantileExactWeightedInterpolated', [valueType, 'UInt8'], [0.5]);
    const state = aggregateFunctionStateForRows(type, rows);
    assert.equal(finalizeAggregateFunctionState(type, state), expected);
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--structure', `s ${type}`, '--input-format', 'RowBinary', '-q',
      'SELECT quantileExactWeightedInterpolatedMerge(0.5)(s) FROM table FORMAT RowBinary',
    ], { input: state, timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    const result = valueType.startsWith('Decimal') ? BigInt(reference.stdout.readInt32LE()) : reference.stdout.readBigInt64LE();
    assert.equal(result, expected);
  }
});
