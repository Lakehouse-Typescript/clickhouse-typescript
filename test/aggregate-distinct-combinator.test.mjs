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
  mergeAggregateFunctionStates, validateAggregateFunctionState, ClickHouseEngine, MergeTreeStore,
  createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary } from '../dist/protocol/row-binary.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

function native(sql) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--query', sql], { input: '', timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-distinct-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine, root);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

test('Distinct aggregates keep unique arguments in SQL', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT sumDistinct(number%3) AS s,avgDistinct(number%3) AS a," +
      "countDistinct(toString(number%3)) AS c,groupArrayDistinct(toUInt64(number%3)) AS g," +
      "argMaxDistinct(toUInt64(number%3),number%2) AS m FROM numbers(6)");
    assert.deepEqual(result.rows, [{ s: 3n, a: 1, c: 3n, g: [0n, 1n, 2n], m: 1n }]);
    assert.deepEqual(result.columnTypes, ['UInt64', 'Float64', 'UInt64', 'Array(UInt64)', 'UInt64']);
    assert.deepEqual((await engine.execute("SELECT sumDistinct(NULL) AS s,countDistinct(NULL) AS c," +
      "sumDistinctIf(number,NULL) AS a,sumIfDistinct(number,NULL) AS b FROM numbers(3)")).rows,
    [{ s: null, c: 0n, a: 0n, b: 0n }]);
    assert.deepEqual((await engine.execute("SELECT sumDistinctMap(number,toString(number%2)) AS s," +
      "sumDistinctForEach([number%2,number%3]) AS a FROM numbers(4)")).rows,
    [{ s: [['0', 2n], ['1', 4n]], a: [1n, 3n] }]);
  });
});

test('countIf(DISTINCT ...) filters before counting distinct values', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt32, k UInt8, s Nullable(String), flag Nullable(UInt8)) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
    await engine.execute("INSERT INTO t VALUES (1,1,'x',1),(2,1,'y',0),(3,2,NULL,1)");
    await engine.execute("INSERT INTO t VALUES (4,1,'x',2),(5,1,'z',NULL),(6,2,'x',0)");
    assert.deepEqual((await engine.execute('SELECT count(DISTINCT s), countIf(DISTINCT s, flag) FROM t')).rows,
      [{ 'countDistinct(s)': 3n, 'countIfDistinct(s, flag)': 1n }]);
    const query = 'SELECT k, count(DISTINCT s) AS n, countIf(DISTINCT s, flag) AS selected, ' +
      'countIfDistinct(s, id, flag) AS pairs FROM t GROUP BY k ORDER BY k';
    for (const settings of ['', ' SETTINGS rows_before_aggregation=1', " SETTINGS count_distinct_implementation='uniqExact'"]) {
      const result = await engine.execute(query + settings);
      assert.deepEqual(result.rows, [
        { k: 1, n: 3n, selected: 1n, pairs: 2n },
        { k: 2, n: 1n, selected: 0n, pairs: 0n },
      ]);
      assert.deepEqual(result.columnTypes, ['UInt8', 'UInt64', 'UInt64', 'UInt64']);
    }
    assert.deepEqual((await engine.execute('SELECT countIf(DISTINCT s, flag) OVER () AS n FROM t WHERE k = 1')).rows,
      [{ n: 1n }, { n: 1n }, { n: 1n }, { n: 1n }]);
    await engine.execute('DELETE FROM t WHERE id IN (1, 4)');
    assert.deepEqual((await engine.execute(query)).rows, [
      { k: 1, n: 2n, selected: 0n, pairs: 0n },
      { k: 2, n: 1n, selected: 0n, pairs: 0n },
    ]);
  });
});

test('countDistinctIf and FILTER use the configured implementation only when enabled', async () => {
  await withEngine(async (engine) => {
    const enable = 'rewrite_count_distinct_if_with_count_distinct_implementation=1';
    const query = 'SELECT countDistinctIf(number, number > 0) AS n FROM numbers(4)';
    const unknown = "count_distinct_implementation='missing'";
    assert.deepEqual((await engine.execute(query + ' SETTINGS ' + unknown)).rows, [{ n: 3n }]);
    await assert.rejects(engine.execute(query + ' SETTINGS ' + enable + ', ' + unknown), /Unknown aggregate function missing/);
    assert.deepEqual((await engine.execute('SELECT count(DISTINCT number, number) FILTER (WHERE number > 0) AS n ' +
      'FROM numbers(4) SETTINGS ' + enable)).rows, [{ n: 3n }]);
    const approx = await engine.execute('SELECT count(DISTINCT number) AS n, countIf(DISTINCT number, number > 0) AS a, ' +
      'countDistinctIf(number, number > 0) AS b, uniqHLL12(number) AS expected, uniqHLL12If(number, number > 0) AS filtered ' +
      "FROM numbers(1000) SETTINGS count_distinct_implementation='uniqHLL12', " + enable);
    const [{ n, a, b, expected, filtered }] = approx.rows;
    assert.notEqual(expected, 1000n);
    assert.notEqual(filtered, 999n);
    assert.deepEqual([n, a, b], [expected, filtered, filtered]);
  });
});

test('Distinct and Array combinators preserve their order', async () => {
  await withEngine(async (engine) => {
    const arrays = 'if(number<2,[toUInt8(1),toUInt8(2)],[toUInt8(2),toUInt8(3)])';
    const result = await engine.execute('SELECT sumDistinctArray(' + arrays + ') AS a,sumArrayDistinct(' +
      arrays + ') AS b,groupArrayDistinct([' + 'toUInt8(number%2)' + ']) AS c FROM numbers(3)');
    assert.deepEqual(result.rows, [{ a: 6n, b: 8n, c: [[0], [1]] }]);
    assert.deepEqual((await engine.execute("SELECT sumDistinctIf(number%3,number>2) AS a," +
      "sumIfDistinct(number%3,number>2) AS b FROM numbers(6)")).rows, [{ a: 3n, b: 3n }]);
    assert.deepEqual((await engine.execute('SELECT sumDistinctIf(toUInt64(7),toUInt8(number%2+1)) AS a,' +
      'sumIfDistinct(toUInt64(7),toUInt8(number%2+1)) AS b FROM numbers(4)')).rows, [{ a: 7n, b: 14n }]);
  });
});

test('Distinct conditions preserve nullable results and empty quantiles', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT sumIfDistinct(number,toNullable(toUInt8(number>9))) AS a,' +
      'sumIfDistinct(toNullable(number),toUInt8(number>9)) AS b,' +
      'quantilesExactDistinctOrNull(0.25,0.75)(number) AS c,' +
      'quantilesExactOrDefaultDistinct(0.25,0.75)(number) AS d FROM numbers(3)';
    assert.deepEqual((await engine.execute(query)).rows, [{ a: 0n, b: null, c: [0n, 2n], d: [0n, 2n] }]);
    assert.deepEqual((await engine.execute(query + ' WHERE 0')).rows, [{ a: 0n, b: null, c: [], d: [] }]);
    assert.deepEqual((await engine.execute('SELECT quantilesExactIfDistinct(0.25,0.75)(number,toUInt8(number>9)) AS q ' +
      'FROM numbers(3)')).rows, [{ q: [0n, 0n] }]);
    const conditional = aggregateFunctionDataType('sumIfDistinct', ['Nullable(UInt64)', 'UInt8']);
    const state = aggregateFunctionStateForRows(conditional, [[1n, 0]]);
    assert.equal(finalizeAggregateFunctionState(conditional, state), 0n);
    assert.equal(finalizeAggregateFunctionState(conditional, aggregateFunctionStateForRows(conditional, [])), null);
  });
});

test('Distinct states merge history and validate their keys', () => {
  const type = aggregateFunctionDataType('sumDistinct', ['UInt64']);
  const left = aggregateFunctionStateForRows(type, [[1n], [2n], [1n]]);
  const right = aggregateFunctionStateForRows(type, [[2n], [3n]]);
  const merged = mergeAggregateFunctionStates(type, left, right);
  assert.equal(finalizeAggregateFunctionState(type, merged), 6n);
  assert.deepEqual(Buffer.from(validateAggregateFunctionState(type, merged)), Buffer.from(merged));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.from(merged).subarray(0, -1)));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.concat([Buffer.from(merged), Buffer.from([0])])));
  const key = Buffer.from(left).subarray(1, 9);
  assert.throws(() => validateAggregateFunctionState(type, Buffer.concat([Buffer.from([2]), key, key])));
  const strings = aggregateFunctionDataType('groupArrayDistinct', ['String']);
  const a = aggregateFunctionStateForRows(strings, [['a'], ['b']]);
  const b = aggregateFunctionStateForRows(strings, [['b'], ['c']]);
  assert.deepEqual(finalizeAggregateFunctionState(strings, mergeAggregateFunctionStates(strings, a, b)), ['c', 'a', 'b']);
});

test('Distinct merges add each state in its hash-table order', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE distinct_states (s AggregateFunction(groupArrayDistinct, String)) ENGINE=Memory');
    await engine.execute("INSERT INTO distinct_states SELECT groupArrayDistinctState(if(number=0,'a','b')) FROM numbers(2)");
    await engine.execute("INSERT INTO distinct_states SELECT groupArrayDistinctState(if(number=0,'b','c')) FROM numbers(2)");
    assert.deepEqual((await engine.execute('SELECT groupArrayDistinctMerge(s) AS g FROM distinct_states')).rows,
      [{ g: ['a', 'b', 'c'] }]);
    assert.deepEqual((await engine.execute('SELECT finalizeAggregation(groupArrayDistinctMergeState(s)) AS g FROM distinct_states')).rows,
      [{ g: ['c', 'a', 'b'] }]);
  });
});

test('Distinct states retain ClickHouse hash order across key types', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const value of ['toUInt64(number%23)', 'toInt32(number%23-12)', 'toFloat64(number%23)',
      'toUInt128(number%23)', 'toInt256(toInt256(number%23)*toInt256(-123456789))',
      'toString(number%23)', "concat('prefix-',toString(number%23))", 'toDate(number%23)',
      'if(number%5=0,CAST(NULL AS Nullable(String)),toNullable(toString(number%23)))']) {
      const sql = `SELECT groupArrayDistinct(${value}) AS d,groupArrayDistinctState(${value}) AS s,` +
        `finalizeAggregation(groupArrayDistinctState(${value})) AS f FROM numbers(40)`;
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'),
        native(sql + ' FORMAT RowBinary'), value);
    }
  });
});

test('Distinct states persist and merge after reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE states (id UInt8,s AggregateFunction(sumDistinct, UInt64),' +
      'g AggregateFunction(groupArrayDistinct, String)) ENGINE=AggregatingMergeTree ORDER BY id');
    for (const condition of ['number<3', 'number>=3']) {
      await engine.execute('INSERT INTO states SELECT toUInt8(1),sumDistinctState(toUInt64(number%4)),' +
        'groupArrayDistinctState(toString(number%4)) FROM numbers(6) WHERE ' + condition);
    }
    await engine.execute('OPTIMIZE TABLE states FINAL');
    const store = new MergeTreeStore(root);
    await store.open();
    const reopened = new ClickHouseEngine(store);
    try {
      const result = await reopened.execute('SELECT sumDistinctMerge(s) AS s,groupArrayDistinctMerge(g) AS g FROM states');
      assert.equal(result.rows[0].s, 6n);
      assert.deepEqual([...result.rows[0].g].sort(), ['0', '1', '2', '3']);
    } finally {
      await reopened.closeReplication();
    }
  });
});

test('Distinct states round-trip through Native and RowBinary', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT sumDistinctState(number%3) AS s," +
      "groupArrayDistinctState(toString(number%3)) AS g," +
      "argMaxDistinctState(number,number%3) AS a FROM numbers(5)", { nativeOutput: true });
    const wire = encodeNativeBlock(result, { protocolRevision: 54493, blockInfo: true });
    assert.deepEqual((await decodeNativeBlocks(wire, 54493))[0].rows, result.rows);
    assert.deepEqual(decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result), result.rows);
  });
});

test('Distinct states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const expression of [
      'sumDistinctState(toUInt8(7))', "groupArrayDistinctState('abc')",
      'groupArrayDistinctState(toNullable(toUInt64(7)))',
      "groupArrayDistinctState(toFixedString('ab',4))",
      'groupArrayDistinctState([toUInt8(1),toUInt8(2)])',
      "groupArrayDistinctState(['a','bc'])", "groupArrayDistinctState(tuple(toUInt8(1),'ab'))",
      "argMaxDistinctState(toUInt8(1),'ab')", 'sumDistinctIfState(toNullable(toUInt64(7)),toUInt8(0))',
      'sumIfDistinctState(toNullable(toUInt64(7)),toUInt8(0))',
      'sumDistinctArrayState([toUInt8(1),toUInt8(2)])', 'sumArrayDistinctState([toUInt8(1),toUInt8(2)])',
      "groupArrayDistinctState(toDate('2024-01-01'))", 'groupArrayDistinctState(toDecimal32(1.25,2))',
      'groupArrayDistinctState(CAST(1 AS Dynamic))', "groupArrayDistinctState(CAST('abc' AS Dynamic))",
      'groupArrayDistinctState(CAST(NULL AS Dynamic))',
      "groupArrayDistinctState(CAST('abc' AS Variant(UInt64,String)))",
      'groupArrayDistinctState(CAST(NULL AS Variant(UInt64,String)))',
      "groupArrayDistinctState(tuple(CAST(1 AS Dynamic),CAST('abc' AS Variant(UInt64,String))))",
      'groupArrayDistinctState(CAST(\'{"a":1,"b":"x"}\' AS JSON))',
      'groupArrayDistinctState(CAST(\'{"a":1,"b":"x"}\' AS JSON(a UInt64)))',
      'groupArrayDistinctState(CAST(\'{"z":"x","a":1,"b":true}\' AS JSON(z String, a UInt64, b Bool)))',
      'sumIfDistinctState(number,toNullable(toUInt8(number>9)))',
      'sumIfDistinctState(toNullable(number),toUInt8(number>9))',
      'sumIfDistinctState(toNullable(number),toNullable(toUInt8(number>9)))',
      'quantilesExactDistinctOrNullState(0.25,0.75)(number)',
      'quantilesExactOrDefaultDistinctState(0.25,0.75)(number)',
    ]) {
      const query = 'SELECT ' + expression + ' AS s FROM numbers(1)';
      const result = await engine.execute(query, { nativeOutput: true });
      const bytes = native(query + ' FORMAT RowBinary');
      validateAggregateFunctionState(result.columnTypes[0], bytes);
      if (expression.startsWith('sumDistinctArrayState')) {
        assert.equal(finalizeAggregateFunctionState(result.columnTypes[0], result.rows[0].s),
          finalizeAggregateFunctionState(result.columnTypes[0], bytes), expression);
      } else {
        assert.deepEqual(Buffer.from(result.rows[0].s), bytes, expression);
      }
    }
    for (const expression of [
      'sumIfDistinctState(number,toNullable(toUInt8(number>9)))',
      'sumIfDistinctState(toNullable(number),toUInt8(number>9))',
      'quantilesExactDistinctOrNullState(0.25,0.75)(number)',
      'quantilesExactOrDefaultDistinctState(0.25,0.75)(number)',
    ]) {
      const query = 'SELECT ' + expression + ' AS s FROM numbers(3) WHERE 0';
      const result = await engine.execute(query, { nativeOutput: true });
      assert.deepEqual(Buffer.from(result.rows[0].s), native(query + ' FORMAT RowBinary'), expression);
    }
    const query = 'SELECT sumDistinctState(number%3) AS s FROM numbers(5)';
    const result = await engine.execute(query, { nativeOutput: true });
    const bytes = native(query + ' FORMAT RowBinary');
    assert.equal(finalizeAggregateFunctionState(result.columnTypes[0], bytes), 3n);
    assert.equal(finalizeAggregateFunctionState(result.columnTypes[0],
      mergeAggregateFunctionStates(result.columnTypes[0], result.rows[0].s, bytes)), 3n);
  });
});

test('Distinct states exchange with the ClickHouse native client', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(reference, ['client', '--host', '127.0.0.1', '--port',
        String(server.address().port), '--query', query], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    try {
      await engine.execute('CREATE TABLE states (s AggregateFunction(sumDistinct, UInt64),' +
        'g AggregateFunction(groupArrayDistinct, String)) ENGINE=MergeTree ORDER BY tuple()');
      const block = native('SELECT sumDistinctState(toUInt64(number%3)) AS s,groupArrayDistinctState(toString(number%3)) AS g ' +
        'FROM numbers(5) FORMAT Native');
      await run('INSERT INTO states FORMAT Native', block);
      await engine.execute("INSERT INTO states SELECT sumDistinctState(toUInt64(number%4))," +
        "groupArrayDistinctState(toString(number%4)) FROM numbers(5)");
      const exported = await run('SELECT s,g FROM states FORMAT Native');
      const decoded = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '--input-format', 'Native', '--query', 'SELECT sumDistinctMerge(s),arraySort(groupArrayDistinctMerge(g)) FROM table'],
      { input: exported.stdout, timeout: 30_000 });
      assert.ifError(decoded.error);
      assert.equal(decoded.status, 0, decoded.stderr.toString());
      assert.equal(decoded.stdout.toString(), "6\t['0','1','2','3']\n");
    } finally {
      await closeNativeTcpServer(server);
    }
  });
});
