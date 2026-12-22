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
  mergeAggregateFunctionStates, validateAggregateFunctionState,
  ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock, normalizeNativeInsertRows } from '../dist/protocol/native.js';
import { convertLegacyMapNativeState, convertUniqNativeState } from '../dist/storage/aggregate-state.js';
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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-foreach-'));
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

test('ForEach aggregates corresponding positions in arrays of different lengths', async () => {
  await withEngine(async (engine) => {
    const array = 'arraySlice([number,number+10,number+20],1,number+1)';
    const result = await engine.execute('SELECT sumForEach(' + array + ') AS s,avgForEach(' + array +
      ') AS a,countForEach(' + array + ') AS c FROM numbers(4)');
    assert.deepEqual(result.rows, [{ s: [6n, 36n, 45n], a: [1.5, 12, 22.5], c: [4n, 3n, 2n] }]);
    assert.deepEqual(result.columnTypes, ['Array(UInt64)', 'Array(Float64)', 'Array(UInt64)']);
    assert.deepEqual((await engine.execute('SELECT sumIfForEach([number,number+1],' +
      '[toUInt8(number>1),toUInt8(number<2)]) AS s,sumForEachIf([number,number+1],number>1) AS c,' +
      'sumForEachArray([[number,number+1]]) AS a,sumArrayForEach([[number,number+1]]) AS b FROM numbers(4)')).rows,
    [{ s: [5n, 3n], c: [5n, 7n], a: [6n, 10n], b: [16n] }]);
    const empty = await engine.execute('SELECT sumForEachOrNull([number]) AS a,' +
      'sumOrNullForEach([toNullable(number)]) AS b,sumForEachIf([number],NULL) AS c FROM numbers(0)');
    assert.deepEqual(empty.rows, [{ a: [], b: [], c: [] }]);
    assert.deepEqual(empty.columnTypes, ['Array(UInt64)', 'Array(Nullable(UInt64))', 'Array(UInt64)']);
    const nullCondition = await engine.execute('SELECT countForEachIfState([number],NULL) AS c,' +
      'sumForEachIfState([number],NULL) AS s,toTypeName(countForEachIfState([number],NULL)) AS ct,' +
      'toTypeName(sumForEachIfState([number],NULL)) AS st FROM numbers(3)');
    assert.deepEqual(nullCondition.rows, [{ c: 0n, s: null, ct: 'UInt64', st: 'Nullable(Nothing)' }]);
    assert.deepEqual((await engine.execute("SELECT arrayReduce('sumForEach',[[1,2],[3]]) AS a," +
      "finalizeAggregation(arrayReduce('sumForEachState',[[1,2],[3]])) AS b")).rows,
    [{ a: [4n, 2n], b: [4n, 2n] }]);
    await assert.rejects(engine.execute('SELECT sumIfForEach([number],[toUInt8(1),toUInt8(0)]) FROM numbers(1)'), /Array sizes/);
    await assert.rejects(engine.execute('SELECT sumForEachForEach([[number]]) FROM numbers(1)'));
  });
});

test('ForEach states validate and merge independently by position', () => {
  const type = aggregateFunctionDataType('sumForEach', ['Array(UInt64)']);
  const left = aggregateFunctionStateForRows(type, [[[1n, 2n]], [[3n]]]);
  const right = aggregateFunctionStateForRows(type, [[[4n, 5n, 6n]]]);
  const merged = mergeAggregateFunctionStates(type, left, right);
  assert.deepEqual(finalizeAggregateFunctionState(type, merged), [8n, 7n, 6n]);
  assert.deepEqual(Buffer.from(validateAggregateFunctionState(type, merged)), Buffer.from(merged));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.from(merged).subarray(0, -1)));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.concat([Buffer.from(merged), Buffer.from([0])])));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.alloc(8, 255)), /Oversized/);
  const paired = aggregateFunctionDataType('sumIfForEach', ['Array(UInt64)', 'Array(UInt8)']);
  assert.throws(() => aggregateFunctionStateForRows(paired, [[[1n], [1, 0]]]), /Array sizes/);
});

test('ForEach states convert older versions for each position', async () => {
  const uniqueType = aggregateFunctionDataType('uniqForEach', ['Array(UInt64)']);
  const oldUniqueType = aggregateFunctionDataType('uniqForEach', ['Array(UInt64)'], undefined, 0);
  const unique = aggregateFunctionStateForRows(uniqueType, [[[1n, 2n]], [[2n, 3n]]]);
  const oldUnique = convertUniqNativeState(uniqueType, unique, 'write');
  validateAggregateFunctionState(oldUniqueType, oldUnique);
  const restored = convertUniqNativeState(uniqueType, oldUnique, 'read');
  assert.deepEqual(finalizeAggregateFunctionState(uniqueType, restored), [2, 2]);
  const mapTypes = ['Array(Array(UInt8))', 'Array(Array(UInt8))'];
  const mapType = aggregateFunctionDataType('sumMapForEach', mapTypes);
  const oldMapType = aggregateFunctionDataType('sumMapForEach', mapTypes, undefined, 0);
  const map = aggregateFunctionStateForRows(mapType, [[[[1, 2], [1]], [[3, 4], [5]]], [[[1]], [[6]]]]);
  const oldMap = convertLegacyMapNativeState(mapType, map, 0);
  validateAggregateFunctionState(oldMapType, oldMap);
  assert.deepEqual(finalizeAggregateFunctionState(mapType, convertLegacyMapNativeState(oldMapType, oldMap, 1)),
    finalizeAggregateFunctionState(mapType, map));
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT uniqForEachState([number,number+1]) AS u FROM numbers(4)', { nativeOutput: true });
    const wire = encodeNativeBlock(result, { protocolRevision: 0 });
    const block = (await decodeNativeBlocks(wire, 0))[0];
    const rows = normalizeNativeInsertRows(block, result.columns, result.columnTypes);
    assert.deepEqual(finalizeAggregateFunctionState(result.columnTypes[0], rows[0].u), [4, 4]);
  });
});

test('ForEach states persist and merge after reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE states (id UInt8,s AggregateFunction(sumForEach, Array(UInt64)),' +
      'u AggregateFunction(uniqForEach, Array(UInt64))) ENGINE=AggregatingMergeTree ORDER BY id');
    for (const condition of ['number<2', 'number>=2']) {
      await engine.execute('INSERT INTO states SELECT toUInt8(1),sumForEachState([number,number+1]),' +
        'uniqForEachState([number,number+1]) FROM numbers(4) WHERE ' + condition);
    }
    await engine.execute('OPTIMIZE TABLE states FINAL');
    const store = new MergeTreeStore(root);
    await store.open();
    const reopened = new ClickHouseEngine(store);
    try {
      assert.deepEqual((await reopened.execute('SELECT sumForEachMerge(s) AS s,uniqForEachMerge(u) AS u FROM states')).rows,
        [{ s: [6n, 10n], u: [4n, 4n] }]);
    } finally {
      await reopened.closeReplication();
    }
  });
});

test('ForEach state bytes agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'sumForEachState([number,number+1])', 'avgForEachState([number,number+1])',
      'countForEachState([toNullable(number),CAST(NULL AS Nullable(UInt64))])',
      'sumForEachIfState([number],toNullable(number>1))',
      'countForEachIfState([number],toNullable(number>9))',
      'sumIfForEachState([number,number+1],[toUInt8(number>1),toUInt8(number<2)])',
      'sumForEachOrNullState([number])', 'sumOrNullForEachState([toNullable(number)])',
      'sumForEachIfOrDefaultState([number],number>9)',
      'sumForEachArrayState([[number,number+1]])', 'sumArrayForEachState([[number,number+1]])',
      'groupArrayForEachState([number,number+1])', 'quantileExactForEachState(0.5)([number])',
    ];
    for (const expression of expressions) for (const filter of ['', ' WHERE 0']) {
      const query = 'SELECT ' + expression + ' AS s FROM numbers(4)' + filter;
      const result = await engine.execute(query, { nativeOutput: true });
      assert.deepEqual(Buffer.from(result.rows[0].s), native(query + ' FORMAT RowBinary'), expression + filter);
    }
    const result = await engine.execute('SELECT sumForEachState([number,number+1]) AS s,' +
      'avgForEachState([toNullable(number)]) AS a FROM numbers(4)', { nativeOutput: true });
    assert.deepEqual((await decodeNativeBlocks(encodeNativeBlock(result, { protocolRevision: 54493, blockInfo: true }), 54493))[0].rows,
      result.rows);
    assert.deepEqual(decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result), result.rows);
  });
});

test('ForEach states exchange with the ClickHouse native client', { skip: !reference }, async () => {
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
      await engine.execute('CREATE TABLE states (s AggregateFunction(sumForEach, Array(UInt64)),' +
        'u AggregateFunction(uniqForEach, Array(UInt64))) ENGINE=MergeTree ORDER BY tuple()');
      const block = native('SELECT sumForEachState([number,number+1]) AS s,' +
        'uniqForEachState([number,number+1]) AS u FROM numbers(4) FORMAT Native');
      await run('INSERT INTO states FORMAT Native', block);
      const exported = await run('SELECT s,u FROM states FORMAT Native');
      const decoded = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '--input-format', 'Native', '--query', 'SELECT sumForEachMerge(s),uniqForEachMerge(u) FROM table'],
      { input: exported.stdout, timeout: 30_000 });
      assert.ifError(decoded.error);
      assert.equal(decoded.status, 0, decoded.stderr.toString());
      assert.equal(decoded.stdout.toString(), '[6,10]\t[4,4]\n');
    } finally {
      await closeNativeTcpServer(server);
    }
  });
});
