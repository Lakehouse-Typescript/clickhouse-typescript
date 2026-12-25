import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

// The expected values come from ClickHouse 26.10.2.103.
test('kqlBinAt', () => checkAnswers({
  'kqlBinAt(6.5, 2.5, 7)': 'Nullable(Float64)\t4.5',
  'kqlBinAt(toDecimal32(4.55, 2), toDecimal32(0.5, 1), toDecimal32(0.1, 1))': 'Nullable(Decimal(9, 3))\t4.1',
  'kqlBinAt(NULL, 1, 2)': 'Nullable(Nothing)\t\\N',
  'kqlBinAt(toUInt8(200), toUInt8(100), toUInt8(250))': 'Int64\t150',
  'kqlBinAt(toUInt8(7),toInt8(3),toUInt8(2))': 'Nullable(Int64)\t5',
  'kqlBinAt(toUInt8(7),toDecimal64(2.25,4),toUInt8(2))': 'Nullable(Decimal(18, 8))\t6.5',
  'kqlBinAt(toInt8(-7),toUInt128(3),toUInt8(2))': 'Int128\t-7',
  'kqlBinAt(toInt8(-7),toDecimal32(2.25,2),toUInt8(2))': 'Nullable(Decimal(9, 4))\t-7',
  'kqlBinAt(toFloat32(-7.25),toUInt8(3),toUInt8(2))': 'Float64\t-10',
  'kqlBinAt(toFloat32(-7.25),true,toUInt8(2))': 'Float64\t-8',
  'kqlBinAt(toDecimal32(-7.25,2),toUInt8(3),toUInt8(2))': 'Decimal(9, 2)\t-10',
  'kqlBinAt(toDecimal64(7.25,4),toUInt8(3),toUInt8(2))': 'Decimal(18, 4)\t5',
  'kqlBinAt(toDecimal64(7.25,4),true,toUInt8(2))': 'Decimal(18, 4)\t7',
  'kqlBinAt(true,toFloat32(1.5),toUInt8(2))': 'Nullable(Float64)\t0.5',
}));

test('kqlBin', () => checkAnswers({
  'kqlBin(4.5, 1)': 'Float64\t4',
  'kqlBin(toInt128(-7), 2)': 'Int128\t-8',
  'kqlBin(NULL, 1)': 'Nullable(Nothing)\t\\N',
  'kqlBin(toNullable(5), 2)': 'Nullable(UInt16)\t4',
  'kqlBin(0.3, 0.1)': 'Nullable(Float64)\t0.2',
  'kqlBin(toInt64(-5), toUInt64(18446744073709551615))': 'Int64\t-4',
  'kqlBin(materialize(toDecimal32(7.25,2)), toDecimal32(-1,2))': 'Nullable(Decimal(9, 4))\t\\N',
  'kqlBin(materialize(-0.), 1)': 'Float64\t-0',
  'SELECT kqlBin(number, 2), kqlBin(-toInt32(number), 3), kqlBin(number/3, 0.5) from numbers(8)':
    '0\t0\t0 | 0\t-3\t0 | 2\t-3\t0.5 | 2\t-3\t1 | 4\t-6\t1 | 4\t-6\t1.5 | 6\t-6\t2 | 6\t-9\t2',
  'kqlBin(toUInt8(7),toUInt128(3))': 'UInt128\t6',
  'kqlBin(toUInt128(7),toInt8(3))': 'Nullable(Int128)\t6',
  'kqlBin(toInt8(-7),toDecimal32(2.25,2))': 'Nullable(Decimal(9, 4))\t-9',
  'kqlBin(toFloat32(-7.25),toInt32(-3))': 'Nullable(Float64)\t\\N',
  'kqlBin(toDecimal64(7.25,4),toInt32(-3))': 'Nullable(Decimal(18, 4))\t\\N',
}));

test('kqlDivide', () => checkAnswers({
  'kqlDivide(5, 2)': 'UInt8\t2',
  'kqlDivide(NULL, 2)': 'Nullable(Nothing)\t\\N',
  'kqlDivide(true, 2)': 'UInt8\t0',
  'kqlDivide(toNullable(5), 2)': 'Nullable(UInt8)\t2',
  'kqlDivide(toLowCardinality(5), 2)': 'LowCardinality(Float64)\t2.5',
  'SELECT kqlDivide(number, 2), kqlMultiply(number, 1.5) from numbers(3)': '0\t0 | 0\t1.5 | 1\t3',
  'kqlDivide(toUInt8(7),toDecimal64(2.25,4))': 'Decimal(18, 4)\t3.1111',
  'kqlDivide(toUInt32(7),toUInt8(3))': 'UInt32\t2',
  'kqlDivide(toUInt64(7),true)': 'UInt64\t7',
  'kqlDivide(toInt8(-7),toDecimal32(2.25,2))': 'Decimal(9, 2)\t-3.11',
  'kqlDivide(toInt256(-7),toInt32(-3))': 'Int256\t2',
  'kqlDivide(toFloat32(-7.25),toDecimal32(2.25,2))': 'Float64\t-3.2222222222222223',
  'kqlDivide(toDecimal32(-7.25,2),toInt32(-3))': 'Decimal(9, 2)\t2.41',
  'kqlDivide(toDecimal64(7.25,4),true)': 'Decimal(18, 4)\t7.25',
}));

test('kqlMultiply', () => checkAnswers({
  'kqlMultiply(2, 3)': 'UInt16\t6',
  'kqlMultiply(NULL, 2)': 'Nullable(Nothing)\t\\N',
  'kqlMultiply(toLowCardinality(5), 2)': 'LowCardinality(UInt16)\t10',
  'kqlMultiply(toUInt8(7),toUInt16(3))': 'UInt32\t21',
  'kqlMultiply(toUInt8(7),toInt256(3))': 'Int256\t21',
  'kqlMultiply(toUInt8(7),true)': 'UInt16\t7',
  'kqlMultiply(toUInt128(7),true)': 'UInt128\t7',
  'kqlMultiply(toInt8(-7),2.5)': 'Float64\t-17.5',
  'kqlMultiply(toInt256(-7),true)': 'Int256\t-7',
  'kqlMultiply(toFloat32(-7.25),true)': 'Float64\t-7.25',
  'kqlMultiply(toDecimal32(-7.25,2),toUInt8(3))': 'Decimal(9, 2)\t-21.75',
  'kqlMultiply(toDecimal64(7.25,4),toInt32(-3))': 'Decimal(18, 4)\t-21.75',
  'kqlMultiply(true,toUInt16(3))': 'UInt32\t3',
  'kqlMultiply(true,toInt256(3))': 'Int256\t3',
}));

test('kqlParameterCast', () => checkAnswers({
  "kqlParameterCast(toFixedString('ab',3), 'string', 'p')": 'String\tab',
  "kqlParameterCast(materialize(toLowCardinality(5)), 'long', 'p')": 'Int64\t5',
  "kqlParameterCast(materialize(toLowCardinality(5)), 'real', 'p')": 'Float64\t5',
  "kqlParameterCast(toDate32('1950-01-01'), 'datetime', 'p')": "DateTime64(7, \\'UTC\\')\t1950-01-01 00:00:00.0000000",
  "kqlParameterCast(toDateTime64('2020-01-01 00:00:00.123456789',9,'Asia/Tokyo'), 'datetime', 'p')":
    "DateTime64(7, \\'UTC\\')\t2019-12-31 15:00:00.1234567",
  "kqlParameterCast(toDateTime('2020-01-01 00:00:00','Asia/Tokyo'), 'datetime', 'p')":
    "DateTime64(7, \\'UTC\\')\t2019-12-31 15:00:00.0000000",
  "kqlParameterCast(toDateTime('2020-01-01 00:00:00'), 'datetime', 'p')": "DateTime64(7, \\'UTC\\')\t2019-12-31 23:00:00.0000000",
  "kqlParameterCast(toDateTime64('2299-01-01 00:00:00',0,'UTC'), 'datetime', 'p')":
    "DateTime64(7, \\'UTC\\')\t2299-01-01 00:00:00.0000000",
  "kqlParameterCast(toFloat32(0.1), 'real', 'p')": 'Float64\t0.10000000149011612',
  "kqlParameterCast(9007199254740992, 'real', 'p')": 'Float64\t9007199254740992',
  "kqlParameterCast(toInt64(-9223372036854775808), 'decimal', 'p')": 'Decimal(38, 20)\t985098970773378095.90123822295304634368',
  "kqlParameterCast(toUInt8(2), 'bool', 'p')": 'Bool\ttrue',
  "kqlParameterCast(NULL::Nullable(Int64), 'long', 'p')": 'Nullable(Int64)\t\\N',
  "SELECT kqlParameterCast(if(number=1,NULL,number), 'long', 'a') from numbers(2)": '0 | \\N',
}));

test('kqlRangeCount', () => checkAnswers({
  'kqlRangeCount(1, 10, 2)': 'UInt64\t5',
  'kqlRangeCount(10, 1, 2)': 'UInt64\t0',
  'kqlRangeCount(1, 7., 2)': 'UInt64\t4',
  'kqlRangeCount(0.1, 0.3, 0.1)': 'UInt64\t2',
  'kqlRangeCount(toDecimal32(0.1,1), toDecimal32(0.3,1), toDecimal32(0.1,1))': 'UInt64\t3',
  'kqlRangeCount(1, 7, toLowCardinality(2))': 'LowCardinality(UInt64)\t4',
  'kqlRangeCount(0, 18446744073709551614, 1)': 'UInt64\t18446744073709551615',
  'kqlRangeCount(0, 1e18, 1)': 'UInt64\t1000000000000000001',
  'kqlRangeCount(0, 1e19, 1)': 'UInt64\t10000000000000000001',
  'kqlRangeCount(0, 9.3e18, 1)': 'UInt64\t9300000000000000001',
  'kqlRangeCount(0, toUInt64(9223372036854775807), 1)': 'UInt64\t9223372036854775808',
  'kqlRangeCount(0, toUInt64(9223372036854775806), 1)': 'UInt64\t9223372036854775807',
  'kqlRangeCount(0, toUInt64(4294967296000), 1)': 'UInt64\t4294967296001',
  'kqlRangeCount(toLowCardinality(1), 2, 1)': 'LowCardinality(UInt64)\t2',
}));

test('kqlToTimespan', () => checkAnswers({
  "kqlToTimespan('1h')": 'Nullable(IntervalNanosecond)\t\\N',
  "kqlToTimespan('1.02:03:04.5')": 'Nullable(IntervalNanosecond)\t93784500000000',
  'kqlToTimespan(1.5)': 'IntervalNanosecond\t129600000000000',
  "kqlToTimespan('-1.00:01:00')": 'Nullable(IntervalNanosecond)\t-86460000000000',
  "kqlToTimespan('24:00:00')": 'Nullable(IntervalNanosecond)\t86400000000000',
  "kqlToTimespan('1.00:00:00.1')": 'Nullable(IntervalNanosecond)\t86400100000000',
  "kqlToTimespan('106751.23:47:16.8547758')": 'Nullable(IntervalNanosecond)\t9223372036854775800',
  "kqlToTimespan('001:01:00')": 'Nullable(IntervalNanosecond)\t3660000000000',
  'kqlToTimespan(-1)': 'IntervalNanosecond\t-86400000000000',
  'kqlToTimespan(0.1)': 'IntervalNanosecond\t8640000000000',
  'kqlToTimespan(toFloat32(0.1))': 'IntervalNanosecond\t8640000128746',
  "kqlToTimespan('5.24:00:00')": 'Nullable(IntervalNanosecond)\t518400000000000',
  "kqlToTimespan('00:00:9223372036')": 'Nullable(IntervalNanosecond)\t9223372036000000000',
  'kqlToTimespan(106751.99)': 'IntervalNanosecond\t9223371936000000452',
}));

test('kql-functions errors', () => checkErrors({
  'kqlBinAt(7, 0, 1)': ['ILLEGAL_DIVISION', 'Division by zero'],
  'kqlBinAt(1,2)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function kqlBinAt doesn't match: passed 2, should be 3"],
  "kqlBinAt('a',1,2)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Function kqlBinAt expects a number rounded by a number from a number, a timespan rounded by a timespan from a timespan,'],
  'kqlBin(7, 0)': ['ILLEGAL_DIVISION', 'Division by zero'],
  "kqlBin(toDateTime('2020-01-01 12:34:56', 'UTC'), 3600)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Function kqlBin rounds a datetime by a timespan, but the second argument has type UInt16'],
  "kqlBin('a', 1)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Function kqlBin expects a number rounded by a number, a timespan rounded by a timespan, or a datetime rounded by a'],
  "kqlDateTimeBinAt(toDateTime('2020-01-01 12:34:56', 'UTC'), 3600, toDateTime('2019-12-30 00:00:00','UTC'))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Function kqlDateTimeBinAt expects a datetime, a timespan and a datetime'],
  'kqlDateTimeBinAt(1)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function kqlDateTimeBinAt doesn't match: passed 1, should be 3"],
  'kqlDivide(5, 0)': ['ILLEGAL_DIVISION', 'Division by zero'],
  "kqlDivide('a', 2)": ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal types String and UInt8 of arguments of function divide'],
  'kqlDivide(toDateTime(1), 2)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal types DateTime and UInt8 of arguments of function divide'],
  "kqlMultiply('a', 2)": ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal types String and UInt8 of arguments of function multiply'],
  'kqlMultiply(1)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function kqlMultiply doesn't match: passed 1, should be 2"],
  'kqlMultiply(toDate(1), 2)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal types Date and UInt8 of arguments of function multiply'],
  "kqlParameterCast(1, 'long')":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function kqlParameterCast doesn't match: passed 2, should be 3"],
  'kqlParameterCast(1)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function kqlParameterCast doesn't match: passed 1, should be 3"],
  "kqlParameterCast(1, 'long', 1)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Function kqlParameterCast requires a constant string as the parameter description'],
  'kqlRangeCount(1, 10, 0)': ['BAD_ARGUMENTS', "The step of a 'range' must not be zero"],
  'kqlRangeCount(1,2)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function kqlRangeCount doesn't match: passed 2, should be 3"],
  "kqlRangeCount('a','b',1)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A 'range' goes from a number by a number, from a datetime by a timespan, or from a timespan by a timespan, but the"],
  'kqlToTimespan(1e10)': ['BAD_ARGUMENTS', 'Function kqlToTimespan result does not fit a timespan'],
  'kqlToTimespan(toDate(1))':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Function kqlToTimespan converts a timespan, a number of days or a string, but the argument has type Date'],
  'kqlToTimespan([1])':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Function kqlToTimespan converts a timespan, a number of days or a string, but the argument has type Array(UInt8)'],
}));
