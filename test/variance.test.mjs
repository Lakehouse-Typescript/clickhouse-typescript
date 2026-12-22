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

const names = ['varPop', 'varSamp', 'stddevPop', 'stddevSamp',
  'varPopStable', 'varSampStable', 'stddevPopStable', 'stddevSampStable'];

test('variance states merge, retain precision and handle empty inputs', () => {
  for (const name of names) {
    const type = aggregateFunctionDataType(name, ['UInt64']);
    const left = aggregateFunctionStateForRows(type, [[0n], [1n]]);
    const right = aggregateFunctionStateForRows(type, [[2n], [3n]]);
    const result = finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, left, right));
    const expected = name.includes('Samp') ? 5 / 3 : 1.25;
    assert.ok(Math.abs(result - (name.startsWith('stddev') ? Math.sqrt(expected) : expected)) < 1e-14, name);
    const empty = finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, []));
    assert.ok(name.endsWith('Stable') ? empty === Infinity : Number.isNaN(empty), name);
    const singleton = finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [[1n]]));
    assert.ok(name.includes('Samp') ? name.endsWith('Stable') ? singleton === Infinity : Number.isNaN(singleton) : singleton === 0);
    const nullable = aggregateFunctionDataType(name, ['Nullable(UInt64)']);
    assert.equal(finalizeAggregateFunctionState(nullable, aggregateFunctionStateForRows(nullable, [[null]])), null);
  }
  const regular = aggregateFunctionDataType('varPop', ['Float32']);
  assert.equal(aggregateFunctionStateForRows(regular, [[1], [2]]).length, 12);
  assert.equal(finalizeAggregateFunctionState(regular, aggregateFunctionStateForRows(regular, [[1], [2]])), 0.25);
  const stable = aggregateFunctionDataType('varPopStable', ['Float32']);
  assert.equal(aggregateFunctionStateForRows(stable, [[1], [2]]).length, 17);
  const big = [[1e9], [1e9 + 1], [1e9 + 2]];
  const type = aggregateFunctionDataType('varPopStable', ['Float64']);
  assert.equal(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, big)), 2 / 3);
  const decimal = aggregateFunctionDataType('varPopStable', ['Decimal(9, 2)']);
  assert.equal(finalizeAggregateFunctionState(decimal, aggregateFunctionStateForRows(decimal, [[100n], [200n]])), 0.25);
});

test('variance supports SQL, conditionals, windows and state combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-variance-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute(
      'SELECT varPop(number) AS a, varSamp(number) AS b, varPopStable(number) AS c, ' +
      'varPopIf(number,number>1) AS d, toTypeName(stddevPop(toFloat32(number))) AS t, ' +
      'toTypeName(stddevPopStable(toFloat32(number))) AS u FROM numbers(4)');
    assert.deepEqual(result.rows, [{ a: 1.25, b: 5 / 3, c: 1.25, d: 0.25, t: 'Float32', u: 'Float64' }]);
    const merged = await engine.execute(
      'SELECT varPopStableMerge(s) AS a, toTypeName(varPopStableMergeState(s)) AS t FROM ' +
      '(SELECT varPopStableState(number) AS s FROM numbers(4) GROUP BY number%2)');
    assert.deepEqual(merged.rows, [{ a: 1.25, t: 'AggregateFunction(varPopStable, UInt64)' }]);
    const window = await engine.execute(
      'SELECT varPopStable(number) OVER (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS a FROM numbers(3)');
    assert.deepEqual(window.rows, [{ a: 0 }, { a: 0.25 }, { a: 2 / 3 }]);
    const nullable = await engine.execute(
      'SELECT varPop(toNullable(number)) AS a, toTypeName(varPop(toNullable(number))) AS t FROM numbers(0)');
    assert.deepEqual(nullable.rows, [{ a: null, t: 'Nullable(Float64)' }]);
    const nulls = await engine.execute('SELECT varPop(NULL) AS a, toTypeName(varPopStableState(NULL)) AS t FROM numbers(2)');
    assert.deepEqual(nulls.rows, [{ a: null, t: 'Nullable(Nothing)' }]);
    const aliases = await engine.execute(
      'SELECT VAR_POP(number) AS a, VAR_SAMP(number) AS b, STD(number) AS c, STDDEV(number) AS d, ' +
      'toTypeName(STDDEV_POPIfState(number,number>1)) AS t FROM numbers(4)');
    assert.deepEqual(aliases.rows, [{ a: 1.25, b: 5 / 3, c: Math.sqrt(1.25), d: Math.sqrt(5 / 3),
      t: 'AggregateFunction(stddevPopIf, UInt64, UInt8)' }]);
    await assert.rejects(engine.execute('SELECT varPop(toString(number)) FROM numbers(2)'));
    await assert.rejects(engine.execute('SELECT varPopMerge(s) FROM (SELECT varPopStableState(number) AS s FROM numbers(2))'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('variance states exchange with ClickHouse over native protocol', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-variance-native-'));
  let server;
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(varPop, Float32), b AggregateFunction(varPopStable, UInt64)) ENGINE = MergeTree ORDER BY id');
    const reference = spawnSync(binary, ['local', '-q',
      'SELECT varPopState(toFloat32(number)), varPopStableState(number) FROM numbers(200) FORMAT RowBinary',
    ], { timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(binary, ['client', '--host', '127.0.0.1',
        '--port', String(server.address().port), '--query', query], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([1]), reference.stdout]));
    await engine.execute('INSERT INTO states SELECT 2, varPopState(toFloat32(number)), varPopStableState(number) FROM numbers(4)');
    const bytes = await run('SELECT a,b FROM states WHERE id=2 FORMAT RowBinary');
    const decoded = spawnSync(binary, ['local', '--structure',
      'a AggregateFunction(varPop, Float32), b AggregateFunction(varPopStable, UInt64)',
      '--input-format', 'RowBinary', '-q', 'SELECT varPopMerge(a),varPopStableMerge(b) FROM table FORMAT TSVRaw'],
    { input: bytes.stdout, timeout: 60_000 });
    assert.ifError(decoded.error);
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    assert.equal(decoded.stdout.toString(), '1.25\t1.25\n');
    const merged = await run('SELECT varPopStableMerge(b) FROM states WHERE id=1');
    assert.equal(Number(merged.stdout.toString()), (200 ** 2 - 1) / 12);
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

test('variance serialization matches ClickHouse for scalar and nullable inputs', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, () => {
  const query = 'SELECT hex(varPopState(toFloat32(number/10))), ' +
    'hex(varPopStableState(toFloat32(number/10))), ' +
    'hex(varPopState(toDecimal32(number,2))), hex(varPopStableState(toDecimal32(number,2))), ' +
    'hex(varPopState(toNullable(number))), hex(varPopStableState(toNullable(number))) FROM numbers(17) FORMAT TSVRaw';
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, ['local', '-q', query], { timeout: 60_000 });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr.toString());
  const expected = reference.stdout.toString().trim().toLowerCase().split('\t');
  const cases = [
    ['varPop', 'Float32', Array.from({ length: 17 }, (_, i) => [i / 10])],
    ['varPopStable', 'Float32', Array.from({ length: 17 }, (_, i) => [i / 10])],
    ['varPop', 'Decimal(9, 2)', Array.from({ length: 17 }, (_, i) => [BigInt(i * 100)])],
    ['varPopStable', 'Decimal(9, 2)', Array.from({ length: 17 }, (_, i) => [BigInt(i * 100)])],
    ['varPop', 'Nullable(UInt64)', Array.from({ length: 17 }, (_, i) => [BigInt(i)])],
    ['varPopStable', 'Nullable(UInt64)', Array.from({ length: 17 }, (_, i) => [BigInt(i)])],
  ];
  cases.forEach(([name, input, rows], index) => {
    const type = aggregateFunctionDataType(name, [input]);
    assert.equal(Buffer.from(aggregateFunctionStateForRows(type, rows)).toString('hex'), expected[index], name + ' ' + input);
  });
});
