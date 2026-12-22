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
import { decodeRowBinary, encodeRowBinary } from '../dist/protocol/row-binary.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

function native(sql) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--output_format_json_quote_64bit_integers', '0', '--query', sql], { input: '', timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-fill-'));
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

test('OrNull and OrDefault respect empty input, nulls, and combinator order', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT sumOrNull(number) AS nullable_sum,sumOrDefault(number) AS default_sum,' +
      'avgOrNull(number) AS nullable_avg,avgOrDefault(number) AS default_avg,' +
      'countOrNull() AS nullable_count,countOrDefault(*) AS default_count,' +
      'groupArrayOrNull(number) AS values,sumIfOrNull(number,number>9) AS inner_if,' +
      'sumOrNullIf(number,number>9) AS outer_if,' +
      'sumIfOrDefault(toNullable(number),number>9) AS inner_default,' +
      'sumOrDefaultIf(toNullable(number),number>9) AS outer_default,' +
      'sumArrayOrNull(CAST([] AS Array(UInt64))) AS inner_array,' +
      'sumOrNullArray(CAST([] AS Array(UInt64))) AS outer_array FROM numbers(4)';
    assert.deepEqual((await engine.execute(query)).rows, [{
      nullable_sum: 6n, default_sum: 6n, nullable_avg: 1.5, default_avg: 1.5,
      nullable_count: 4n, default_count: 4n, values: [0n, 1n, 2n, 3n],
      inner_if: null, outer_if: null, inner_default: 0n, outer_default: null, inner_array: 0n, outer_array: null,
    }]);
    assert.deepEqual((await engine.execute(query + ' WHERE 0')).rows, [{
      nullable_sum: null, default_sum: 0n, nullable_avg: null, default_avg: 0,
      nullable_count: null, default_count: 0n, values: [],
      inner_if: null, outer_if: null, inner_default: null, outer_default: null, inner_array: null, outer_array: null,
    }]);
    assert.deepEqual((await engine.execute('SELECT countOrNull(NULL) AS c,uniqOrNull(NULL) AS u,' +
      'sumIfOrDefault(number,NULL) AS s,sumIfOrDefault(number,CAST(NULL AS Nullable(UInt8))) AS n,' +
      'toTypeName(countOrNull(NULL)) AS ct,toTypeName(sumIfOrDefault(number,NULL)) AS st FROM numbers(2)')).rows,
    [{ c: 0n, u: 0n, s: null, n: null, ct: 'UInt64', st: 'Nullable(Nothing)' }]);
    assert.deepEqual((await engine.execute('SELECT uniqCombined(CAST(NULL AS Nullable(UInt64))) AS empty,' +
      'uniqCombined(toNullable(number)) AS present,uniqCombinedOrNull(toNullable(number)) AS filled,' +
      'uniqCombinedOrDefaultIf(toNullable(number),number>9) AS filtered,' +
      'toTypeName(uniqCombined(toNullable(number))) AS type FROM numbers(3)')).rows,
    [{ empty: null, present: 3n, filled: 3n, filtered: null, type: 'Nullable(UInt64)' }]);
    const conditional = (await engine.execute('SELECT countIfOrNull(number,number>9) AS count_value,' +
      'uniqIfOrNull(number,number>9) AS unique_value,avgIfOrDefault(toNullable(number),number>9) AS average,' +
      'groupBitAndIfOrDefault(toNullable(number),number>9) AS bits,' +
      'sumCountIfOrDefault(CAST(NULL AS Nullable(UInt64)),number>9) AS missing,' +
      'toTypeName(countIfOrDefault(number,toNullable(number>9))) AS count_type FROM numbers(3)')).rows[0];
    assert.equal(conditional.count_value, 0n);
    assert.equal(conditional.unique_value, 0n);
    assert.ok(Number.isNaN(conditional.average));
    assert.equal(conditional.bits, (1n << 64n) - 1n);
    assert.equal(conditional.missing, null);
    assert.equal(conditional.count_type, 'UInt64');
    const arrays = (await engine.execute('SELECT sumIfOrNullArray([number],[toUInt8(number>9)]) AS inner_if,' +
      'avgIfOrNullArray([number],[toUInt8(number>9)]) AS average,countArrayIfOrNull([number],number>9) AS count_value,' +
      'sumArrayIfOrNull([number],number>9) AS outer_if FROM numbers(3)')).rows[0];
    assert.equal(arrays.inner_if, 0n);
    assert.ok(Number.isNaN(arrays.average));
    assert.equal(arrays.count_value, 0n);
    assert.equal(arrays.outer_if, null);
  });
});

test('fill states validate, merge, and round-trip through both binary formats', async () => {
  const type = aggregateFunctionDataType('sumOrNull', ['Nullable(UInt64)']);
  const left = aggregateFunctionStateForRows(type, [[null], [2n]]);
  const right = aggregateFunctionStateForRows(type, [[3n], [null]]);
  const merged = mergeAggregateFunctionStates(type, left, right);
  assert.equal(finalizeAggregateFunctionState(type, merged), 5n);
  assert.equal(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [[null]])), null);
  assert.deepEqual(Buffer.from(validateAggregateFunctionState(type, merged)), Buffer.from(merged));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.concat([Buffer.from(merged), Buffer.from([2])])));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.from(merged).subarray(0, -1)));
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT sumOrNullState(toNullable(number)) AS s,' +
      'avgOrDefaultState(number) AS a,uniqOrNullState(number) AS u,' +
      'sumOrNullIfState(number,number>1) AS c FROM numbers(4)', { nativeOutput: true });
    const block = encodeNativeBlock(result, { protocolRevision: 54493, blockInfo: true });
    assert.deepEqual((await decodeNativeBlocks(block, 54493))[0].rows, result.rows);
    assert.deepEqual(decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result), result.rows);
  });
});

test('fill combinators retain aggregate aliases and legacy map states', async () => {
  const type = aggregateFunctionDataType('sumMapOrNull', ['Array(UInt8)', 'Array(UInt8)']);
  assert.equal(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [])), null);
  assert.deepEqual(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [[[1, 2], [3, 4]]])),
    [[1, 2], [3n, 4n]]);
  await withEngine(async (engine) => {
    const aliases = await engine.execute('SELECT toTypeName(medianOrNullState(number)) AS a,' +
      'toTypeName(medianExactOrNullState(number)) AS b,toTypeName(stddev_popOrNullState(number)) AS c,' +
      'toTypeName(array_aggOrNullState(number)) AS d,toTypeName(min_byOrNullState(number,number)) AS e,' +
      'toTypeName(bit_andOrNullState(number)) AS f FROM numbers(3)');
    assert.deepEqual(aliases.rows, [{ a: 'AggregateFunction(quantileOrNull, UInt64)',
      b: 'AggregateFunction(quantileExactOrNull, UInt64)', c: 'AggregateFunction(stddevPopOrNull, UInt64)',
      d: 'AggregateFunction(groupArrayOrNull, UInt64)', e: 'AggregateFunction(argMinOrNull, UInt64, UInt64)',
      f: 'AggregateFunction(groupBitAndOrNull, UInt64)' }]);
    const result = await engine.execute('SELECT sumMapOrNullState([toUInt8(1),toUInt8(2)],[toUInt8(number),toUInt8(number)]) AS m,' +
      'uniqOrNullState(number) AS u FROM numbers(4)', { nativeOutput: true });
    const wire = encodeNativeBlock(result, { protocolRevision: 0 });
    const block = (await decodeNativeBlocks(wire, 0))[0];
    const rows = normalizeNativeInsertRows(block, result.columns, result.columnTypes);
    assert.deepEqual(rows[0].m, result.rows[0].m);
    assert.equal(finalizeAggregateFunctionState(result.columnTypes[1], rows[0].u), 4);
    assert.deepEqual(encodeNativeBlock({ ...result, rows }, { protocolRevision: 0 }), wire);
  });
});

test('fill states persist and merge after reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE states (id UInt8,s AggregateFunction(sumOrNull, UInt64),' +
      'a AggregateFunction(avgOrDefault, UInt64),c AggregateFunction(sumOrNullIf, UInt64, UInt8)) ' +
      'ENGINE=AggregatingMergeTree ORDER BY id');
    for (const condition of ['number<2', 'number>=2']) {
      await engine.execute('INSERT INTO states SELECT toUInt8(1),sumOrNullState(number),' +
        'avgOrDefaultState(number),sumOrNullIfState(number,number>1) FROM numbers(4) WHERE ' + condition);
    }
    await engine.execute('OPTIMIZE TABLE states FINAL');
    const store = new MergeTreeStore(root);
    await store.open();
    const reopened = new ClickHouseEngine(store);
    try {
      assert.deepEqual((await reopened.execute('SELECT sumOrNullMerge(s) AS s,avgOrDefaultMerge(a) AS a,' +
        'sumOrNullIfMerge(c) AS c FROM states')).rows, [{ s: 6n, a: 1.5, c: 5n }]);
    } finally {
      await reopened.closeReplication();
    }
  });
});

test('fill state bytes agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'sumOrNullState(number)', 'sumOrDefaultState(toNullable(number))', 'avgOrNullState(number)',
      'avgOrDefaultState(toNullable(number))', 'countOrNullState(toNullable(number))',
      'uniqOrNullState(toNullable(number))', 'anyOrNullState(toNullable(number))',
      'argMinOrNullState(toNullable(number),number)', 'groupArrayOrDefaultState(toNullable(number))',
      'sumIfOrNullState(number,number>9)', 'sumOrDefaultIfState(toNullable(number),number>9)',
      'sumOrNullIfState(number,toNullable(number>0))', 'sumArrayOrNullState([toNullable(number)])',
      'sumOrNullArrayState([toNullable(number)])', 'sumOrNullOrDefaultState(toNullable(number))',
      'quantileExactOrNullState(0.5)(number)', 'uniqExactOrDefaultState(number)',
      'uniqCombinedOrNullState(toNullable(number))', 'uniqCombinedOrDefaultState(toNullable(number))',
      'uniqCombinedIfOrDefaultState(toNullable(number),number>9)',
      'uniqCombinedOrNullIfState(toNullable(number),number>9)',
      'sumMapOrNullState([toUInt8(1),toUInt8(2)],[toUInt8(number),toUInt8(number)])',
      'sumOrNullArrayIfState([number],toNullable(number>9))',
      'sumOrDefaultArrayIfState([CAST(NULL AS Nullable(UInt64))],toNullable(number>9))',
      'countOrNullArrayIfState([number],toNullable(number>9))',
      'uniqOrDefaultArrayIfState([number],toNullable(number>9))',
      'uniqExactOrNullArrayIfState([number],toNullable(number>9))',
      'uniqHLL12OrNullArrayIfState([number],toNullable(number>9))',
      'uniqUpToOrNullArrayIfState(5)([number],toNullable(number>9))',
      'uniqCombinedOrNullArrayIfState([number],toNullable(number>9))',
    ];
    for (const expression of expressions) for (const filter of ['', ' WHERE 0']) {
      const query = 'SELECT ' + expression + ' AS s FROM numbers(3)' + filter;
      const result = await engine.execute(query);
      assert.deepEqual(Buffer.from(result.rows[0].s), native(query + ' FORMAT RowBinary'), expression + filter);
    }
  });
});

test('fill states exchange with the ClickHouse native client', { skip: !reference }, async () => {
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
      await engine.execute('CREATE TABLE states (s AggregateFunction(sumOrNull, UInt64),' +
        'a AggregateFunction(avgOrDefault, UInt64),u AggregateFunction(uniqOrNull, UInt64)) ENGINE=MergeTree ORDER BY tuple()');
      const block = native('SELECT sumOrNullState(number) AS s,avgOrDefaultState(number) AS a,' +
        'uniqOrNullState(number) AS u FROM numbers(4) FORMAT Native');
      await run('INSERT INTO states FORMAT Native', block);
      const exported = await run('SELECT s,a,u FROM states FORMAT Native');
      const decoded = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '--input-format', 'Native', '--query', 'SELECT sumOrNullMerge(s),avgOrDefaultMerge(a),uniqOrNullMerge(u) FROM table'],
      { input: exported.stdout, timeout: 30_000 });
      assert.ifError(decoded.error);
      assert.equal(decoded.status, 0, decoded.stderr.toString());
      assert.equal(decoded.stdout.toString(), '6\t1.5\t4\n');
      await run('INSERT INTO states FORMAT Native', exported.stdout);
      assert.equal((await run('SELECT sumOrNullMerge(s),avgOrDefaultMerge(a),uniqOrNullMerge(u) FROM states')).stdout.toString(),
        '12\t1.5\t4\n');
    } finally {
      await closeNativeTcpServer(server);
    }
  });
});
