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
  mergeAggregateFunctionStates, mergeAggregateFunctionStateValues, ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';

test('reservoir quantiles interpolate and merge typed states', () => {
  const type = aggregateFunctionDataType('quantiles', ['UInt64'], [0, 0.5, 1]);
  const left = aggregateFunctionStateForRows(type, [[0n], [1n]]);
  const right = aggregateFunctionStateForRows(type, [[2n], [3n]]);
  assert.deepEqual(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, left, right)), [0, 1.5, 3]);
  const decimal = aggregateFunctionDataType('quantile', ['Decimal(38, 2)'], [0.5]);
  assert.equal(finalizeAggregateFunctionState(decimal, aggregateFunctionStateForRows(decimal, [[-101n], [100n]])), 0n);
  const timestamp = aggregateFunctionDataType('quantile', ['DateTime64(9)'], [0.5]);
  assert.equal(finalizeAggregateFunctionState(timestamp, aggregateFunctionStateForRows(timestamp,
    [[1797292800000000001n], [1797292800000000003n]])), 1797292800000000002n);
  const nullable = aggregateFunctionDataType('quantile', ['Nullable(Float64)']);
  assert.equal(finalizeAggregateFunctionState(nullable, aggregateFunctionStateForRows(nullable, [[null]])), null);
  assert.ok(Number.isNaN(finalizeAggregateFunctionState(nullable, aggregateFunctionStateForRows(nullable, [[NaN]]))));
  const empty = finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, []));
  assert.ok(empty.every(Number.isNaN));
});

test('reservoir quantiles support SQL, aliases, conditions, windows and releveling', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-reservoir-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute(
      'SELECT quantile(number) AS a, quantiles(0,0.5,1)(number) AS b, median(number) AS c, ' +
      'quantileIf(0.5)(number,number>1) AS d, toTypeName(quantile(toDate(number))) AS t FROM numbers(4)');
    assert.deepEqual(result.rows, [{ a: 1.5, b: [0, 1.5, 3], c: 1.5, d: 2.5, t: 'Date' }]);
    const dates = await engine.execute(
      'SELECT quantile(toDate(number)) AS d, quantile(toDateTime(number)) AS t FROM numbers(4)');
    assert.equal(dates.rows[0].d, '1970-01-02');
    assert.equal(typeof dates.rows[0].t, 'string');
    const merged = await engine.execute(
      'SELECT quantilesMerge(0,0.5,1)(s) AS a, toTypeName(quantileMergeState(0.9)(s)) AS t FROM ' +
      '(SELECT quantileState(0.2)(number) AS s FROM numbers(4) GROUP BY number%2)');
    assert.deepEqual(merged.rows, [{ a: [0, 1.5, 3], t: 'AggregateFunction(quantile(0.9), UInt64)' }]);
    const window = await engine.execute(
      'SELECT quantile(number) OVER (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS a FROM numbers(3)');
    assert.deepEqual(window.rows, [{ a: 0 }, { a: 0.5 }, { a: 1 }]);
    await assert.rejects(engine.execute('SELECT quantile(1.1)(number) FROM numbers(2)'));
    await assert.rejects(engine.execute('SELECT quantiles(number) FROM numbers(2)'));
    await assert.rejects(engine.execute('SELECT quantile(toString(number)) FROM numbers(2)'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reservoir state bytes agree with ClickHouse including sampling', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  for (const count of [0, 17, 8193, 10000]) {
    const reference = spawnSync(binary, ['local', '-q',
      `SELECT quantileState(number) FROM numbers(${count}) FORMAT RowBinary`], { timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    const type = aggregateFunctionDataType('quantile', ['UInt64']);
    const state = aggregateFunctionStateForRows(type, Array.from({ length: count }, (_, i) => [BigInt(i)]));
    assert.deepEqual(Buffer.from(state), reference.stdout, `count ${count}`);
  }
});

test('reservoir states exchange with ClickHouse over native protocol', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-reservoir-native-'));
  let server;
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, s AggregateFunction(quantile(0.5), UInt64), n UInt8) ENGINE = MergeTree ORDER BY id');
    const reference = spawnSync(binary, ['local', '-q',
      'SELECT quantileState(0.5)(number),toUInt8(9) FROM numbers(9000) FORMAT RowBinary'], { timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(binary, ['client', '--host', '127.0.0.1', '--port',
        String(server.address().port), '--query', query], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([1]), reference.stdout]));
    await engine.execute('INSERT INTO states SELECT 2,quantileState(0.5)(number),toUInt8(7) FROM numbers(4)');
    const bytes = await run('SELECT s FROM states WHERE id=2 FORMAT RowBinary');
    const decoded = spawnSync(binary, ['local', '--structure', 's AggregateFunction(quantile(0.5), UInt64)',
      '--input-format', 'RowBinary', '-q', 'SELECT quantileMerge(0.5)(s) FROM table'], { input: bytes.stdout, timeout: 60_000 });
    assert.ifError(decoded.error);
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    assert.equal(decoded.stdout.toString(), '1.5\n');
    const merged = await run('SELECT quantileMerge(0.5)(s),max(n) FROM states WHERE id=1');
    assert.ok(Number.isFinite(Number(merged.stdout.toString().split('\t')[0])));
    assert.equal(merged.stdout.toString().trim().split('\t')[1], '9');
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});


test('merged reservoir states agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  const reference = spawnSync(binary, ['local', '-q',
    'SELECT quantileMergeState(s) FROM (SELECT quantileState(number) s FROM numbers(9000) ' +
    'UNION ALL SELECT quantileState(number+9000) s FROM numbers(9000)) SETTINGS max_threads=1 FORMAT RowBinary'], { timeout: 60_000 });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr.toString());
  const type = aggregateFunctionDataType('quantile', ['UInt64']);
  const states = [0, 9000].map((start) => aggregateFunctionStateForRows(type,
    Array.from({ length: 9000 }, (_, i) => [BigInt(start + i)])));
  assert.deepEqual(Buffer.from(mergeAggregateFunctionStateValues(type, states)), reference.stdout);
});


test('typed reservoir interpolation agrees with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, () => {
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, ['local', '-q',
    "SELECT quantile(0.5)(toDecimal256('123456789012345678901234567890.01',2)+toDecimal256(number,2)), " +
    "quantile(0.5)(toDateTime64('2026-12-15 00:00:00.000000001',9,'UTC')+toIntervalNanosecond(number*2)) " +
    'FROM numbers(2) FORMAT RowBinary'], { timeout: 60_000 });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr.toString());
  const decimal = aggregateFunctionDataType('quantile', ['Decimal(76, 2)'], [0.5]);
  const base = 12345678901234567890123456789001n;
  const actualDecimal = finalizeAggregateFunctionState(decimal, aggregateFunctionStateForRows(decimal, [[base], [base + 100n]]));
  const decimalBytes = Buffer.alloc(32);
  let encoded = BigInt.asUintN(256, actualDecimal);
  for (let i = 0; i < 32; i++) { decimalBytes[i] = Number(encoded & 255n); encoded >>= 8n; }
  const timestamp = aggregateFunctionDataType('quantile', ["DateTime64(9, 'UTC')"], [0.5]);
  const actualTimestamp = finalizeAggregateFunctionState(timestamp, aggregateFunctionStateForRows(timestamp,
    [[1797292800000000001n], [1797292800000000003n]]));
  const timestampBytes = Buffer.alloc(8);
  timestampBytes.writeBigInt64LE(actualTimestamp);
  assert.deepEqual(Buffer.concat([decimalBytes, timestampBytes]), reference.stdout);
});
