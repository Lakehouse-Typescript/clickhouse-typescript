import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { normalizeAddressValue } from '../dist/storage/address-types.js';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

test('Map aggregates combine values by key and merge states', () => {
  const rows = [
    [[['b', 2], ['a', 3]]],
    [[['a', 5], ['b', 4], ['a', 1]]],
  ];
  for (const [name, expected] of [
    ['sumMap', [['a', 9n], ['b', 6n]]],
    ['minMap', [['a', 1], ['b', 2]]],
    ['maxMap', [['a', 5], ['b', 4]]],
    ['avgMap', [['a', 3], ['b', 3]]],
    ['sumWithOverflowMap', [['a', 9], ['b', 6]]],
  ]) {
    const type = aggregateFunctionDataType(name, ['Map(String, UInt8)']);
    const left = aggregateFunctionStateForRows(type, rows.slice(0, 1));
    const right = aggregateFunctionStateForRows(type, rows.slice(1));
    assert.deepEqual(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, left, right)), expected, name);
    assert.deepEqual(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [])), [], name);
  }
});

test('array-based Map aggregates merge, compact and retain tuple inputs', () => {
  const rows = [
    [['b','a','c'], [2,3,0], [1,0,0]],
    [['a','b','d'], [-3,5,0], [0,2,0]],
  ];
  const type = aggregateFunctionDataType('sumMap', ['Array(String)', 'Array(Int16)', 'Array(Int16)']);
  assert.equal(type, 'AggregateFunction(1, sumMap, Array(String), Array(Int16), Array(Int16))');
  const merged = mergeAggregateFunctionStates(type, aggregateFunctionStateForRows(type, rows.slice(0, 1)),
    aggregateFunctionStateForRows(type, rows.slice(1)));
  assert.deepEqual(finalizeAggregateFunctionState(type, merged), [['b'],[7n],[3n]]);
  const tuple = aggregateFunctionDataType('minMap', ['Tuple(Array(String), Array(UInt8))']);
  assert.deepEqual(finalizeAggregateFunctionState(tuple,
    aggregateFunctionStateForRows(tuple, [[[['b','a'],[4,3]]], [[['a'],[1]]]])), [['a','b'],[1,4]]);
  assert.throws(() => aggregateFunctionStateForRows(type, [[['a'],[1,2],[1]]]));
});

test('array-based Map aggregates support SQL and state types', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legacy-map-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute("SELECT sumMap([toString(number%2)],[toUInt8(number)]) AS a, " +
      "minMap(tuple([toString(number%2)],[toUInt8(number)])) AS b, " +
      "toTypeName(sumMapState(['x'],[toUInt8(number)])) AS t FROM numbers(4)");
    assert.deepEqual(result.rows[0].a, [['0','1'],[2n,4n]]);
    assert.deepEqual(result.rows[0].b, [['0','1'],[0,1]]);
    assert.equal(result.rows[0].t, 'AggregateFunction(1, sumMap, Array(String), Array(UInt8))');
    const merged = await engine.execute("SELECT sumMapMerge(s) AS a FROM " +
      "(SELECT sumMapState(['x'],[toUInt8(number)]) AS s FROM numbers(4) GROUP BY number%2)");
    assert.deepEqual(merged.rows[0].a, [['x'],[6n]]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('array-based Map states match ClickHouse', { skip: !binary }, () => {
  for (const name of ['sumMap','minMap','maxMap','sumMapWithOverflow']) {
    for (const [type, expression, values] of [
      ['UInt8', 'toUInt8(if(number=0,255,1))', [255,1]],
      ['Int16', 'toInt16(number)-1', [-1,0]],
      ['Float32', 'toFloat32(number)+0.5', [0.5,1.5]],
      ['Decimal(9, 2)', 'toDecimal32(number,2)', [0n,100n]],
      ['Nullable(UInt8)', "CAST(if(number=0,NULL,number),'Nullable(UInt8)')", [null,1]],
    ]) {
      const ref = spawnSync(binary, ['local', '--query',
        `SELECT ${name}State(['a'],[CAST(${expression},'${type}')]) FROM numbers(2) FORMAT RowBinary`], { timeout: 60000 });
      assert.equal(ref.status, 0, ref.stderr.toString());
      const state = aggregateFunctionStateForRows(aggregateFunctionDataType(name, ['Array(String)', `Array(${type})`]),
        values.map((value) => [['a'],[value]]));
      assert.deepEqual(Buffer.from(state), ref.stdout, `${name} ${type}`);
    }
  }
});

test('Map aggregates support SQL and state combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'map-aggregate-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute("SELECT sumMap(map(toString(number%2),toUInt8(number))) AS a, " +
      "maxMapIf(map('x',toUInt8(number)),number%2=0) AS b, " +
      "toTypeName(sumMap(map('x',toUInt8(number)))) AS t FROM numbers(4)");
    assert.deepEqual(result.rows[0].a, [['0',2n],['1',4n]]);
    assert.deepEqual(result.rows[0].b, [['x',2]]);
    assert.equal(result.rows[0].t, 'Map(String, UInt64)');
    const merged = await engine.execute("SELECT sumMapMerge(s) AS a FROM " +
      "(SELECT sumMapState(map('x',toUInt8(number))) AS s FROM numbers(4) GROUP BY number%2)");
    assert.deepEqual(merged.rows[0].a, [['x',6n]]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Map aggregate states match ClickHouse for a single key', { skip: !binary }, () => {
  for (const name of ['sumMap', 'minMap', 'maxMap', 'avgMap', 'sumWithOverflowMap']) {
    const ref = spawnSync(binary, ['local', '--query',
      `SELECT ${name}State(map('x',toUInt8(number))) FROM numbers(4) FORMAT RowBinary`], { timeout: 60000 });
    assert.equal(ref.status, 0, ref.stderr.toString());
    const type = aggregateFunctionDataType(name, ['Map(String, UInt8)']);
    const state = aggregateFunctionStateForRows(type, [0,1,2,3].map((n) => [[['x',n]]]));
    assert.deepEqual(Buffer.from(state), ref.stdout, name);
  }
});

test('Map extrema preserve wide integers and fixed-width values', { skip: !binary }, () => {
  for (const [type, expression, values] of [
    ['UInt64', 'toUInt64(9007199254740992)+number', [9007199254740992n,9007199254740993n]],
    ['UUID', "toUUID(if(number=0,'00112233-4455-6677-8899-aabbccddeeff','00112233-4455-6677-8899-aabbccddee00'))",
      [normalizeAddressValue('UUID','00112233-4455-6677-8899-aabbccddeeff'),
        normalizeAddressValue('UUID','00112233-4455-6677-8899-aabbccddee00')]],
    ['IPv4', "toIPv4(if(number=0,'1.2.3.4','1.2.3.5'))", [0xffff01020304n,0xffff01020305n]],
    ['IPv6', "toIPv6(if(number=0,'2001:db8::1','2001:db8::2'))", [0x20010db8000000000000000000000001n,0x20010db8000000000000000000000002n]],
    ['FixedString(5)', "toFixedString(if(number=0,'abc','abd'),5)", [Buffer.from('abc\0\0'),Buffer.from('abd\0\0')]],
    ['Nullable(UInt8)', "CAST(NULL,'Nullable(UInt8)')", [null,null]],
  ]) {
    for (const name of ['minMap','maxMap']) {
      const ref = spawnSync(binary, ['local', '--query',
        `SELECT ${name}State(map('x',${expression})) FROM numbers(2) FORMAT RowBinary`], { timeout: 60000 });
      assert.equal(ref.status, 0, ref.stderr.toString());
      const state = aggregateFunctionStateForRows(aggregateFunctionDataType(name, [`Map(String, ${type})`]),
        values.map((value) => [[['x',value]]]));
      assert.deepEqual(Buffer.from(state), ref.stdout, `${name} ${type}`);
    }
  }
});

test('Map aggregate keys use ClickHouse state encoding', { skip: !binary }, () => {
  for (const [type, expression, key] of [
    ['UUID', "toUUID('00112233-4455-6677-8899-aabbccddeeff')",
      normalizeAddressValue('UUID','00112233-4455-6677-8899-aabbccddeeff')],
    ['IPv4', "toIPv4('1.2.3.4')", 0xffff01020304n],
    ['IPv6', "toIPv6('2001:db8::1')", 0x20010db8000000000000000000000001n],
    ['FixedString(3)', "toFixedString('abc',3)", Buffer.from('abc')],
    ['Float64', 'toFloat64(1.5)', 1.5],
    ['Decimal(9, 2)', 'toDecimal32(1,2)', 100n],
  ]) {
    const ref = spawnSync(binary, ['local', '--query',
      `SELECT sumMapState(map(${expression},toUInt8(2))) FORMAT RowBinary`], { timeout: 60000 });
    assert.equal(ref.status, 0, ref.stderr.toString());
    const aggregate = aggregateFunctionDataType('sumMap', [`Map(${type}, UInt8)`]);
    const state = aggregateFunctionStateForRows(aggregate, [[[[key,2]]]]);
    assert.deepEqual(Buffer.from(state), ref.stdout, type);
    assert.deepEqual(finalizeAggregateFunctionState(aggregate, state), [[key,2n]], type);
  }
});

test('Map aggregate keys coalesce NaN and signed zero', () => {
  const type = aggregateFunctionDataType('sumMap', ['Map(Float64, UInt8)']);
  const state = aggregateFunctionStateForRows(type, [[[[NaN,2],[NaN,3],[-0,4],[0,5]]]]);
  const result = finalizeAggregateFunctionState(type, state);
  assert.equal(result.length, 2);
  assert.equal(result[0][1], 9n);
  assert.ok(Number.isNaN(result[1][0]));
  assert.equal(result[1][1], 5n);
});

test('Map aggregate states exchange over RowBinary and Native', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'map-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(sumMap, Map(String, UInt8)), ' +
      'b AggregateFunction(1, sumMap, Array(String), Array(UInt8))) ENGINE = MergeTree ORDER BY id');
    const ref = spawnSync(binary, ['local', '--query',
      "SELECT sumMapState(map('x',toUInt8(number))),sumMapState(['x'],[toUInt8(number)]) " +
      'FROM numbers(4) FORMAT RowBinary'],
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
    const result = await run('SELECT sumMapMerge(a),sumMapMerge(b) FROM states');
    assert.equal(result.stdout.toString(), "{'x':12}\t(['x'],[12])\n");
  } finally {
    if (server !== undefined) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
