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

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const rows = (start, end, convert = BigInt) => Array.from({ length: end - start }, (_, i) => [convert(i + start)]);

test('combined distinct states match ClickHouse across sketch stages', () => {
  const cases = [
    ['uniqCombined', 'UInt64', 12, 17, '90788d6c34d840f7dfaedc660e5eb88c86fcfada71b304d77b932e882cac0b1a', 17],
    ['uniqCombined', 'UInt64', 12, 10000, 'ce408d64a27e66996d54787d42185ea5e6ed74cf578bcb235fb9ee47f3ed9658', 9949],
    ['uniqCombined64', 'UInt64', 12, 10000, 'd0c870054bd3f680461713c1fd2117d115a4d0cf07c3430b9cb40a2354b3ac4f', 9949],
    ['uniqCombined', 'String', 12, 10000, 'bcfee9f13c15c7ffad1bb5489a5fc46119a43aaed7b44322e9431fb95a7006e3', 9937],
    ['uniqCombined', 'UInt64', 17, 100000, 'bd97b34def7defae4359ad5245fe43b671d19460e95f627946c449c292b8cfba', 100314],
    ['uniqCombined64', 'UInt64', 20, 100000, '5f64f35cb9ad7bb868aeb2a17a407213754512917856f7fc6478e81c4e62ca5a', 100088],
  ];
  for (const [name, input, precision, count, expected, size] of cases) {
    const type = aggregateFunctionDataType(name, [input], [BigInt(precision)]);
    const convert = input === 'String' ? String : BigInt;
    const state = aggregateFunctionStateForRows(type, rows(0, count, convert));
    assert.equal(digest(state), expected, `${name} ${input} ${precision} ${count}`);
    assert.equal(finalizeAggregateFunctionState(type, state), size);
    const left = aggregateFunctionStateForRows(type, rows(0, Math.floor(count / 2), convert));
    const right = aggregateFunctionStateForRows(type, rows(Math.floor(count / 2), count, convert));
    const merged = mergeAggregateFunctionStates(type, left, right);
    assert.equal(finalizeAggregateFunctionState(type, merged), size);
  }
});

test('combined distinct supports SQL parameters and combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uniq-combined-sql-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute('SELECT uniqCombined(12)(number) AS a, uniqCombined64(17)(number) AS b, ' +
      'uniqCombinedIf(12)(number,number%2=0) AS c FROM numbers(1000)');
    assert.deepEqual(result.rows[0], { a: 984n, b: 1000n, c: 488n });
    const merged = await engine.execute('SELECT uniqCombinedMerge(12)(x) AS a ' +
      'FROM (SELECT uniqCombinedState(12)(number) AS x FROM numbers(1000))');
    assert.equal(merged.rows[0].a, 984n);
    const finalized = await engine.execute('SELECT finalizeAggregation(uniqCombinedIfState(12)(number,number%2=0)) AS a FROM numbers(1000)');
    assert.equal(finalized.rows[0].a, 488n);
    const optimized = await engine.execute('SELECT uniqCombined(12)(toString(number)) AS a FROM numbers(1000)');
    assert.equal(optimized.rows[0].a, 984n);
    const disabled = await engine.execute('SELECT uniqCombined(12)(toString(number)) AS a FROM numbers(1000) ' +
      'SETTINGS optimize_injective_functions_inside_uniq=0');
    assert.equal(disabled.rows[0].a, 989n);
    await assert.rejects(engine.execute('SELECT uniqCombined(11)(number) FROM numbers(1)'));
    await assert.rejects(engine.execute('SELECT uniqCombinedMerge(17)(x) FROM ' +
      '(SELECT uniqCombinedState(number) AS x FROM numbers(1))'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('combined distinct states exchange with ClickHouse', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'uniq-combined-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(uniqCombined(12), UInt64), ' +
      'b AggregateFunction(uniqCombined64(12), String)) ENGINE = MergeTree ORDER BY id');
    const ref = spawnSync(binary, ['local', '--max_threads', '2', '--query',
      'SELECT uniqCombinedState(12)(number),uniqCombined64State(12)(toString(number)) FROM numbers(10000) FORMAT RowBinary'],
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
    const result = await run('SELECT uniqCombinedMerge(12)(a),uniqCombined64Merge(12)(b) FROM states');
    assert.equal(result.stdout.toString(), '9949\t9937\n');
    const native = await run('SELECT id,a,b FROM states FORMAT Native');
    await run('INSERT INTO states FORMAT Native', native.stdout);
    const merged = await run('SELECT uniqCombinedMerge(12)(a),uniqCombined64Merge(12)(b) FROM states');
    assert.equal(merged.stdout.toString(), '9949\t9937\n');
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
