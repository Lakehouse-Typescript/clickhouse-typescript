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
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore,
  createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';

test('groupArrayLast preserves its ring and total across merges', () => {
  const type = aggregateFunctionDataType('groupArrayLast', ['UInt8'], [3n]);
  const state = aggregateFunctionStateForRows(type, Array.from({ length: 7 }, (_, i) => [i]));
  assert.equal(Buffer.from(state).toString('hex'), '030604050700000000000000');
  assert.deepEqual(finalizeAggregateFunctionState(type, state), [6, 4, 5]);
  const left = aggregateFunctionStateForRows(type, [[0], [1], [2], [3]]);
  const right = aggregateFunctionStateForRows(type, [[4], [5], [6]]);
  const merged = mergeAggregateFunctionStates(type, left, right);
  assert.deepEqual(finalizeAggregateFunctionState(type, merged), [6, 4, 5]);
  const nullable = aggregateFunctionDataType('groupArrayLast', ['Nullable(String)'], [2n]);
  const strings = aggregateFunctionStateForRows(nullable, [['a'], [null], ['b'], ['c']]);
  assert.deepEqual(finalizeAggregateFunctionState(nullable, strings), ['c', 'b']);
  assert.throws(() => aggregateFunctionDataType('groupArrayLast', ['UInt8']));
  assert.throws(() => aggregateFunctionDataType('groupArrayLast', ['UInt8'], [0n]));
});

test('groupArrayLast supports SQL and conditional state combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'group-array-last-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute('SELECT groupArrayLast(3)(number) AS a, ' +
      'groupArrayLastIf(2)(toNullable(number),number%2=0) AS b FROM numbers(7)');
    assert.deepEqual(result.rows[0], { a: [6n, 4n, 5n], b: [4n, 6n] });
    const merged = await engine.execute('SELECT groupArrayLastMerge(3)(s) AS a FROM ' +
      '(SELECT groupArrayLastState(3)(number) AS s FROM numbers(7) GROUP BY intDiv(number,4))');
    assert.equal(merged.rows[0].a.length, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('groupArrayLast states match ClickHouse', { skip: !binary }, () => {
  const ref = spawnSync(binary, ['local', '--query',
    'SELECT groupArrayLastState(3)(toUInt8(number)),groupArrayLastState(2)(toString(number)) FROM numbers(7) FORMAT RowBinary'],
  { timeout: 60000 });
  assert.equal(ref.status, 0, ref.stderr.toString());
  const numbers = aggregateFunctionStateForRows(aggregateFunctionDataType('groupArrayLast', ['UInt8'], [3n]),
    Array.from({ length: 7 }, (_, i) => [i]));
  const strings = aggregateFunctionStateForRows(aggregateFunctionDataType('groupArrayLast', ['String'], [2n]),
    Array.from({ length: 7 }, (_, i) => [String(i)]));
  assert.deepEqual(Buffer.concat([numbers, strings]), ref.stdout);
});

test('groupArrayLast states exchange over RowBinary and Native', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'group-array-last-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(groupArrayLast(3), UInt8), ' +
      'b AggregateFunction(groupArrayLast(2), String)) ENGINE = MergeTree ORDER BY id');
    const ref = spawnSync(binary, ['local', '--query',
      'SELECT groupArrayLastState(3)(toUInt8(number)),groupArrayLastState(2)(toString(number)) FROM numbers(7) FORMAT RowBinary'],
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
    const result = await run('SELECT finalizeAggregation(a),finalizeAggregation(b) FROM states LIMIT 1');
    assert.equal(result.stdout.toString(), "[6,4,5]\t['6','5']\n");
  } finally {
    if (server !== undefined) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
