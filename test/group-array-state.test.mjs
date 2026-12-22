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
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { normalizeValue } from '../dist/storage/types.js';

const fixtures = [
  ['Array(String)', ['a', 'b'], "['a','b']", '011c02000000000000000200000000000000610002000000000000006200'],
  ['Tuple(UInt8, String)', [1, 'abc'], "tuple(toUInt8(1),'abc')", '010d01040000000000000061626300'],
  ['Tuple(Nullable(UInt8), Array(UInt16))', [null, [2]],
    'tuple(CAST(NULL AS Nullable(UInt8)),[toUInt16(2)])', '010b0101000000000000000200'],
  ['Map(String, UInt8)', [['a', 1]], "map('a',toUInt8(1))", '011301000000000000000200000000000000610001'],
  ['FixedString(4)', 'abc', "toFixedString('abc',4)", '010461626300'],
  ['UUID', '00000000-0000-0000-0000-000000000001', "toUUID('00000000-0000-0000-0000-000000000001')",
    '011000000000000000000100000000000000'],
  ['IPv4', '1.2.3.4', "toIPv4('1.2.3.4')", '0104030201'],
  ['IPv6', '2001:db8::1', "toIPv6('2001:db8::1')", '011020010db8000000000000000000000001'],
  ['Date32', '2020-01-01', "toDate32('2020-01-01')", '010456470000'],
  ['Decimal(5, 2)', '1', 'toDecimal32(1,2)', '010464000000'],
  ["Enum16('a' = 2)", 'a', "CAST(2,'Enum16(\\'a\\'=2)')", '010200'],
  ['UInt8', 1, 'toUInt8(1)', '0101'],
  ['Bool', true, 'true', '0101'],
];

test('array aggregate states use ClickHouse element serialization', () => {
  for (const [type, value, , hex] of fixtures) {
    const normalized = normalizeValue(type, value);
    for (const name of ['groupArray', 'groupUniqArray']) {
      const stateType = aggregateFunctionDataType(name, [type]);
      const state = aggregateFunctionStateForRows(stateType, [[normalized]]);
      assert.equal(Buffer.from(state).toString('hex'), hex, `${name} ${type}`);
      assert.deepEqual(finalizeAggregateFunctionState(stateType, Buffer.from(hex, 'hex')), [normalized]);
      const merged = mergeAggregateFunctionStates(stateType, Buffer.from(hex, 'hex'), state);
      assert.deepEqual(finalizeAggregateFunctionState(stateType, merged), name === 'groupArray'
        ? [normalized, normalized] : [normalized]);
    }
  }
});

test('groupUniqArray preserves floating point bits and nested nullable values', () => {
  const floats = aggregateFunctionDataType('groupUniqArray', ['Float64']);
  const state = aggregateFunctionStateForRows(floats, [[0], [-0], [NaN], [NaN]]);
  assert.equal(finalizeAggregateFunctionState(floats, state).length, 3);
  const nested = aggregateFunctionDataType('groupUniqArrayIf', ['Array(Nullable(String))', 'UInt8']);
  const values = ['é', null, 'a\0b'];
  const nestedState = aggregateFunctionStateForRows(nested, [[values, 1], [values, 1], [['x'], 0]]);
  assert.deepEqual(finalizeAggregateFunctionState(nested, nestedState), [values]);
  assert.deepEqual(finalizeAggregateFunctionState(nested, mergeAggregateFunctionStates(nested, nestedState, nestedState)), [values]);
});

test('array aggregate bytes agree with the ClickHouse reference', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, () => {
  const expressions = fixtures.flatMap(([, , expression]) =>
    ['groupArray', 'groupUniqArray'].map((name) => `${name}State(${expression})`));
  const result = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--query', `SELECT ${expressions.join(', ')} FORMAT RowBinary`,
  ], { timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(result.stdout.toString('hex'), fixtures.map(([, , , hex]) => hex + hex).join(''));
});

test('nested array aggregate states merge in ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, () => {
  for (const name of ['groupArray', 'groupUniqArray']) {
    const type = aggregateFunctionDataType(name, ['Tuple(UInt8, String)']);
    const local = aggregateFunctionStateForRows(type, [[[1, 'a']], [[2, 'b']]]);
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--query', `SELECT ${name}State(tuple(toUInt8(1),'a')) FORMAT RowBinary`,
    ], { timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    const merged = mergeAggregateFunctionStates(type, local, reference.stdout);
    assert.equal(finalizeAggregateFunctionState(type, merged).length, name === 'groupArray' ? 3 : 2);
    const result = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--structure', `s ${type}`, '--input-format', 'RowBinary', '--query', `SELECT length(${name}Merge(s)) FROM table`,
    ], { input: Buffer.from(merged), timeout: 60_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.toString());
    assert.equal(result.stdout.toString().trim(), name === 'groupArray' ? '3' : '2');
  }
});

test('nested array states exchange with the ClickHouse native client', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-array-states-'));
  let server;
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(groupArray, Tuple(UInt8, String)), ' +
      'u AggregateFunction(groupUniqArray, Array(Nullable(String)))) ENGINE = MergeTree ORDER BY id');
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--query', "SELECT groupArrayState(tuple(toUInt8(1),'abc')), " +
        "groupUniqArrayState([toNullable('a'),CAST(NULL AS Nullable(String))]) FORMAT RowBinary",
    ], { timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'client', '--host', '127.0.0.1', '--port', String(port), '--query', query,
      ], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([1]), reference.stdout]));
    const result = await run('SELECT length(groupArrayMerge(a)),length(groupUniqArrayMerge(u)) FROM states');
    assert.equal(result.stdout.toString(), '1\t1\n');
    const bytes = await run('SELECT a,u FROM states FORMAT RowBinary');
    assert.deepEqual(bytes.stdout, reference.stdout);
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
