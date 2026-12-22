import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates,
} from '../dist/index.js';
import { normalizeValue } from '../dist/storage/types.js';

const fixtures = [
  [['UInt8', 'String'], [1, 'abc'], "toUInt8(1),'abc'", '017d10797dc6c26012abcfd66a7ed2bc5c'],
  [['Tuple(UInt8, String)'], [[1, 'abc']], "tuple(toUInt8(1),'abc')", '017d10797dc6c26012abcfd66a7ed2bc5c'],
  [['UInt8', 'UInt16'], [1, 2], 'toUInt8(1),toUInt16(2)', '01474c0bcd2912fe34aaa4ce66983d40b5'],
  [['String', 'String'], ['abc', 'def'], "'abc','def'", '01cd2026d72d259a8547205ee880cb2d70'],
  [['Decimal(5, 2)'], ['1'], 'toDecimal32(1,2)', '016863666865d2a504be8d583ed71de943'],
  [['FixedString(4)'], ['abc'], "toFixedString('abc',4)", '01397e4e3338ed6b703b343a5135177c45'],
  [['UUID'], ['00000000-0000-0000-0000-000000000001'], "toUUID('00000000-0000-0000-0000-000000000001')", '0100000000000000000100000000000000'],
  [['IPv4'], ['1.2.3.4'], "toIPv4('1.2.3.4')", '0104030201'],
  [['IPv6'], ['2001:db8::1'], "toIPv6('2001:db8::1')", '0183b8f213a2f5fccccd638fff6b91ff98'],
  [['DateTime64(3)'], ['2020-01-01 00:00:00'], "toDateTime64('2020-01-01 00:00:00',3)", '011da2b62b75cd760e678a8257088fd9c0'],
  [['Array(UInt8)'], [[1, 2]], '[toUInt8(1),toUInt8(2)]', '01357ea3e1d512377564c923cadf9ee00a'],
  [['Tuple(Nullable(UInt8), UInt8)'], [[1, 2]], 'tuple(toNullable(toUInt8(1)),toUInt8(2))', '01cd47f43f3af8812024988b31a55f8e48'],
  [['Map(String, UInt8)'], [[['a', 1]]], "map('a',toUInt8(1))", '011baf06d94e5ab90b4e30a61ad180c6fe'],
  [['Nullable(UInt8)', 'UInt8'], [1, 2], 'toNullable(toUInt8(1)),toUInt8(2)', '0101e0301c713699b80aefacb8912a8dc10c'],
  [['UUID', 'UInt8'], ['00000000-0000-0000-0000-000000000001', 2], "toUUID('00000000-0000-0000-0000-000000000001'),toUInt8(2)", '0190df1c39228b3e72ab614a473e397484'],
];

test('uniqExact states match ClickHouse keys for scalar and nested arguments', () => {
  for (const [types, values, , hex] of fixtures) {
    const type = aggregateFunctionDataType('uniqExact', types);
    const row = values.map((value, index) => normalizeValue(types[index], value));
    const state = aggregateFunctionStateForRows(type, [row, row]);
    assert.equal(Buffer.from(state).toString('hex'), hex, types.join(', '));
    assert.equal(finalizeAggregateFunctionState(type, state), 1);
    assert.deepEqual(Buffer.from(mergeAggregateFunctionStates(type, Buffer.from(hex, 'hex'), state)), Buffer.from(state));
  }
});

test('uniqExact merges hashed keys and preserves floating point bits', () => {
  const type = aggregateFunctionDataType('uniqExact', ['UInt8', 'String']);
  const first = Buffer.from('017d10797dc6c26012abcfd66a7ed2bc5c', 'hex');
  const second = aggregateFunctionStateForRows(type, [[2, 'abc'], [1, 'abc']]);
  const merged = mergeAggregateFunctionStates(type, first, second);
  assert.equal(finalizeAggregateFunctionState(type, merged), 2);
  assert.equal(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, merged, first)), 2);
  const floats = aggregateFunctionDataType('uniqExact', ['Float64']);
  const state = aggregateFunctionStateForRows(floats, [[0], [-0], [NaN], [NaN]]);
  assert.equal(finalizeAggregateFunctionState(floats, state), 3);
  assert.equal(finalizeAggregateFunctionState(floats, mergeAggregateFunctionStates(floats, state, state)), 3);
  const integers = aggregateFunctionDataType('uniqExact', ['UInt8']);
  assert.equal(finalizeAggregateFunctionState(integers, Buffer.from('020101', 'hex')), 1);
});

test('conditional uniqExact states filter rows before hashing', () => {
  const type = aggregateFunctionDataType('uniqExactIf', ['UInt8', 'String', 'UInt8']);
  const state = aggregateFunctionStateForRows(type, [[1, 'abc', 1], [2, 'abc', 0], [1, 'abc', 1]]);
  assert.equal(Buffer.from(state).toString('hex'), fixtures[0][3]);
  assert.equal(finalizeAggregateFunctionState(type, state), 1);
  assert.equal(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, state, state)), 1);
});

test('uniqExact keys agree with the ClickHouse reference', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, () => {
  const expressions = fixtures.map(([, , expression]) => `uniqExactState(${expression})`);
  const result = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--query', `SELECT ${expressions.join(', ')} FORMAT RowBinary`,
  ], { timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(result.stdout.toString('hex'), fixtures.map((fixture) => fixture[3]).join(''));
});

test('uniqExact states can be merged in both directions with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  const type = aggregateFunctionDataType('uniqExact', ['UInt8', 'String']);
  const reference = spawnSync(binary, [
    'local', '--query', "SELECT uniqExactState(toUInt8(number%3),toString(number%2)) FROM numbers(6) FORMAT RowBinary",
  ], { timeout: 60_000 });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr.toString());
  const local = aggregateFunctionStateForRows(type, [[1, '1'], [3, '3']]);
  const merged = mergeAggregateFunctionStates(type, reference.stdout, local);
  assert.equal(finalizeAggregateFunctionState(type, merged), 7);
  const result = spawnSync(binary, [
    'local', '--structure', `s ${type}`, '--input-format', 'RowBinary',
    '--query', 'SELECT uniqExactMerge(s) FROM table',
  ], { input: Buffer.from(merged), timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(result.stdout.toString().trim(), '7');
});
