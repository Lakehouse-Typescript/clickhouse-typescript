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

test('sumKahan matches ClickHouse compensated states', () => {
  const type = aggregateFunctionDataType('sumKahan', ['Float64']);
  const rows = Array.from({ length: 19 }, (_, i) => [i / 10]);
  const state = aggregateFunctionStateForRows(type, rows);
  assert.equal(Buffer.from(state).toString('hex'), '9a99999999193140000000000000c83c');
  assert.equal(finalizeAggregateFunctionState(type, state), 17.1);
  const a = aggregateFunctionStateForRows(type, rows.slice(0, 8));
  const b = aggregateFunctionStateForRows(type, rows.slice(8));
  const merged = mergeAggregateFunctionStates(type, a, b);
  assert.equal(Buffer.from(merged).toString('hex'), '9b99999999193140000000000000debc');
  assert.equal(finalizeAggregateFunctionState(type, merged), 17.100000000000005);
  const conditional = aggregateFunctionDataType('sumKahanIf', ['Float64', 'UInt8']);
  const filtered = aggregateFunctionStateForRows(conditional, rows.map(([value], i) => [value, Number(i % 2 === 0)]));
  assert.equal(Buffer.from(filtered).toString('hex'), '0000000000002240000000000000b03c');
  const decimal = aggregateFunctionDataType('sumKahan', ['Decimal(9, 2)']);
  const decimalState = aggregateFunctionStateForRows(decimal, Array.from({ length: 19 }, (_, i) => [BigInt(i * 100)]));
  assert.equal(Buffer.from(decimalState).toString('hex'), 'cc420000000000000000000000000000');
  assert.equal(finalizeAggregateFunctionState(decimal, decimalState), 17100n);
  const nullable = aggregateFunctionDataType('sumKahan', ['Nullable(Float64)']);
  assert.equal(finalizeAggregateFunctionState(nullable, aggregateFunctionStateForRows(nullable, [[null]])), null);
  assert.equal(finalizeAggregateFunctionState(nullable, aggregateFunctionStateForRows(nullable, [[null], [2]])), 2);
});

test('sumKahan supports SQL and state combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sum-kahan-sql-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute('SELECT sumKahan(toFloat64(number)/10) AS a, ' +
      'sumKahanIf(toFloat64(number)/10,number%2=0) AS b, sumKahan(toDecimal32(number,2)) AS c, ' +
      'toTypeName(sumKahan(number)) AS t FROM numbers(19)');
    assert.deepEqual(result.rows[0], { a: 17.1, b: 9, c: 17100n, t: 'Float64' });
    const merged = await engine.execute('SELECT sumKahanMerge(s) AS a FROM ' +
      '(SELECT sumKahanState(toFloat64(number)) AS s FROM numbers(10) GROUP BY number%2)');
    assert.equal(merged.rows[0].a, 45);
    const finalized = await engine.execute('SELECT finalizeAggregation(sumKahanIfState(number,number%2=0)) AS a FROM numbers(10)');
    assert.equal(finalized.rows[0].a, 20);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('sumKahan states exchange with ClickHouse', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'sum-kahan-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(sumKahan, Float64), ' +
      'b AggregateFunction(sumKahan, Nullable(Float64))) ENGINE = MergeTree ORDER BY id');
    const ref = spawnSync(binary, ['local', '--max_threads', '2', '--query',
      'SELECT sumKahanState(toFloat64(number)/10),sumKahanState(toNullable(toFloat64(number)/10)) FROM numbers(19) FORMAT RowBinary'],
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
    const result = await run('SELECT sumKahanMerge(a),sumKahanMerge(b) FROM states');
    assert.equal(result.stdout.toString(), '34.2\t34.2\n');
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
