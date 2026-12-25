import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

test('intervals are values with a type', () => checkAnswers({
  'INTERVAL 1 DAY': 'IntervalDay\t1',
  "INTERVAL '-5' DAY": 'IntervalDay\t-5',
  'INTERVAL 1 SQL_TSI_DAY': 'IntervalDay\t1',
  "INTERVAL '1 day 5 hour'": 'Tuple(IntervalDay, IntervalHour)\t(1,5)',
  '-INTERVAL 1 DAY': 'IntervalDay\t-1',
  'INTERVAL 1 DAY + INTERVAL 1 DAY': 'IntervalDay\t2',
  'INTERVAL 1 DAY + INTERVAL 2 HOUR + INTERVAL 3 HOUR': 'Tuple(IntervalDay, IntervalHour)\t(1,5)',
  'INTERVAL 1 DAY = INTERVAL 1 DAY': 'UInt8\t1',
  'toFloat64(INTERVAL 5 DAY)': 'Float64\t5',
  "CAST(INTERVAL 40 DAY, 'IntervalNanosecond')": 'IntervalNanosecond\t3456000000000000',
  '5::IntervalDay': 'IntervalDay\t5',
  "toInterval(5, 'Day')": 'IntervalDay\t5',
  'toIntervalDay(toNullable(5))': 'Nullable(IntervalDay)\t5',
  'toIntervalDay(NULL)': 'Nullable(Nothing)\t\\N',
  'SELECT max(INTERVAL number DAY), toTypeName(max(INTERVAL number DAY)) FROM numbers(3)': '2\tIntervalDay',
  'SELECT interval + 1 FROM (SELECT 1 AS interval)': '2',
  'SELECT INTERVAL number HOUR FROM numbers(2)': '0 | 1',
  'INTERVAL 1 DAY + INTERVAL 1 DAY = 2': 'UInt8\t1',
  "toDate('2020-01-01') - (1, 2)": 'Date\t2019-12-29',
  'SELECT sum(INTERVAL 1 DAY)': '1',
}));

test('interval errors', () => checkErrors({
  'INTERVAL 1 DAY / 2': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal types IntervalDay and UInt8 of arguments of function divide'],
  "toIntervalDay('x')": ['CANNOT_PARSE_TEXT', "Cannot parse string 'x' as IntervalDay: syntax error at begin of string"],
  "toInterval(5, 'Dya')": ['BAD_ARGUMENTS', "dya doesn't look like an interval unit in toInterval"],
}));

test('intervals are added to dates', () => checkAnswers({
  'addInterval(INTERVAL 1 DAY, INTERVAL 1 MONTH)': 'Tuple(IntervalDay, IntervalMonth)\t(1,1)',
  'addInterval((INTERVAL 1 DAY, INTERVAL 1 HOUR), INTERVAL 1 HOUR)': 'Tuple(IntervalDay, IntervalHour)\t(1,2)',
  'subtractInterval(INTERVAL 1 DAY, INTERVAL 1 MONTH)': 'Tuple(IntervalDay, IntervalMonth)\t(1,-1)',
  'subtractInterval((INTERVAL 1 DAY, INTERVAL 1 HOUR), INTERVAL 1 HOUR)': 'Tuple(IntervalDay, IntervalHour)\t(1,0)',
  "addTupleOfIntervals(toDate('2018-01-01'), (INTERVAL 1 DAY, INTERVAL 1 MONTH))": 'Date\t2018-02-02',
  "addTupleOfIntervals(toDate('2018-01-01'), (INTERVAL 1 DAY, INTERVAL 1 HOUR))": 'DateTime\t2018-01-02 01:00:00',
  "subtractTupleOfIntervals(toDateTime('2018-01-01 00:00:00', 'UTC'), (INTERVAL 1 DAY, INTERVAL 1 YEAR))":
    "DateTime(\\'UTC\\')\t2016-12-31 00:00:00",
  "toDate('2020-01-31') + INTERVAL 1 MONTH": 'Date\t2020-02-29',
  "toDate('2020-01-01') + INTERVAL '1 day 5 hour'": 'DateTime\t2020-01-02 05:00:00',
  "toDateTime('2020-01-01 00:00:00', 'UTC') - INTERVAL 90 MINUTE": "DateTime(\\'UTC\\')\t2019-12-31 22:30:00",
  "toLowCardinality(toDate('2020-01-01')) + INTERVAL 1 DAY": 'LowCardinality(Date)\t2020-01-02',
  "toDate('2020-01-01') + INTERVAL NULL DAY": 'Nullable(Nothing)\t\\N',
  "SELECT toDate('2020-01-01') + INTERVAL number + 1 DAY FROM numbers(3)": '2020-01-02 | 2020-01-03 | 2020-01-04',
  "SELECT addTupleOfIntervals(materialize(toDate('2020-01-01')), (toIntervalDay(number), INTERVAL 1 HOUR)) FROM numbers(2)":
    '2020-01-01 01:00:00 | 2020-01-02 01:00:00',
}));

test('interval function errors', () => checkErrors({
  'addInterval(INTERVAL 1 DAY, 5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of second argument of function addInterval, must be Interval'],
  'addInterval(INTERVAL 1 DAY)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function addInterval doesn't match: passed 1, should be 2"],
  "addTupleOfIntervals(toDate('2018-01-01'))":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function addTupleOfIntervals doesn't match: passed 1, should be 2"],
  "addTupleOfIntervals(toDate('2018-01-01'), 5)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'intervals_tuple' to function 'addTupleOfIntervals'."],
  "subtractTupleOfIntervals('2018-01-01', 5)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'date_or_datetime' to function"],
  "toDate32('2020-01-01') + INTERVAL 1 MICROSECOND": ['ILLEGAL_TYPE_OF_ARGUMENT', 'addMicroseconds cannot be used with Date32'],
}));

test('time windows', () => checkAnswers({
  "tumble(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 45 SECOND)":
    "Tuple(DateTime(\\'UTC\\'), DateTime(\\'UTC\\'))\t('2026-01-02 03:03:45','2026-01-02 03:04:30')",
  "tumble(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL '1' DAY)":
    "Tuple(DateTime(\\'UTC\\'), DateTime(\\'UTC\\'))\t('2026-01-02 00:00:00','2026-01-03 00:00:00')",
  "tumble(toDateTime('2026-10-25 03:30:00', 'Asia/Kolkata'), INTERVAL 1 HOUR)":
    "Tuple(DateTime(\\'Asia/Kolkata\\'), DateTime(\\'Asia/Kolkata\\'))\t('2026-10-25 03:00:00','2026-10-25 04:00:00')",
  "tumble(toDateTime('2026-10-25 03:30:00', 'UTC'), INTERVAL 1 DAY, 'America/New_York')":
    "Tuple(DateTime(\\'America/New_York\\'), DateTime(\\'America/New_York\\'))\t('2026-10-24 00:00:00','2026-10-25 00:00:00')",
  "tumbleStart(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 1 WEEK)": 'Date\t2025-12-29',
  "tumbleEnd(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 1 MONTH)": 'Date\t2026-02-01',
  "tumbleEnd((toDateTime('2020-01-01 00:00:00', 'UTC'), toDateTime('2020-01-02 00:00:00', 'UTC')))":
    "DateTime(\\'UTC\\')\t2020-01-02 00:00:00",
  "hop(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 1 DAY, INTERVAL 3 DAY)":
    "Tuple(DateTime(\\'UTC\\'), DateTime(\\'UTC\\'))\t('2025-12-31 00:00:00','2026-01-03 00:00:00')",
  "hop(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 10 MINUTE, INTERVAL 25 MINUTE)":
    "Tuple(DateTime(\\'UTC\\'), DateTime(\\'UTC\\'))\t('2026-01-02 02:45:00','2026-01-02 03:10:00')",
  "hopStart(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 1 DAY, INTERVAL 3 DAY)":
    "DateTime(\\'UTC\\')\t2025-12-31 00:00:00",
  "hopEnd(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 1 DAY, INTERVAL 3 DAY, 'UTC')":
    "DateTime(\\'UTC\\')\t2026-01-03 00:00:00",
  "SELECT tumbleStart(toDateTime('2026-01-02 03:04:05', 'UTC') + number * 3600, INTERVAL 2 HOUR) FROM numbers(4)":
    '2026-01-02 02:00:00 | 2026-01-02 04:00:00 | 2026-01-02 04:00:00 | 2026-01-02 06:00:00',
}));

test('time window errors', () => checkErrors({
  'tumble()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "An incorrect number of arguments was specified for function 'tumble'. Expected 2 mandatory arguments and 1"],
  "tumble(toDate('2020-01-01'), INTERVAL 1 DAY)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'time_column' to function 'tumble'. Expected: DateTime,"],
  "tumble(toDateTime('2026-01-02 03:04:05', 'UTC'), 5)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'interval' to function 'tumble'. Expected: Interval,"],
  "tumble(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 0 DAY)":
    ['ARGUMENT_OUT_OF_BOUND', 'Value for column toIntervalDay(0) of function tumble must be positive'],
  "hop(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 0 DAY, INTERVAL 3 DAY)":
    ['ARGUMENT_OUT_OF_BOUND', 'Value for column toIntervalDay(0) of function hop must be positive'],
  "hop(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 3 DAY, INTERVAL 1 DAY)":
    ['ARGUMENT_OUT_OF_BOUND', 'Value for hop interval of function hop must not larger than window interval'],
  "hop(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 1 DAY, INTERVAL 1 HOUR)":
    ['ILLEGAL_COLUMN', 'Illegal type of window and hop column of function hop, must be same'],
  'hopEnd()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "An incorrect number of arguments was specified for function 'hopEnd'. Expected 3 mandatory arguments and 1"],
  "hopStart(toDateTime('2026-01-02 03:04:05', 'UTC'), INTERVAL 1 DAY, INTERVAL 1 DAY, 5)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 4th argument 'timezone' to function 'hopStart'. Expected: String,"],
}));
