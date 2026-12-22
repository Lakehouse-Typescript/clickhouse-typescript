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
import { normalizeValue } from '../dist/storage/types.js';

test('uniqUpTo matches ClickHouse key encodings', () => {
  const cases = [
    ['UInt8', 1, '0101'], ['Int8', -1, '01ff'], ['UInt16', 1, '010100'],
    ['UInt128', 1n, '015a5af0a898a143c0'], ['Int128', -1n, '01ffffffffffffffffffffffffffffffff'],
    ['UInt256', 1n, '01c7533c7333ab892f'], ['Int256', -1n, '01311c256157f5d9b5'],
    ['Float32', 1, '010000803f'], ['Float64', 1, '01000000000000f03f'],
    ['String', 'abc', '0131ce4e3a482f913a'], ['FixedString(4)', 'abc', '019d532b9674010092'],
    ['UUID', '00000000-0000-0000-0000-000000000001', '0100000000000000000100000000000000'],
    ['IPv4', '0.0.0.1', '01e65150a8d0266d06'], ['IPv6', '::1', '015abc44d5f4770334'],
    ['Decimal(5, 2)', '1', '0160449c1af24c24d8'],
    ['DateTime64(3)', '2020-01-01 00:00:00', '01df5cfd3064c68c39'],
    ['Array(UInt8)', [1, 2], '015a50f0fcc9744cb7'],
    ['Tuple(UInt8, String)', [1, 'abc'], '01655a04597dfd02b1'],
    ['Map(String, UInt8)', [['a', 1]], '011baf06d94e5ab90b'],
  ];
  for (const [input, value, expected] of cases) {
    const type = aggregateFunctionDataType('uniqUpTo', [input], [3n]);
    const row = [normalizeValue(input, value)];
    const state = aggregateFunctionStateForRows(type, [row, row]);
    assert.equal(Buffer.from(state).toString('hex'), expected, input);
    assert.equal(finalizeAggregateFunctionState(type, state), 1);
  }
});

test('uniqUpTo merges bounded states and handles overflow', () => {
  const type = aggregateFunctionDataType('uniqUpTo', ['UInt64'], [3n]);
  const left = aggregateFunctionStateForRows(type, [[1n], [2n]]);
  const right = aggregateFunctionStateForRows(type, [[2n], [3n]]);
  const three = mergeAggregateFunctionStates(type, left, right);
  assert.equal(finalizeAggregateFunctionState(type, three), 3);
  const four = mergeAggregateFunctionStates(type, three, aggregateFunctionStateForRows(type, [[4n]]));
  assert.equal(Buffer.from(four).toString('hex'), '04');
  assert.equal(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, four, left)), 4);
  assert.throws(() => finalizeAggregateFunctionState(type, Buffer.from([5])));
  const zero = aggregateFunctionDataType('uniqUpTo', ['UInt64'], [0n]);
  assert.equal(Buffer.from(aggregateFunctionStateForRows(zero, [[1n]])).toString('hex'), '01');
  const floats = aggregateFunctionDataType('uniqUpTo', ['Float64'], [3n]);
  assert.equal(finalizeAggregateFunctionState(floats, aggregateFunctionStateForRows(floats, [[0], [-0], [NaN], [NaN]])), 3);
});

test('uniqUpTo supports SQL parameters and combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uniq-upto-sql-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute('SELECT uniqUpTo(number) AS a,uniqUpTo(0)(number) AS b, ' +
      'uniqUpTo(3.5)(number) AS c,uniqUpToIf(3)(number,number%2=0) AS d FROM numbers(9)');
    assert.deepEqual(result.rows[0], { a: 6n, b: 1n, c: 4n, d: 4n });
    const merged = await engine.execute('SELECT uniqUpToMerge(3)(x) AS a FROM ' +
      '(SELECT uniqUpToState(3)(number%3) AS x FROM numbers(9) GROUP BY number%2)');
    assert.equal(merged.rows[0].a, 3n);
    const finalized = await engine.execute('SELECT finalizeAggregation(uniqUpToIfState(3)(number,number%2=0)) AS a FROM numbers(9)');
    assert.equal(finalized.rows[0].a, 4n);
    await assert.rejects(engine.execute('SELECT uniqUpTo(101)(number) FROM numbers(1)'));
    await assert.rejects(engine.execute('SELECT uniqUpToMerge(2)(x) FROM (SELECT uniqUpToState(3)(number) AS x FROM numbers(1))'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('uniqUpTo states exchange with ClickHouse', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'uniq-upto-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(uniqUpTo(3), UInt64), ' +
      'b AggregateFunction(uniqUpTo(3), Nullable(String))) ENGINE = MergeTree ORDER BY id');
    const ref = spawnSync(binary, ['local', '--max_threads', '2', '--query',
      'SELECT uniqUpToState(3)(toUInt64(number%3)),uniqUpToState(3)(toNullable(toString(number%4))) FROM numbers(9) FORMAT RowBinary'],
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
    const result = await run('SELECT uniqUpToMerge(3)(a),uniqUpToMerge(3)(b) FROM states');
    assert.equal(result.stdout.toString(), '3\t4\n');
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
