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
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';

const names = ['covarPop', 'covarSamp', 'corr', 'covarPopStable', 'covarSampStable', 'corrStable'];

test('covariance and correlation states merge and handle missing data', () => {
  for (const name of names) {
    const type = aggregateFunctionDataType(name, ['Float64', 'Float64']);
    const left = aggregateFunctionStateForRows(type, [[0, 1], [1, 3]]);
    const right = aggregateFunctionStateForRows(type, [[2, 5], [3, 7]]);
    const actual = finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, left, right));
    const expected = name.startsWith('corr') ? 1 : name.includes('Samp') ? 10 / 3 : 2.5;
    assert.ok(Math.abs(actual - expected) < 1e-14, name);
    const empty = finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, []));
    assert.ok(name.endsWith('Stable') ? empty === Infinity : Number.isNaN(empty), name);
    const nullable = aggregateFunctionDataType(name, ['Nullable(Float64)', 'Float64']);
    assert.equal(finalizeAggregateFunctionState(nullable, aggregateFunctionStateForRows(nullable, [[null, 1], [2, null]])), null);
  }
  const regular = aggregateFunctionDataType('corr', ['Float32', 'Float32']);
  assert.equal(aggregateFunctionStateForRows(regular, [[1, 2], [2, 4]]).length, 24);
  const stable = aggregateFunctionDataType('covarPopStable', ['Decimal(9, 2)', 'Float64']);
  assert.equal(finalizeAggregateFunctionState(stable, aggregateFunctionStateForRows(stable, [[100n, 2], [200n, 4]])), 0.5);
  assert.throws(() => aggregateFunctionDataType('corr', ['Decimal(9, 2)', 'UInt8']));
  assert.throws(() => aggregateFunctionDataType('covarPop', ['Int128', 'UInt8']));
});

test('bivariate statistics support SQL, conditionals, windows and state combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bivariate-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute(
      'SELECT covarPop(number,number*2+1) AS a, covarSampStable(number,number*2+1) AS b, ' +
      'corrStable(number,number*2+1) AS c, covarPopIf(number,number,number>1) AS d, ' +
      'toTypeName(corr(toFloat32(number),toFloat32(number))) AS t, toTypeName(COVAR_POP(number,number)) AS u FROM numbers(4)');
    assert.deepEqual(result.rows, [{ a: 2.5, b: 10 / 3, c: 1, d: 0.25, t: 'Float32', u: 'Float64' }]);
    const merged = await engine.execute(
      'SELECT corrStableMerge(s) AS a, toTypeName(corrStableMergeState(s)) AS t FROM ' +
      '(SELECT corrStableState(number,number*2+1) AS s FROM numbers(4) GROUP BY number%2)');
    assert.deepEqual(merged.rows, [{ a: 1, t: 'AggregateFunction(corrStable, UInt64, UInt64)' }]);
    const window = await engine.execute(
      'SELECT covarPopStable(number,number) OVER (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS a FROM numbers(3)');
    assert.deepEqual(window.rows, [{ a: 0 }, { a: 0.25 }, { a: 2 / 3 }]);
    const temporal = await engine.execute(
      'SELECT varPopStable(toDate(number)) AS a, covarPopStable(toDate(number),number) AS b, ' +
      'varPopStable(toDateTime64(number/10,3)) AS c, covarPopStable(toDateTime64(number/10,3),number) AS d FROM numbers(3)');
    assert.deepEqual(temporal.rows, [{ a: 2 / 3, b: 2 / 3, c: 0.006666666666666668, d: 0.06666666666666667 }]);
    const nullable = await engine.execute(
      'SELECT corr(toNullable(number),toNullable(number)) AS a, corrStable(NULL,number) AS b, ' +
      'toTypeName(corrStableState(NULL,number)) AS t FROM numbers(0)');
    assert.deepEqual(nullable.rows, [{ a: null, b: null, t: 'Nullable(Nothing)' }]);
    await assert.rejects(engine.execute('SELECT corr(number) FROM numbers(2)'));
    await assert.rejects(engine.execute('SELECT corrMerge(s) FROM (SELECT corrStableState(number,number) AS s FROM numbers(2))'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('bivariate state bytes agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, () => {
  const expressions = names.flatMap((name) => [
    `hex(${name}State(toFloat32(number/10),toFloat32(number%3)))`,
    `hex(${name}State(toNullable(number),number%3))`,
  ]);
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
    ['local', '-q', `SELECT ${expressions.join(',')} FROM numbers(17) FORMAT TSVRaw`], { timeout: 60_000 });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr.toString());
  const expected = reference.stdout.toString().trim().toLowerCase().split('\t');
  names.forEach((name, index) => {
    const floats = aggregateFunctionDataType(name, ['Float32', 'Float32']);
    const nullable = aggregateFunctionDataType(name, ['Nullable(UInt64)', 'UInt64']);
    const floatRows = Array.from({ length: 17 }, (_, i) => [i / 10, i % 3]);
    const integerRows = Array.from({ length: 17 }, (_, i) => [BigInt(i), BigInt(i % 3)]);
    assert.equal(Buffer.from(aggregateFunctionStateForRows(floats, floatRows)).toString('hex'), expected[index * 2], name);
    assert.equal(Buffer.from(aggregateFunctionStateForRows(nullable, integerRows)).toString('hex'), expected[index * 2 + 1], name);
  });
});

test('bivariate states exchange with ClickHouse over native protocol', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bivariate-native-'));
  let server;
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(covarPop, Float32, Float32), b AggregateFunction(corrStable, UInt64, UInt64)) ENGINE = MergeTree ORDER BY id');
    const reference = spawnSync(binary, ['local', '-q',
      'SELECT covarPopState(toFloat32(number),toFloat32(number)),corrStableState(number,number) FROM numbers(200) FORMAT RowBinary'],
    { timeout: 60_000 });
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
    await engine.execute('INSERT INTO states SELECT 2,covarPopState(toFloat32(number),toFloat32(number)),corrStableState(number,number) FROM numbers(4)');
    const bytes = await run('SELECT a,b FROM states WHERE id=2 FORMAT RowBinary');
    const decoded = spawnSync(binary, ['local', '--structure',
      'a AggregateFunction(covarPop, Float32, Float32), b AggregateFunction(corrStable, UInt64, UInt64)',
      '--input-format', 'RowBinary', '-q', 'SELECT covarPopMerge(a),corrStableMerge(b) FROM table FORMAT TSVRaw'],
    { input: bytes.stdout, timeout: 60_000 });
    assert.ifError(decoded.error);
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    assert.equal(decoded.stdout.toString(), '1.25\t1\n');
    const merged = await run('SELECT corrStableMerge(b) FROM states WHERE id=1');
    assert.equal(Number(merged.stdout.toString()), 1);
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
