import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

test('dates and times are built from decimal digits', () => checkAnswers({
  'YYYYMMDDToDate(20230911)': 'Date\t2023-09-11',
  'YYYYMMDDToDate(20230911.9)': 'Date\t2023-09-12',
  'YYYYMMDDToDate(20230230)': 'Date\t2023-03-02',
  'YYYYMMDDToDate(19691231)': 'Date\t1970-01-01',
  'YYYYMMDDToDate(-1)': 'Date\t1970-01-01',
  'YYYYMMDDToDate(toNullable(20230911))': 'Nullable(Date)\t2023-09-11',
  'YYYYMMDDToDate(NULL)': 'Nullable(Nothing)\t\\N',
  'YYYYMMDDToDate(toLowCardinality(20230911))': 'LowCardinality(Date)\t2023-09-11',
  'YYYYMMDDToDate(materialize(20230911))': 'Date\t2023-09-11',
  'YYYYMMDDToDate32(20230911)': 'Date32\t2023-09-11',
  'YYYYMMDDToDate32(19000101)': 'Date32\t1900-01-01',
  'YYYYMMDDToDate32(22991231)': 'Date32\t2299-12-31',
  'YYYYMMDDToDate32(18991231)': 'Date32\t1899-12-31',
  "YYYYMMDDhhmmssToDateTime(20230911131415, 'UTC')": "DateTime(\\'UTC\\')\t2023-09-11 13:14:15",
  "YYYYMMDDhhmmssToDateTime(20230911131415.9, 'UTC')": "DateTime(\\'UTC\\')\t2023-09-11 13:14:16",
  "YYYYMMDDhhmmssToDateTime(20230911256199, 'UTC')": "DateTime(\\'UTC\\')\t2023-09-12 02:02:39",
  "YYYYMMDDhhmmssToDateTime(22600911131415, 'UTC')": "DateTime(\\'UTC\\')\t2106-02-07 06:28:15",
  "YYYYMMDDhhmmssToDateTime(20230326023000, 'Europe/Berlin')": "DateTime(\\'Europe/Berlin\\')\t2023-03-26 01:30:00",
  "YYYYMMDDhhmmssToDateTime64(20230911131415, 3, 'Asia/Istanbul')":
    "DateTime64(3, \\'Asia/Istanbul\\')\t2023-09-11 13:14:15.000",
  "YYYYMMDDhhmmssToDateTime64(toDecimal64('20230911131415.12', 2), 3, 'UTC')":
    "DateTime64(3, \\'UTC\\')\t2023-09-11 13:14:15.121",
  "YYYYMMDDhhmmssToDateTime64(18000911131415, 3, 'UTC')": "DateTime64(3, \\'UTC\\')\t1900-01-01 00:00:00.000",
  "YYYYMMDDhhmmssToDateTime64(20230911131415, 0, 'UTC')": "DateTime64(0, \\'UTC\\')\t2023-09-11 13:14:15",
  "toYYYYMMDDhhmmss(toDateTime('2023-09-11 13:14:15', 'UTC'))": 'UInt64\t20230911131415',
  "toYYYYMMDDhhmmss(toDateTime('2023-09-11 13:14:15', 'UTC'), 'Asia/Tokyo')": 'UInt64\t20230911221415',
  "toYYYYMMDDhhmmss(toDate('2023-09-11'))": 'UInt64\t20230911000000',
  "toYYYYMMDDhhmmss(toDate32('1950-02-03'))": 'UInt64\t19500203000000',
  "toYYYYMMDDhhmmss(toDateTime64('1950-02-03 04:05:06.789', 3, 'UTC'))": 'UInt64\t19500203040506',
  "SELECT DATE('2023-01-01 10:00:00'), DATE(19000), DATE(NULL), toTypeName(DATE('2023-01-01'))":
    '2023-01-01\t2022-01-08\t\\N\tDate',
}));

test('date construction errors', () => checkErrors({
  'YYYYMMDDToDate32(nan)': ['BAD_ARGUMENTS', 'Argument for function YYYYMMDDToDate32 must be finite'],
  'YYYYMMDDToDate()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "An incorrect number of arguments was specified for function 'YYYYMMDDToDate'. Expected 1 argument, got 0"],
  "YYYYMMDDToDate('20230911')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'YYYYMMDD' to function 'YYYYMMDDToDate'. Expected:"],
  "YYYYMMDDToDate(toDate('2020-01-01'))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'YYYYMMDD' to function 'YYYYMMDDToDate'. Expected:"],
  'YYYYMMDDhhmmssToDateTime(20230911131415, 5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'timezone' to function 'YYYYMMDDhhmmssToDateTime'."],
  "YYYYMMDDhhmmssToDateTime(20230911131415, 'Nowhere/City')":
    ['BAD_ARGUMENTS', 'Time zone Nowhere/City is not supported. Use a name from `system.time_zones`, or a fixed UTC offset spelled'],
  'YYYYMMDDhhmmssToDateTime64(20230911131415, 10)':
    ['ARGUMENT_OUT_OF_BOUND', "Argument 'precision' for function YYYYMMDDhhmmssToDateTime64 must be in range [0, 9]"],
  "toYYYYMMDDhhmmss('2020-01-01')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of argument of function toYYYYMMDDhhmmss. Should be Date, Date32, DateTime or DateTime64'],
  'toYYYYMMDDhhmmss()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function toYYYYMMDDhhmmss doesn't match: passed 0, should be 1 or 2"],
}));

test('parts of a date have names', () => checkAnswers({
  "dateName('year', toDateTime('2021-04-14 11:22:33', 'UTC'))": 'String\t2021',
  "dateName('quarter', toDate('2021-04-14'))": 'String\t2',
  "dateName('month', toDate('2021-04-14'))": 'String\tApril',
  "dateName('dayofyear', toDate('2021-04-14'))": 'String\t104',
  "dateName('day', toDate32('1921-04-14'))": 'String\t14',
  "dateName('week', toDate('2021-04-14'))": 'String\t15',
  "dateName('weekday', toDate('2021-04-14'))": 'String\tWednesday',
  "dateName('hour', toDateTime64('2021-04-14 11:22:33.5', 1, 'UTC'))": 'String\t11',
  "dateName('minute', toDateTime('2021-04-14 11:22:33', 'UTC'))": 'String\t22',
  "dateName('second', toDateTime('2021-04-14 11:22:33', 'UTC'))": 'String\t33',
  "dateName('hour', toDateTime('2021-04-14 11:22:33', 'UTC'), 'Asia/Kolkata')": 'String\t16',
  "dateName('month', NULL)": 'Nullable(Nothing)\t\\N',
  "monthName(toDate('2021-04-14'))": 'String\tApril',
  "monthName(toDateTime64('1921-12-14 11:22:33.5', 1, 'UTC'))": 'String\tDecember',
  "SELECT monthName(toDate('2021-01-31') + number * 28) FROM numbers(12)":
    'January | February | March | April | May | June | July | August | September | October | November | December',
}));

test('date part errors', () => checkErrors({
  "dateName('hh', toDate('2021-04-14'))": ['BAD_ARGUMENTS', 'Invalid date part hh for function dateName'],
  "dateName('century', toDate('2021-04-14'))": ['BAD_ARGUMENTS', 'Invalid date part century for function dateName'],
  "dateName(materialize('year'), toDate('2021-04-14'))":
    ['ILLEGAL_COLUMN', 'Argument at index 0 for function dateName must be constant'],
  "dateName('year', '2021-04-14')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of 2 argument of function dateName. Must be a date or a date with time'],
  "dateName('year')": ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function dateName doesn't match: passed 1"],
  "monthName('2021-04-14')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'datetime' to function 'monthName'. Expected: Date or"],
  'monthName()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function monthName doesn't match: passed 0, should be 1"],
}));

test('Unix timestamps are formatted with MySQL and Joda patterns', () => checkAnswers({
  "fromUnixTimestamp(1700000000, '%Y-%m-%d %H:%i:%S', 'UTC')": 'String\t2023-11-14 22:13:20',
  "fromUnixTimestamp(1700000000, '%a %b %e %Y', 'UTC')": 'String\tTue Nov 14 2023',
  "fromUnixTimestampInJodaSyntax(1700000000, 'yyyy-MM-dd HH:mm:ss', 'UTC')": 'String\t2023-11-14 22:13:20',
  "fromUnixTimestampInJodaSyntax(1700000000, 'EEEE, MMMM d', 'Asia/Tokyo')": 'String\tWednesday, November 15',
  "fromUnixTimestampInJodaSyntax(toNullable(1700000000), 'yyyy', 'UTC')": 'Nullable(String)\t2023',
  "fromUnixTimestamp(NULL, '%Y', 'UTC')": 'Nullable(Nothing)\t\\N',
  "SELECT fromUnixTimestamp(number * 86400, '%F', 'UTC') FROM numbers(3)": '1970-01-01 | 1970-01-02 | 1970-01-03',
}));

test('Unix timestamp errors', () => checkErrors({
  'fromUnixTimestamp()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function fromUnixTimestamp doesn't match: passed 0, should be 1, 2 or 3"],
  "fromUnixTimestamp('x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of first argument of function fromUnixTimestamp when arguments size is 1. Should be'],
  'fromUnixTimestamp(1700000000, 5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of second argument of function fromUnixTimestamp. Must be String'],
  'fromUnixTimestampInJodaSyntax(1700000000, 5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of second argument of function fromUnixTimestampInJodaSyntax. Must be String'],
  "fromUnixTimestampInJodaSyntax(1.5, 'yyyy')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Float64 of first argument of function fromUnixTimestampInJodaSyntax when arguments size is 2 or'],
}));

test('day numbers count from the year zero and from the Modified Julian Day epoch', () => checkAnswers({
  "toDaysSinceYearZero(toDate('2023-09-08'))": 'UInt32\t739136',
  "toDaysSinceYearZero(toDate32('1900-01-01'))": 'UInt32\t693961',
  "toDaysSinceYearZero(toDateTime('2023-09-08 23:00:00', 'UTC'), 'Asia/Tokyo')": 'UInt32\t739136',
  "toDaysSinceYearZero(toNullable(toDate('2023-09-08')))": 'Nullable(UInt32)\t739136',
  'fromDaysSinceYearZero(739136)': 'Date\t2023-09-08',
  'fromDaysSinceYearZero32(739136)': 'Date32\t2023-09-08',
  'fromDaysSinceYearZero32(693961)': 'Date32\t1900-01-01',
  'fromDaysSinceYearZero(toNullable(739136))': 'Nullable(Date)\t2023-09-08',
  'fromDaysSinceYearZero(NULL)': 'Nullable(Nothing)\t\\N',
  "toModifiedJulianDay('2020-01-01')": 'Int32\t58849',
  "toModifiedJulianDay('0001-01-01')": 'Int32\t-678575',
  "toModifiedJulianDay(toFixedString('2020-01-01', 10))": 'Int32\t58849',
  "toModifiedJulianDay(toLowCardinality('2020-01-01'))": 'LowCardinality(Int32)\t58849',
  "toModifiedJulianDayOrNull('2020-02-30')": 'Nullable(Int32)\t\\N',
  "toModifiedJulianDayOrNull('2020-02-29')": 'Nullable(Int32)\t58908',
  'toModifiedJulianDayOrNull(NULL)': 'Nullable(Nothing)\t\\N',
  'fromModifiedJulianDay(58849)': 'String\t2020-01-01',
  'fromModifiedJulianDay(-678941)': 'String\t0000-01-01',
  'fromModifiedJulianDayOrNull(58849)': 'Nullable(String)\t2020-01-01',
  'fromModifiedJulianDayOrNull(60000000000)': 'Nullable(String)\t\\N',
  'fromModifiedJulianDay(materialize(58849))': 'String\t2020-01-01',
}));

test('day number errors', () => checkErrors({
  'fromDaysSinceYearZero(-1)': ['ARGUMENT_OUT_OF_BOUND', 'Expected a non-negative integer, got: -1'],
  "fromDaysSinceYearZero('x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'days' to function 'fromDaysSinceYearZero'. Expected:"],
  'fromDaysSinceYearZero(1.5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'days' to function 'fromDaysSinceYearZero'. Expected:"],
  "toDaysSinceYearZero('2023-09-08')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of argument of function toDaysSinceYearZero. Should be Date, Date32, DateTime or'],
  "toModifiedJulianDay('2020-02-30')":
    ['CANNOT_PARSE_DATE', 'Invalid date, out of range (year: 2020, month: 2, day_of_month: 30)'],
  "toModifiedJulianDay('2020/01/01')":
    ['CANNOT_PARSE_INPUT_ASSERTION_FAILED', "Cannot parse input: expected '-' before: '/01/01'"],
  'toModifiedJulianDay(5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'The argument of function toModifiedJulianDay must be String or FixedString'],
  'fromModifiedJulianDay(60000000000)':
    ['CANNOT_FORMAT_DATETIME', "Value cannot be represented as date because it's out of range"],
  "fromModifiedJulianDay('5')": ['ILLEGAL_TYPE_OF_ARGUMENT', 'The argument of function fromModifiedJulianDay must be integral'],
  'fromModifiedJulianDay()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function fromModifiedJulianDay doesn't match: passed 0, should be 1"],
}));

test('UTC timestamps are converted from and to a time zone', () => checkAnswers({
  "toUTCTimestamp(toDateTime('2023-03-16'), 'Asia/Shanghai')": 'DateTime\t2023-03-15 16:00:00',
  "toUTCTimestamp(toDateTime64('2023-03-16 00:00:00.123', 3), 'Asia/Shanghai')": 'DateTime64(3)\t2023-03-15 16:00:00.123',
  "fromUTCTimestamp(toDateTime('2023-03-16 10:00:00'), 'Asia/Shanghai')": 'DateTime\t2023-03-16 18:00:00',
  "fromUTCTimestamp(toDateTime64('2023-03-16 16:00:00.5', 1), 'America/New_York')": 'DateTime64(1)\t2023-03-16 12:00:00.5',
  "fromUTCTimestamp(NULL, 'Asia/Shanghai')": 'Nullable(Nothing)\t\\N',
  "toTimeWithFixedDate(toDateTime('2023-07-16 10:11:12', 'UTC'))": "DateTime(\\'UTC\\')\t1970-01-02 10:11:12",
  "toTimeWithFixedDate(toDateTime64('2023-07-16 10:11:12.5', 1, 'UTC'), 'Asia/Kolkata')":
    "DateTime(\\'Asia/Kolkata\\')\t1970-01-02 15:41:12",
  "toMonthNumSinceEpoch(toDate('2024-10-01'))": 'UInt32\t657',
  "toMonthNumSinceEpoch(toDate32('1960-10-01'))": 'UInt32\t0',
  "toYearNumSinceEpoch(toDate('2024-10-01'))": 'UInt16\t54',
  "toYearNumSinceEpoch(toDateTime('2024-12-31 23:00:00', 'UTC'), 'Asia/Tokyo')": 'UInt16\t55',
  "__toYearCalendarOnly(toDate('2024-10-01'))": 'UInt16\t2024',
  "SELECT toMonthNumSinceEpoch(toDate('2024-11-30') + number * 20) FROM numbers(4)": '658 | 659 | 660 | 660',
}));

test('time zone conversion errors', () => checkErrors({
  "toUTCTimestamp(toDateTime('2023-03-16', 'UTC'), 'Asia/Shanghai')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "Function toUTCTimestamp's 1st argument should not have explicit time zone"],
  "toUTCTimestamp(toDateTime('2023-03-16'), 5)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'timezone' to function 'toUTCTimestamp'. Expected:"],
  "toUTCTimestamp(toDateTime('2023-03-16'), 'Nowhere/City')":
    ['BAD_ARGUMENTS', 'Time zone Nowhere/City is not supported. Use a name from `system.time_zones`, or a fixed UTC offset spelled'],
  "fromUTCTimestamp('2023-03-16', 'UTC')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'datetime' to function 'fromUTCTimestamp'. Expected:"],
  "fromUTCTimestamp(toDateTime('2023-03-16'))":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function fromUTCTimestamp doesn't match: passed 1, should be 2"],
  "toTimeWithFixedDate(toDate('2020-01-01'))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal argument of type Date for function toTimeWithFixedDate'],
  "toMonthNumSinceEpoch('2024-10-01')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of argument of function toMonthNumSinceEpoch. Should be Date, Date32, DateTime or'],
}));
