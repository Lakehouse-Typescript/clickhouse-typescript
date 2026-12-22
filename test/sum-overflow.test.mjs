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

test('sumWithOverflow preserves input widths and wraps on merge', () => {
  const unsigned = aggregateFunctionDataType('sumWithOverflow', ['UInt8']);
  const left = aggregateFunctionStateForRows(unsigned, [[255], [1]]);
  const right = aggregateFunctionStateForRows(unsigned, [[50]]);
  assert.equal(Buffer.from(left).toString('hex'), '00');
  assert.equal(finalizeAggregateFunctionState(unsigned, mergeAggregateFunctionStates(unsigned, left, right)), 50);
  const signed = aggregateFunctionDataType('sumWithOverflow', ['Int8']);
  assert.equal(finalizeAggregateFunctionState(signed, aggregateFunctionStateForRows(signed, [[127], [127], [127]])), 125);
  const decimal = aggregateFunctionDataType('sumWithOverflow', ['Decimal(9, 0)']);
  const state = aggregateFunctionStateForRows(decimal, [[900000000n], [900000000n], [900000000n]]);
  assert.equal(Buffer.from(state).toString('hex'), '00bbeea0');
  assert.equal(finalizeAggregateFunctionState(decimal, state), -1594967296n);
  const floats = aggregateFunctionDataType('sumWithOverflow', ['Float32']);
  const values = Array.from({ length: 300 }, (_, i) => [Math.fround(i / 10)]);
  assert.equal(Buffer.from(aggregateFunctionStateForRows(floats, values)).toString('hex'), '00288c45');
  const nullable = aggregateFunctionDataType('sumWithOverflow', ['Nullable(UInt8)']);
  assert.equal(finalizeAggregateFunctionState(nullable, aggregateFunctionStateForRows(nullable, [[null]])), null);
});

test('sumWithOverflow supports SQL, types and combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sum-overflow-sql-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute('SELECT sumWithOverflow(toUInt8(number)) AS a, ' +
      'sumWithOverflowIf(toUInt8(number),number%2=0) AS b, ' +
      'toTypeName(sumWithOverflow(toBool(number))) AS t FROM numbers(300)');
    assert.deepEqual(result.rows[0], { a: 50, b: 78, t: 'UInt8' });
    const merged = await engine.execute('SELECT sumWithOverflowMerge(s) AS a FROM ' +
      '(SELECT sumWithOverflowState(toUInt8(number)) AS s FROM numbers(300) GROUP BY number%2)');
    assert.equal(merged.rows[0].a, 50);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('sumWithOverflow simple states wrap during storage merges', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sum-overflow-simple-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const type = await engine.execute('SELECT toTypeName(sumWithOverflowSimpleState(toUInt8(number))) AS t FROM numbers(2)');
    assert.equal(type.rows[0].t, 'SimpleAggregateFunction(sumWithOverflow, UInt8)');
    await engine.execute('CREATE TABLE sums (id UInt8, v SimpleAggregateFunction(sumWithOverflow, UInt8), ' +
      'd SimpleAggregateFunction(sumWithOverflow, Decimal(9, 2))) ENGINE = AggregatingMergeTree ORDER BY id');
    await engine.execute("INSERT INTO sums VALUES (1,250,'1.50'),(1,10,'2.50')");
    await engine.execute('OPTIMIZE TABLE sums FINAL');
    const result = await engine.execute('SELECT v,d FROM sums');
    assert.deepEqual(result.rows[0], { v: 4, d: 400n });
    const aggregated = await engine.execute('SELECT sumWithOverflow(v) AS v,sumWithOverflow(d) AS d FROM sums');
    assert.deepEqual(aggregated.rows[0], { v: 4, d: 400n });
  } finally { await rm(root, { recursive: true, force: true }); }
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('sumWithOverflow states exchange with ClickHouse', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'sum-overflow-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(sumWithOverflow, UInt8), ' +
      'b AggregateFunction(sumWithOverflow, Nullable(Decimal(9, 2)))) ENGINE = MergeTree ORDER BY id');
    const ref = spawnSync(binary, ['local', '--max_threads', '2', '--query',
      'SELECT sumWithOverflowState(toUInt8(number)),sumWithOverflowState(toNullable(toDecimal32(number,2))) FROM numbers(300) FORMAT RowBinary'],
    { timeout: 60000 });
    assert.equal(ref.status, 0, ref.stderr.toString());
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(binary, ['client', '--host', '127.0.0.1', '--port',
        String(server.address().port), '--query', query], { timeout: 30000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([1]), ref.stdout]));
    const native = await run('SELECT id,a,b FROM states FORMAT Native');
    await run('INSERT INTO states FORMAT Native', native.stdout);
    const result = await run('SELECT sumWithOverflowMerge(a),sumWithOverflowMerge(b) FROM states');
    assert.equal(result.stdout.toString(), '100\t89700\n');
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
