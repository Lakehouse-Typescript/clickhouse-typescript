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

test('sumCount states retain sums and non-null counts', () => {
  const floats = aggregateFunctionDataType('sumCount', ['Float64']);
  const rows = Array.from({ length: 19 }, (_, i) => [i / 10]);
  const state = aggregateFunctionStateForRows(floats, rows);
  assert.equal(Buffer.from(state).toString('hex'), '9a9999999919314013');
  assert.deepEqual(finalizeAggregateFunctionState(floats, state), [17.1, 19n]);
  const nullable = aggregateFunctionDataType('sumCount', ['Nullable(UInt64)']);
  const left = aggregateFunctionStateForRows(nullable, [[1n], [null], [2n]]);
  const right = aggregateFunctionStateForRows(nullable, [[null], [4n]]);
  assert.deepEqual(finalizeAggregateFunctionState(nullable, mergeAggregateFunctionStates(nullable, left, right)), [7n, 3n]);
  assert.equal(Buffer.from(aggregateFunctionStateForRows(nullable, [[null]])).toString('hex'), '000000000000000000');
  const decimal = aggregateFunctionDataType('sumCount', ['Decimal(9, 2)']);
  const exact = aggregateFunctionStateForRows(decimal, Array.from({ length: 19 }, (_, i) => [BigInt(i * 100)]));
  assert.equal(Buffer.from(exact).toString('hex'), 'cc42000000000000000000000000000013');
  assert.deepEqual(finalizeAggregateFunctionState(decimal, exact), [17100n, 19n]);
});

test('sumCount supports SQL and conditional state combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sum-count-sql-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute('SELECT sumCount(number) AS a, ' +
      'sumCountIf(toNullable(number),number%2=0) AS b,toTypeName(sumCount(toBool(number))) AS t FROM numbers(10)');
    assert.deepEqual(result.rows[0], { a: [45n, 10n], b: [20n, 5n], t: 'Tuple(UInt64, UInt64)' });
    const merged = await engine.execute('SELECT sumCountMerge(s) AS a FROM ' +
      '(SELECT sumCountState(number) AS s FROM numbers(10) GROUP BY number%2)');
    assert.deepEqual(merged.rows[0].a, [45n, 10n]);
    const finalized = await engine.execute('SELECT finalizeAggregation(sumCountIfState(toNullable(number),number%2=0)) AS a FROM numbers(10)');
    assert.deepEqual(finalized.rows[0].a, [20n, 5n]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('sumCount states exchange with ClickHouse', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'sum-count-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(sumCount, UInt64), ' +
      'b AggregateFunction(sumCount, Nullable(Decimal(9, 2)))) ENGINE = MergeTree ORDER BY id');
    const ref = spawnSync(binary, ['local', '--max_threads', '2', '--query',
      'SELECT sumCountState(number),sumCountState(toNullable(toDecimal32(number,2))) FROM numbers(10) FORMAT RowBinary'],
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
    const result = await run('SELECT sumCountMerge(a),sumCountMerge(b) FROM states');
    assert.equal(result.stdout.toString(), '(90,20)\t(90,20)\n');
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
