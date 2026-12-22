import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer } from '../dist/index.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;
const source = '(SELECT number, [toUInt8(number),toUInt8(number+1)] AS a, ' +
  '[toUInt8(number%2),toUInt8(1)] AS c, [toInt32(number),toInt32(-1)] AS b FROM numbers(3))';

function native(sql) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--output_format_json_quote_64bit_integers', '0', '--query', sql], { input: '', timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('Array aggregate combinators apply to elements and preserve conditional order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-array-aggregate-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const query = 'SELECT sumArray(a) AS sum_value, avgArray(a) AS average, countArray(a) AS count_value, ' +
    'minArray(a) AS minimum, maxArray(a) AS maximum, uniqArray(a) AS unique_count, ' +
    'sumArrayIf(a,number%2=0) AS outer_if, sumIfArray(a,c) AS inner_if, ' +
    'sumArrayArray([a,a]) AS nested, argMaxArray(a,c) AS arg_max, ' +
    'quantileExactArray(0.5)(b) AS median, groupArrayArrayArray([a,a]) AS flattened FROM ' + source;
  try {
    const result = await engine.execute(query);
    assert.deepEqual(result.rows[0], {
      sum_value: 9n, average: 1.5, count_value: 6n, minimum: 0, maximum: 3, unique_count: 4n,
      outer_if: 6n, inner_if: 7n, nested: 18n, arg_max: 1, median: 0,
      flattened: [0, 1, 0, 1, 1, 2, 1, 2, 2, 3, 2, 3],
    });
    await assert.rejects(engine.execute('SELECT sumArray(number) FROM numbers(2)'), /Array/);
    await assert.rejects(engine.execute('SELECT uniqArray([1,2],[1])'), /sizes/);
    assert.deepEqual((await engine.execute('SELECT toTypeName(sumArrayIfState([1],NULL)) AS sum_type, ' +
      'toTypeName(countArrayIfState([1],NULL)) AS count_type')).rows,
    [{ sum_type: 'Nullable(Nothing)', count_type: 'UInt64' }]);
    if (reference) {
      const expected = JSON.parse(native(query + ' FORMAT JSON').toString());
      const rows = JSON.parse(JSON.stringify(result.rows, (_key, value) => typeof value === 'bigint' ? Number(value) : value));
      assert.deepEqual(rows, expected.data);
      assert.deepEqual(result.columnTypes, expected.meta.map(({ type }) => type));
    }
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('Array aggregate states merge and persist across restarts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-array-state-'));
  const open = async () => {
    const store = new MergeTreeStore(root);
    await store.open();
    return new ClickHouseEngine(store);
  };
  let engine = await open();
  try {
    await engine.execute('CREATE TABLE states (id UInt8, s AggregateFunction(sumArray, Array(UInt8)), ' +
      'u AggregateFunction(uniqArray, Array(UInt8)), c AggregateFunction(sumArrayIf, Array(UInt8), UInt8)) ' +
      'ENGINE=AggregatingMergeTree ORDER BY id');
    for (const filter of ['number<2', 'number=2']) {
      await engine.execute('INSERT INTO states SELECT toUInt8(1),sumArrayState(a),uniqArrayState(a),' +
        'sumArrayIfState(a,number%2=0) FROM ' + source + ' WHERE ' + filter);
    }
    await engine.execute('OPTIMIZE TABLE states FINAL');
    await engine.closeReplication();
    engine = await open();
    const merged = await engine.execute('SELECT sumArrayMerge(s) AS sum_value,uniqArrayMerge(u) AS unique_count,' +
      'sumArrayIfMerge(c) AS conditional_sum,toTypeName(sumArrayMergeState(s)) AS type FROM states');
    assert.deepEqual(merged.rows, [{ sum_value: 9n, unique_count: 4n, conditional_sum: 6n, type: 'AggregateFunction(sumArray, Array(UInt8))' }]);
    const inner = await engine.execute('SELECT sumIfArrayMerge(s) AS n FROM ' +
      '(SELECT sumIfArrayState(a,c) AS s FROM ' + source + ' GROUP BY number%2)');
    assert.deepEqual(inner.rows, [{ n: 7n }]);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('Array aggregate state bytes agree with ClickHouse', { skip: !reference }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-array-state-bytes-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    for (const expression of ['sumArrayState(a)', 'avgArrayState(a)', 'countArrayState(a)', 'uniqArrayState(a)',
      'uniqExactArrayState(a)', 'sumArrayIfState(a,number%2=0)', 'sumIfArrayState(a,c)',
      'sumArrayArrayState([a,a])', 'argMaxArrayState(a,c)',
      'sumArrayState(CAST([1,NULL,3] AS Array(Nullable(Int32))))']) {
      const query = 'SELECT ' + expression + ' AS state FROM ' + source;
      const result = await engine.execute(query);
      assert.deepEqual(Buffer.from(result.rows[0].state), native(query + ' FORMAT RowBinary'), expression);
    }
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('Array aggregate states exchange with the ClickHouse native client', { skip: !reference }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-array-native-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const server = createNativeTcpServer(engine);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await engine.execute('CREATE TABLE states (s AggregateFunction(sumArray, Array(UInt8)), ' +
      'u AggregateFunction(uniqArray, Array(UInt8)), c AggregateFunction(sumArrayIf, Array(UInt8), UInt8)) ' +
      'ENGINE=MergeTree ORDER BY tuple()');
    const block = native('SELECT sumArrayState(a) AS s,uniqArrayState(a) AS u,' +
      'sumArrayIfState(a,number%2=0) AS c FROM ' + source + ' FORMAT Native');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(reference, ['client', '--host', '127.0.0.1', '--port',
        String(server.address().port), '--query', query], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    await run('INSERT INTO states FORMAT Native', block);
    const exported = await run('SELECT s,u,c FROM states FORMAT Native');
    const decoded = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '--input-format', 'Native', '--query',
      'SELECT sumArrayMerge(s),uniqArrayMerge(u),sumArrayIfMerge(c) FROM table'],
    { input: exported.stdout, timeout: 30_000 });
    assert.ifError(decoded.error);
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    assert.equal(decoded.stdout.toString(), '9\t4\t6\n');
    await run('INSERT INTO states FORMAT Native', exported.stdout);
    const merged = await run('SELECT sumArrayMerge(s),uniqArrayMerge(u),sumArrayIfMerge(c) FROM states');
    assert.equal(merged.stdout.toString(), '18\t4\t12\n');
  } finally {
    await closeNativeTcpServer(server);
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});
