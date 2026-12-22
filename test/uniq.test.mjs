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
import { normalizeValue } from '../dist/storage/types.js';
import { aggregateFunctionStateBinaryLength, convertUniqNativeState } from '../dist/storage/aggregate-state.js';
import { emptyUniqSketch, insertUniqHash, mergeUniqSketch, rawIntHash64, uniqSketchSize,
  encodeUniqSketch, decodeUniqSketch } from '../dist/storage/uniq-sketch.js';

const fixtures = [
  [['UInt8'], [1], '0000012ccbc234'],
  [['Int8'], [-1], '000001215f824b'],
  [['Float32'], [1], '00000154d91d24'],
  [['Float64'], [1], '000001b2b2ce9c'],
  [['String'], ['abc'], '000001c936b55b'],
  [['FixedString(4)'], ['abc'], '00000184e6c3c8'],
  [['UUID'], ['00000000-0000-0000-0000-000000000001'], '000001e21b2b8b'],
  [['IPv4'], ['1.2.3.4'], '000001966cd6f6'],
  [['IPv6'], ['2001:db8::1'], '000001c9c3e398'],
  [['Decimal(5, 2)'], ['1'], '00000160449c1a'],
  [['DateTime64(3)'], ['2020-01-01 00:00:00'], '000001df5cfd30'],
  [['Array(UInt8)'], [[1, 2]], '0000015a50f0fc'],
  [['Array(String)'], [['a', 'bb']], '0000019ea4df3d'],
  [['Array(Nullable(UInt8))'], [[1, null, 2]], '0000017a404a62'],
  [['Array(Array(UInt8))'], [[[1, 2], [3]]], '0000019ff2bf1b'],
  [['Array(UInt16)', 'String'], [[1, 2], 'a'], '00000152a108e8'],
  [['Tuple(Nullable(UInt8), UInt8)'], [[1, 2]], '000001cd47f43f'],
  [['Map(String, UInt8)'], [[['a', 1]]], '0000011baf06d9'],
  [['UInt8', 'String'], [1, 'abc'], '000001655a0459'],
  [['Tuple(UInt8, String)'], [[1, 'abc']], '000001655a0459'],
  [['Nullable(UInt8)', 'UInt8'], [1, 2], '0100000164b4f291'],
  [['UInt128'], [123456789012345678901234567890n], '0000011de9604b'],
  [['UInt256'], [12345678901234567890123456789012345678901234567890n], '000001351ea5a2'],
];

test('uniq hashes match ClickHouse for scalar and nested values', () => {
  for (const [types, values, expected] of fixtures) {
    const type = aggregateFunctionDataType('uniq', types);
    const row = values.map((value, index) => normalizeValue(types[index], value));
    const state = aggregateFunctionStateForRows(type, [row, row]);
    assert.equal(Buffer.from(state).toString('hex'), expected, types.join(', '));
    assert.equal(finalizeAggregateFunctionState(type, state), 1);
    assert.equal(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, state, state)), 1);
  }
});

test('uniq adaptive sampling and legacy states merge', () => {
  const all = emptyUniqSketch(), left = emptyUniqSketch(), right = emptyUniqSketch();
  for (let i = 0; i < 1000000; i++) {
    const hash = rawIntHash64(BigInt(i));
    insertUniqHash(all, hash);
    insertUniqHash(i % 2 ? left : right, hash);
  }
  assert.equal(uniqSketchSize(all), 1001943n);
  assert.equal(uniqSketchSize(mergeUniqSketch(left, right)), uniqSketchSize(all));
  const encoded = encodeUniqSketch(all, 1);
  assert.equal(uniqSketchSize(decodeUniqSketch(encoded, 0, 1).state), uniqSketchSize(all));
  const legacy = decodeUniqSketch(encodeUniqSketch(all, 0), 0, 0).state;
  assert.equal(legacy.incomplete, true);
  assert.equal(mergeUniqSketch(all, legacy).incomplete, true);
  assert.throws(() => decodeUniqSketch(Buffer.from([3]), 0, 1));
  const wide = emptyUniqSketch();
  for (let i = 0; i < 10000; i++) insertUniqHash(wide, (BigInt(i) << 32n) ^ 0x9e3779b97f4a0000n);
  assert.equal(wide.wide.size, 10000);
  const wideRoundTrip = decodeUniqSketch(encodeUniqSketch(wide, 1), 0, 1).state;
  assert.equal(uniqSketchSize(wideRoundTrip), uniqSketchSize(wide));
});

test('uniq SQL combinators and nullable inputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uniq-sql-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute('SELECT uniq(number) AS u, uniqIf(number,number%2=0) AS f, ' +
      'uniq(number%10) AS d, toTypeName(uniqState(number)) AS t FROM numbers(100)');
    assert.deepEqual(result.rows[0], { u: 100n, f: 50n, d: 10n, t: 'AggregateFunction(1, uniq, UInt64)' });
    const merged = await engine.execute('SELECT uniqMerge(s) AS u FROM ' +
      '(SELECT uniqState(number) AS s FROM numbers(100) GROUP BY number%3)');
    assert.equal(merged.rows[0].u, 100n);
    const legacy = await engine.execute("SELECT uniqMerge(s) AS u, toTypeName(uniqMergeState(s)) AS t FROM " +
      "(SELECT CAST(uniqState(number), 'AggregateFunction(uniq, UInt64)') AS s FROM numbers(100) GROUP BY number%3)");
    assert.deepEqual(legacy.rows[0], { u: 100n, t: 'AggregateFunction(1, uniq, UInt64)' });
    const nullable = await engine.execute('SELECT uniq(NULL) AS a, uniq(toNullable(number)) AS b FROM numbers(3)');
    assert.deepEqual(nullable.rows[0], { a: 0n, b: 3n });
  } finally { await rm(root, { recursive: true, force: true }); }
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('uniq states exchange with ClickHouse RowBinary and Native', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'uniq-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, u AggregateFunction(1, uniq, UInt64), ' +
      'n AggregateFunction(1, uniq, Nullable(UInt64))) ENGINE = MergeTree ORDER BY id');
    const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query',
      'SELECT uniqState(number),uniqState(toNullable(number)) FROM numbers(1000) FORMAT RowBinary'],
    { timeout: 60000 });
    assert.equal(reference.status, 0, reference.stderr.toString());
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(binary, ['client', '--host', '127.0.0.1', '--port',
        String(server.address().port), '--query', query], { timeout: 30000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    const types = ['AggregateFunction(1, uniq, UInt64)', 'AggregateFunction(1, uniq, Nullable(UInt64))'];
    let offset = 0;
    const legacy = types.map((type) => {
      const length = aggregateFunctionStateBinaryLength(type, reference.stdout, offset);
      const state = reference.stdout.subarray(offset, offset + length);
      offset += length;
      return convertUniqNativeState(type, state, 'write');
    });
    await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([1]), ...legacy]));
    const result = await run('SELECT uniqMerge(u),uniqMerge(n) FROM states');
    assert.equal(result.stdout.toString(), '1000\t1000\n');
    const native = await run('SELECT u,n FROM states FORMAT Native');
    await run('INSERT INTO states FORMAT Native', native.stdout);
    const merged = await run('SELECT uniqMerge(u),uniqMerge(n) FROM states');
    assert.equal(merged.stdout.toString(), '1000\t1000\n');
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
