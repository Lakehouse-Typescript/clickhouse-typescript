import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const rows = (n, fn) => Array.from({ length: n }, (_, i) => [fn(i)]);
test('uniqHLL12 states match ClickHouse and merge', () => {
  const type = aggregateFunctionDataType('uniqHLL12', ['UInt64']);
  const small = aggregateFunctionStateForRows(type, rows(16, BigInt));
  assert.equal(small.length, 130);
  const promoted = aggregateFunctionStateForRows(type, rows(17, BigInt));
  assert.equal(digest(promoted), '639a48fd07064c0d1c87c1ed8d55759cc292dbd5e7090bbd6d126bb2fa8d83eb');
  const all = aggregateFunctionStateForRows(type, rows(1000, BigInt));
  assert.equal(digest(all), 'c5a61819d5646a5caf78af1f030a5b873cfa06d37fb7871166bdf1ea0cdc1eec');
  const left = aggregateFunctionStateForRows(type, rows(500, BigInt));
  const right = aggregateFunctionStateForRows(type, Array.from({ length: 500 }, (_, i) => [BigInt(i + 500)]));
  assert.deepEqual(Buffer.from(mergeAggregateFunctionStates(type, left, right)), Buffer.from(all));
  assert.equal(finalizeAggregateFunctionState(type, all), 973);
  const strings = aggregateFunctionDataType('uniqHLL12', ['String']);
  assert.equal(digest(aggregateFunctionStateForRows(strings, rows(1000, String))),
    '2cb44b7c012cedb79702e47e05bd051a9bbac81c7b6b1891d016f8dff6b3f9b4');
  const enumType = "Enum8('a'=-1,'b'=2)";
  const enumState = aggregateFunctionStateForRows(aggregateFunctionDataType('uniqHLL12', [enumType]),
    [[normalizeValue(enumType, 'a')]]);
  assert.equal(Buffer.from(enumState).toString('hex'), '0001ff');
});

test('uniqHLL12 SQL and injective conversions follow ClickHouse', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uniq-hll-sql-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const merged = await engine.execute('SELECT uniqHLL12Merge(x) AS m FROM ' +
      '(SELECT uniqHLL12State(number) AS x FROM numbers(1000))');
    assert.equal(merged.rows[0].m, 973n);
    const optimized = await engine.execute('SELECT uniqHLL12(toString(number)) AS a, ' +
      'uniqHLL12If(toString(number),number%2=0) AS b, ' +
      'finalizeAggregation(uniqHLL12State(toString(number))) AS c FROM numbers(1000)');
    assert.deepEqual(optimized.rows[0], { a: 973n, b: 506n, c: 1000n });
    const disabled = await engine.execute('SELECT uniqHLL12(toString(number)) AS a FROM numbers(1000) ' +
      'SETTINGS optimize_injective_functions_inside_uniq=0');
    assert.equal(disabled.rows[0].a, 1000n);
    const finalized = await engine.execute('SELECT finalizeAggregation(sumState(number)) AS s, ' +
      'finalizeAggregation(uniqHLL12IfState(number,number%2=0)) AS u FROM numbers(10)');
    assert.deepEqual(finalized.rows[0], { s: 45n, u: 5n });
  } finally { await rm(root, { recursive: true, force: true }); }
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('uniqHLL12 states exchange with ClickHouse', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'uniq-hll-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, s AggregateFunction(uniqHLL12, UInt64), ' +
      'n AggregateFunction(uniqHLL12, Nullable(UInt64))) ENGINE = MergeTree ORDER BY id');
    const ref = spawnSync(binary, ['local', '--max_threads', '2', '--query',
      'SELECT uniqHLL12State(number),uniqHLL12State(toNullable(number)) FROM numbers(1000) FORMAT RowBinary'],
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
    const result = await run('SELECT uniqHLL12Merge(s),uniqHLL12Merge(n) FROM states');
    assert.equal(result.stdout.toString(), '973\t973\n');
    const native = await run('SELECT s,n FROM states FORMAT Native');
    await run('INSERT INTO states FORMAT Native', native.stdout);
    const merged = await run('SELECT uniqHLL12Merge(s),uniqHLL12Merge(n) FROM states');
    assert.equal(merged.stdout.toString(), '973\t973\n');
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
