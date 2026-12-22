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
import { convertUniqNativeState } from '../dist/storage/aggregate-state.js';
import { decodeNativeBlocks, encodeNativeBlock, normalizeNativeInsertRows } from '../dist/protocol/native.js';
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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-map-combinator-'));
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

test('Map aggregates group plain arguments and Map values by key', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT sumMap(number,toString(number%2)) AS s," +
      "argMaxMap(number,number%3,toString(number%2)) AS a,countMap(toString(number%2)) AS c," +
      "uniqExactMap(map(toString(number%2),number%3)) AS u," +
      "quantileExactMapIf(0.5)(number,toString(number%2),number>0) AS q FROM numbers(4)");
    assert.deepEqual(result.rows, [{ s: [['0', 2n], ['1', 4n]], a: [['0', 2n], ['1', 1n]],
      c: [['0', 2n], ['1', 2n]], u: [['0', 2n], ['1', 2n]], q: [['0', 2n], ['1', 3n]] }]);
    assert.deepEqual(result.columnTypes, Array(5).fill('Map(String, UInt64)'));
    assert.deepEqual((await engine.execute("SELECT arrayReduce('sumMap',[1,2,3],['a','b','a']) AS s")).rows,
      [{ s: [['a', 4n], ['b', 2n]] }]);
  });
});

test('Map combinator order controls key creation and nested results', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT sumIfMap(number,number>9,toString(number%2)) AS inner_if," +
      "sumMapIf(number,toString(number%2),number>9) AS outer_if," +
      "sumOrNullMap(number,toString(number%2)) AS inner_null," +
      "sumMapOrNull(number,toString(number%2)) AS outer_null," +
      "sumMapForEach([number],['a']) AS each_map," +
      "sumForEachMap([number,number+1],toString(number%2)) AS map_each," +
      "sumMapArray([number],['a']) AS array_map FROM numbers(4)");
    assert.deepEqual(result.rows, [{
      inner_if: [['0', 0n], ['1', 0n]], outer_if: [],
      inner_null: [['0', 2n], ['1', 4n]], outer_null: [['0', 2n], ['1', 4n]],
      each_map: [[['a', 6n]]], map_each: [['0', [2n, 4n]], ['1', [4n, 6n]]], array_map: [['a', 6n]],
    }]);
    assert.deepEqual(result.columnTypes.slice(2, 4), ['Map(String, Nullable(UInt64))', 'Map(String, UInt64)']);
    assert.deepEqual((await engine.execute("SELECT sumMapOrNull(number,toString(number)) AS s FROM numbers(0)")).rows,
      [{ s: [] }]);
  });
});

test('Map aggregates distinguish nullable rows, nullable values, and null keys', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT sumMap(toNullable(number),toString(number%2)) AS a," +
      "sumMap(CAST(NULL AS Nullable(UInt64)),'x') AS b,sumMap(map('x',CAST(NULL AS Nullable(UInt64)))) AS c," +
      "sumMap(NULL,'x') AS d,uniqMap(NULL,'x') AS u," +
      "uniqMapIfState(number,toString(number),NULL) AS state_null FROM numbers(4)");
    assert.deepEqual(result.rows, [{ a: [['0', 2n], ['1', 4n]], b: [], c: [['x', null]], d: null,
      u: 0n, state_null: 0n }]);
    assert.deepEqual(result.columnTypes, ['Map(String, UInt64)', 'Map(String, UInt64)',
      'Map(String, Nullable(UInt64))', 'Nullable(Nothing)', 'UInt64', 'UInt64']);
    const nothing = await engine.execute("SELECT sumMap(map('x',NULL)) AS s,uniqMap(map('x',NULL)) AS u," +
      "argMaxMap(map('x',NULL)) AS a,groupArrayMap(map('x',NULL)) AS g FROM numbers(2)");
    assert.deepEqual(nothing.rows, [{ s: [['x', null]], u: [['x', 0n]], a: [['x', null]], g: [['x', null]] }]);
    assert.deepEqual(nothing.columnTypes, ['Map(String, Nullable(Nothing))', 'Map(String, UInt64)',
      'Map(String, Nullable(Nothing))', 'Map(String, Nullable(Nothing))']);
    await assert.rejects(engine.execute('SELECT sumMap(number,NULL) FROM numbers(2)'));
  });
});

test('Map states merge independently and reject malformed bytes', () => {
  const type = aggregateFunctionDataType('sumMap', ['UInt64', 'String']);
  const left = aggregateFunctionStateForRows(type, [[2n, 'a'], [3n, 'b'], [4n, 'a']]);
  const right = aggregateFunctionStateForRows(type, [[5n, 'b'], [6n, 'c']]);
  const merged = mergeAggregateFunctionStates(type, left, right);
  assert.deepEqual(finalizeAggregateFunctionState(type, merged), [['a', 6n], ['b', 8n], ['c', 6n]]);
  assert.deepEqual(Buffer.from(validateAggregateFunctionState(type, merged)), Buffer.from(merged));
  assert.deepEqual(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [])), []);
  assert.throws(() => validateAggregateFunctionState(type, Buffer.from(merged).subarray(0, -1)));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.concat([Buffer.from(merged), Buffer.from([0])])));
  const entry = Buffer.from(left).subarray(1, 11);
  assert.throws(() => validateAggregateFunctionState(type, Buffer.concat([Buffer.from([2]), entry, entry])));
  const nullType = aggregateFunctionDataType('argMaxMap', ['Map(String, Nullable(Nothing))']);
  assert.throws(() => validateAggregateFunctionState(nullType, Buffer.from([1, 1, 120, 1])));
});

test('Map states convert nested uniq versions and round-trip binary formats', async () => {
  const type = aggregateFunctionDataType('uniqMap', ['UInt64', 'String']);
  const oldType = aggregateFunctionDataType('uniqMap', ['UInt64', 'String'], undefined, 0);
  const state = aggregateFunctionStateForRows(type, [[1n, 'a'], [2n, 'a'], [2n, 'b']]);
  const old = convertUniqNativeState(type, state, 'write');
  validateAggregateFunctionState(oldType, old);
  assert.deepEqual(finalizeAggregateFunctionState(type, convertUniqNativeState(type, old, 'read')), [['a', 2], ['b', 1]]);
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT uniqMapState(number,toString(number%2)) AS u," +
      "sumMapState(number,toString(number%2)) AS s FROM numbers(4)", { nativeOutput: true });
    const wire = encodeNativeBlock(result, { protocolRevision: 54493, blockInfo: true });
    assert.deepEqual((await decodeNativeBlocks(wire, 54493))[0].rows, result.rows);
    assert.deepEqual(decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result), result.rows);
    const oldWire = encodeNativeBlock(result, { protocolRevision: 0 });
    const oldBlock = (await decodeNativeBlocks(oldWire, 0))[0];
    const restored = normalizeNativeInsertRows(oldBlock, result.columns, result.columnTypes)[0];
    for (const [index, name] of result.columns.entries()) {
      const type = result.columnTypes[index];
      assert.deepEqual(finalizeAggregateFunctionState(type, restored[name]),
        finalizeAggregateFunctionState(type, result.rows[0][name]));
    }
  });
});

test('Map states persist and merge after reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE states (id UInt8,s AggregateFunction(sumMap, UInt64, String),' +
      'u AggregateFunction(uniqMap, UInt64, String)) ENGINE=AggregatingMergeTree ORDER BY id');
    for (const condition of ['number<2', 'number>=2']) {
      await engine.execute('INSERT INTO states SELECT toUInt8(1),sumMapState(number,toString(number%2)),' +
        'uniqMapState(number,toString(number%2)) FROM numbers(4) WHERE ' + condition);
    }
    await engine.execute('OPTIMIZE TABLE states FINAL');
    const store = new MergeTreeStore(root);
    await store.open();
    const reopened = new ClickHouseEngine(store);
    try {
      assert.deepEqual((await reopened.execute('SELECT sumMapMerge(s) AS s,uniqMapMerge(u) AS u FROM states')).rows,
        [{ s: [['0', 2n], ['1', 4n]], u: [['0', 2n], ['1', 2n]] }]);
    } finally {
      await reopened.closeReplication();
    }
  });
});

test('Map state bytes agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      "sumMapState(number,'a')", "avgMapState(number,'a')", "countMapState('a')",
      "argMaxMapState(number,number%3,'a')", "sumIfMapState(number,number>1,'a')",
      "sumMapIfState(number,'a',toNullable(toUInt8(number>1)))",
      "sumMapState(map('a',toNullable(number)))", "sumOrNullMapState(number,'a')",
      "sumMapOrNullState(number,'a')", "quantilesExactMapIfState(0.25,0.75)(map('a',number),toNullable(toUInt8(number>1)))",
      "uniqMapState(number,'a')", "groupArrayMapState(number,'a')", "uniqMapState(map('a',NULL))",
      "argMaxMapState(map('a',NULL))", "groupArrayMapState(map('a',NULL))",
    ];
    for (const expression of expressions) for (const filter of ['', ' WHERE 0']) {
      const query = 'SELECT ' + expression + ' AS s FROM numbers(4)' + filter;
      const result = await engine.execute(query, { nativeOutput: true });
      const bytes = native(query + ' FORMAT RowBinary');
      validateAggregateFunctionState(result.columnTypes[0], bytes);
      assert.deepEqual(Buffer.from(result.rows[0].s), bytes, expression + filter);
    }
    const query = "SELECT quantilesExactMapIfState(0.25,0.75)(map(toString(number%2),number)," +
      "toNullable(toUInt8(number>1))) AS s FROM numbers(4)";
    const result = await engine.execute(query, { nativeOutput: true });
    const bytes = native(query + ' FORMAT RowBinary');
    assert.deepEqual(finalizeAggregateFunctionState(result.columnTypes[0], bytes),
      finalizeAggregateFunctionState(result.columnTypes[0], result.rows[0].s));
  });
});

test('Map states exchange with the ClickHouse native client', { skip: !reference }, async () => {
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
      await engine.execute('CREATE TABLE states (s AggregateFunction(sumMap, UInt64, String),' +
        'u AggregateFunction(uniqMap, UInt64, String)) ENGINE=MergeTree ORDER BY tuple()');
      const block = native("SELECT sumMapState(number,toString(number%2)) AS s," +
        "uniqMapState(number,toString(number%2)) AS u FROM numbers(4) FORMAT Native");
      await run('INSERT INTO states FORMAT Native', block);
      const exported = await run('SELECT s,u FROM states FORMAT Native');
      const decoded = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '--input-format', 'Native', '--query', 'SELECT mapSort(sumMapMerge(s)),mapSort(uniqMapMerge(u)) FROM table'],
      { input: exported.stdout, timeout: 30_000 });
      assert.ifError(decoded.error);
      assert.equal(decoded.status, 0, decoded.stderr.toString());
      assert.equal(decoded.stdout.toString(), "{'0':2,'1':4}\t{'0':2,'1':2}\n");
    } finally {
      await closeNativeTcpServer(server);
    }
  });
});
