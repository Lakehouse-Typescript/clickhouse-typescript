import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAnswers, checkErrors, checkStateFormats, withEngine } from './helpers/expressions.mjs';

test('time grids', () => checkAnswers({
  'timeSeriesRange(10::UInt32, 20::UInt32, 5)': 'Array(UInt32)\t[10,15,20]',
  "timeSeriesRange('2025-06-01 00:00:00'::DateTime('UTC'), '2025-06-01 00:01:00'::DateTime('UTC'), 30)":
    "Array(DateTime(\\'UTC\\'))\t['2025-06-01 00:00:00','2025-06-01 00:00:30','2025-06-01 00:01:00']",
  'timeSeriesRange(10::UInt32, 10::UInt32, 0)': 'Array(UInt32)\t[10]',
  'timeSeriesRange(20::UInt32, NULL, 1)': 'Nullable(Nothing)\t\\N',
  'timeSeriesFromGrid(10::UInt32, 20::UInt32, 5, [1., NULL, 3.])': 'Array(Tuple(UInt32, Float64))\t[(10,1),(20,3)]',
  "timeSeriesFromGrid('2025-06-01 00:00:00'::DateTime64(3, 'UTC'), '2025-06-01 00:01:00'::DateTime64(3, 'UTC'), 30, [10, 20, 30])":
    "Array(Tuple(DateTime64(3, \\'UTC\\'), UInt8))\t[('2025-06-01 00:00:00.000',10),('2025-06-01 00:00:30.000',20)," +
      "('2025-06-01 00:01:00.000',30)]",
}));

test('time grid errors', () => checkErrors({
  'timeSeriesRange()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function timeSeriesRange doesn't match: passed 0, should be 3"],
  'timeSeriesRange(20::UInt32, 10::UInt32, 1)': ['BAD_ARGUMENTS', 'End timestamp is less than start timestamp'],
  'timeSeriesRange(20::UInt32, 21::UInt32, 0)': ['BAD_ARGUMENTS', 'Step should be greater than zero'],
  'timeSeriesRange(20::UInt32, 21::UInt32, -1)': ['BAD_ARGUMENTS', 'Step should be greater than zero'],
  "timeSeriesRange('a', 21::UInt32, 1)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument #1 (start_timestamp) of function timeSeriesRange has wrong type String, it must be DateTime64 or'],
  'timeSeriesFromGrid(10::UInt32, 20::UInt32, 5, [1., 2.])':
    ['BAD_ARGUMENTS', "Number of values (2) doesn't match number of steps (3)"],
  "timeSeriesFromGrid(10::UInt32, 20::UInt32, 5, ['a'])":
    ['BAD_ARGUMENTS', "Number of values (1) doesn't match number of steps (3)"],
  'timeSeriesFromGrid(10::UInt32, 20::UInt32, 5)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function timeSeriesFromGrid doesn't match: passed 3, should be 4"],
  'timeSeriesRange(10::UInt16, 20::UInt32, 3)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument #1 (start_timestamp) of function timeSeriesRange has wrong type UInt16, it must be DateTime64 or'],
  "timeSeriesRange('2025-06-01 00:00:00'::DateTime64(3, 'UTC'), '2025-06-01 00:00:01'::DateTime64(3, 'UTC'), 0.5)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument #3 (step) of function timeSeriesRange has wrong type Float64, it must be a number'],
  'SELECT timeSeriesRange(10::UInt32, 10 + number::UInt32, 1) FROM numbers(3)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument #2 (end_timestamp) of function timeSeriesRange has wrong type UInt64, it must be DateTime64 or'],
}));

test('Prometheus texts', () => checkAnswers({
  'timeSeriesPrometheusValueToString(1.5)': 'String\t1.5',
  'timeSeriesPrometheusValueToString(1e21)': 'String\t1000000000000000000000',
  'timeSeriesPrometheusValueToString(1e-7)': 'String\t0.0000001',
  'timeSeriesPrometheusValueToString(123456789.)': 'String\t123456789',
  'timeSeriesPrometheusValueToString(-inf)': 'String\t-Inf',
  'timeSeriesPrometheusValueToString(nan)': 'String\tNaN',
  'timeSeriesPrometheusValueToString(1.5::Nullable(Float32))': 'Nullable(String)\t1.5',
  "timeSeriesMetricTypeToSuffixes('histogram')": "Array(String)\t['_bucket','_count','_sum']",
  "timeSeriesMetricTypeToSuffixes('summary')": "Array(String)\t['','_count','_sum']",
  "timeSeriesMetricTypeToSuffixes('counter')": "Array(String)\t['','_total']",
  "timeSeriesMetricTypeToSuffixes('gauge')": "Array(String)\t['']",
  "timeSeriesMetricTypeToSuffixes('')": "Array(String)\t['']",
  "timeSeriesMetricTypeToSuffixes('nope')": "Array(String)\t['']",
}));

test('Prometheus text errors', () => checkErrors({
  "timeSeriesPrometheusValueToString('x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument #1 of function timeSeriesPrometheusValueToString has wrong type String, expected Float32 or Float64'],
  'timeSeriesPrometheusValueToString()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function timeSeriesPrometheusValueToString doesn't match: passed 0, should be 1"],
  'timeSeriesMetricTypeToSuffixes(5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'type' to function 'timeSeriesMetricTypeToSuffixes'."],
  'timeSeriesMetricTypeToSuffixes()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function timeSeriesMetricTypeToSuffixes doesn't match: passed 0, should be 1"],
}));

test('groups of tags', () => checkAnswers({
  'timeSeriesTagsToGroup([])': 'UInt64\t0',
  "timeSeriesTagsToGroup([('region', 'eu'), ('env', 'dev')])": 'UInt64\t1',
  "timeSeriesTagsToGroup([('region', '')])": 'UInt64\t0',
  "timeSeriesTagsToGroup([('a', 'b')], 'c', 'd')": 'UInt64\t1',
  "timeSeriesTagsToGroup([('a', 'b')], 'c', NULL)": 'UInt64\t1',
  "timeSeriesTagsToMap([('b', '1'), ('a', '2')])": "Map(String, String)\t{'a':'2','b':'1'}",
  "timeSeriesTagsToMap([('b', '1')], 'a', '2')": "Map(String, String)\t{'a':'2','b':'1'}",
  "timeSeriesGroupToTags(timeSeriesTagsToGroup([('region', 'eu'), ('env', 'dev')]))":
    "Array(Tuple(String, String))\t[('env','dev'),('region','eu')]",
  "timeSeriesGroupToTags(timeSeriesTagsToGroup([('region', 'eu')], '__name__', 'up'))":
    "Array(Tuple(String, String))\t[('__name__','up'),('region','eu')]",
  "timeSeriesExtractTag(timeSeriesTagsToGroup([('region', 'eu'), ('env', 'dev')]), 'env')": 'Nullable(String)\tdev',
  "timeSeriesExtractTag(timeSeriesTagsToGroup([('region', 'eu')]), 'env')": 'Nullable(String)\t\\N',
  "timeSeriesGroupToTags(timeSeriesRemoveTag(timeSeriesTagsToGroup([('a', 'b'), ('c', 'd')]), 'a'))":
    "Array(Tuple(String, String))\t[('c','d')]",
  "timeSeriesGroupToTags(timeSeriesRemoveTags(timeSeriesTagsToGroup([('a', 'b'), ('c', 'd')]), ['a', 'x']))":
    "Array(Tuple(String, String))\t[('c','d')]",
  "timeSeriesGroupToTags(timeSeriesRemoveAllTagsExcept(timeSeriesTagsToGroup([('a', 'b'), ('c', 'd')]), ['a', 'x']))":
    "Array(Tuple(String, String))\t[('a','b')]",
  "timeSeriesGroupToTags(timeSeriesCopyTag(timeSeriesTagsToGroup([('a', 'x')]), timeSeriesTagsToGroup([('b', 'y')]), 'b'))":
    "Array(Tuple(String, String))\t[('a','x'),('b','y')]",
  "timeSeriesGroupToTags(timeSeriesCopyTags(timeSeriesTagsToGroup([('a', 'x')]), timeSeriesTagsToGroup([('b', 'y')]), ['a', 'b']))":
    "Array(Tuple(String, String))\t[('b','y')]",
  "timeSeriesGroupToTags(timeSeriesJoinTags(timeSeriesTagsToGroup([('a', 'x'), ('b', 'y')]), 'c', '+', ['a', 'b']))":
    "Array(Tuple(String, String))\t[('a','x'),('b','y'),('c','x+y')]",
  "timeSeriesGroupToTags(timeSeriesReplaceTag(timeSeriesTagsToGroup([('s', 'a:c')]), 'foo', '$2-$1', 's', '(.*):(.*)'))":
    "Array(Tuple(String, String))\t[('foo','c-a'),('s','a:c')]",
  "timeSeriesGroupToTags(timeSeriesReplaceTag(timeSeriesTagsToGroup([('s', 'a:c')]), 'foo', '$1', 's', 'x(.*)'))":
    "Array(Tuple(String, String))\t[('s','a:c')]",
  "SELECT timeSeriesStoreTags(8374283493092, [('region', 'eu')], '__name__', 'up') AS id, timeSeriesIdToTags(id), timeSeriesIdToGroup(id)":
    "8374283493092\t[('__name__','up'),('region','eu')]\t1",
  "SELECT timeSeriesGroupToTags(timeSeriesTagsToGroup([('a', toString(number))])) FROM numbers(3)":
    "[('a','0')] | [('a','1')] | [('a','2')]",
  'timeSeriesThrowDuplicateSeriesIf(0, 0::UInt64)': 'UInt8\t0',
}));

test('tag errors', () => checkErrors({
  "timeSeriesTagsToGroup([('a', 'b')], 'c')":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Expected odd number of arguments of function timeSeriesTagsToGroup'],
  "timeSeriesTagsToGroup([('a', 'x'), ('a', 'y')])":
    ['BAD_ARGUMENTS', "Found two tags with the same name 'a' but different values 'x' and 'y' while executing function"],
  'timeSeriesTagsToGroup(5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument #1 of function timeSeriesTagsToGroup has wrong type UInt8, it must be Array(Tuple(String, String))'],
  'timeSeriesTagsToGroup()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function timeSeriesTagsToGroup must be called with at least 1 arguments:'],
  'timeSeriesGroupToTags(17::UInt64)': ['BAD_ARGUMENTS', 'Group 17 is out of bounds, must be between 0 and 0'],
  "timeSeriesGroupToTags('x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument #1 of function timeSeriesGroupToTags has wrong type String, it must be UInt64'],
  'timeSeriesIdToTags(5::UInt64)': ['BAD_ARGUMENTS', 'Unknown identifier 5'],
  'timeSeriesExtractTag(0::UInt64)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function timeSeriesExtractTag doesn't match: passed 1, should be 2"],
  "timeSeriesCopyTag(0::UInt64, 0::UInt64, ['a'])":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument #3 of function timeSeriesCopyTag has wrong type Array(String), it must be String'],
  "timeSeriesReplaceTag(0::UInt64, 'x', '$1', 'service', '(')":
    ['BAD_ARGUMENTS', "Invalid regular expression '(': missing ): ("],
  'timeSeriesThrowDuplicateSeriesIf(1, 0::UInt64)':
    ['CANNOT_EXECUTE_PROMQL_QUERY', 'Multiple series have the same tags {}, duplicate series in the same result set are not allowed'],
  "timeSeriesThrowDuplicateSeriesIf('a', 0::UInt64)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument of function timeSeriesThrowDuplicateSeriesIf must be a number (passed: String)'],
  'timeSeriesGroupToTags(0)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument #1 of function timeSeriesGroupToTags has wrong type UInt8, it must be UInt64'],
}));

test('k series are selected at each step', () => checkAnswers({
  'SELECT timeSeriesTopKMasks(1, nullIf(number, 1), [number::Float64]) FROM numbers(3) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    '[(2,[1])]',
  'SELECT timeSeriesTopKMasks(1, number, [1.]) FROM numbers(0) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    '[]',
  'SELECT timeSeriesTopKMasksIf(1, number, [number::Float64], number < 2) FROM numbers(5) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    '[(1,[1])]',
  'SELECT hex(timeSeriesTopKMasksState(3, number, [number::Float64])) FROM numbers(10) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    '0101010300000000000000030000000000001C400700000000000000000000000000204008000000000000000000000000002240090000' +
      '0000000000',
  'SELECT toTypeName(timeSeriesLimitKMasksState(1, 1::UInt64, 2::UInt64, [1.::Float32])) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    'AggregateFunction(timeSeriesLimitKMasks, UInt8, UInt64, UInt64, Array(Float32))',
  'SELECT timeSeriesTopKMasksMerge(s) FROM (SELECT timeSeriesTopKMasksState(2, number, [number::Float64]) AS s FROM numbers(9) GROUP BY number % 3) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    '[(7,[1]),(8,[1])]',
}));

test('series selection errors', () => checkErrors({
  'SELECT timeSeriesTopKMasks(1, number) FROM numbers(2)':
    ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesTopKMasks is in private preview and disabled by default. Enable it with setting'],
  'SELECT timeSeriesTopKMasks(-1, number, [1.]) FROM numbers(2)':
    ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesTopKMasks is in private preview and disabled by default. Enable it with setting'],
  "SELECT timeSeriesTopKMasks(1, 'x', [1.]) FROM numbers(2)":
    ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesTopKMasks is in private preview and disabled by default. Enable it with setting'],
  'SELECT timeSeriesTopKMasks(1, number, [1]) FROM numbers(2)':
    ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesTopKMasks is in private preview and disabled by default. Enable it with setting'],
  "SELECT timeSeriesLimitKMasks(1, number, 'x', [1.]) FROM numbers(2)":
    ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesLimitKMasks is in private preview and disabled by default. Enable it with'],
  'SELECT timeSeriesTopKMasks(1)(1, number, [1.]) FROM numbers(2)':
    ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesTopKMasks is in private preview and disabled by default. Enable it with setting'],
  'SELECT timeSeriesTopKMasks([1, 2], number, [1.]) FROM numbers(2)':
    ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesTopKMasks is in private preview and disabled by default. Enable it with setting'],
  'SELECT timeSeriesTopKMasks(1, number, arrayMap(x -> 1., range(number))) FROM numbers(3)':
    ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesTopKMasks is in private preview and disabled by default. Enable it with setting'],
  'SELECT timeSeriesTopKMasks(number + 1, number, [1.]) FROM numbers(3)':
    ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesTopKMasks is in private preview and disabled by default. Enable it with setting'],
  'SELECT timeSeriesTopKMasks(2, number, [number, 10 - number, 5.]) AS x, toTypeName(x) FROM numbers(5) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Array(Variant(Float64, Int64, UInt64)) of 3rd argument (values) for aggregate function'],
  'SELECT timeSeriesBottomKMasks(2, number, [number, 10 - number, 5.]) FROM numbers(5) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Array(Variant(Float64, Int64, UInt64)) of 3rd argument (values) for aggregate function'],
  'SELECT timeSeriesLimitKMasks(2, number, 10 - number, [1., if(number > 2, NULL, 2.)]) FROM numbers(5) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Int64 of 3rd argument (sampling_key) for aggregate function timeSeriesLimitKMasks, expected'],
  'SELECT timeSeriesTopKMasks([1, 3, 0], number, [number, number, number::Float64]) FROM numbers(4) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Array(Variant(Float64, UInt64)) of 3rd argument (values) for aggregate function'],
  'SELECT timeSeriesTopKMasks(1, number, [if(number = 0, nan, -number)]) FROM numbers(3) SETTINGS enable_time_series_aggregate_functions = 1, max_threads = 1':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Array(Variant(Float64, Int64)) of 3rd argument (values) for aggregate function'],
}));

test('private preview errors', () => checkErrors({
  'SELECT timeSeriesTopKMasks(1, number, [1.]) FROM numbers(3)':
    ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesTopKMasks is in private preview and disabled by default. Enable it with setting'],
}));

test('series selection states survive the binary formats', () => withEngine(async (engine) => {
  assert.equal(await checkStateFormats(engine, 'SELECT timeSeriesTopKMasksState(2, number, [number::Float64, 5.]) AS s' +
    ' FROM numbers(9) GROUP BY number % 3 SETTINGS enable_time_series_aggregate_functions = 1'),
  'AggregateFunction(timeSeriesTopKMasks, UInt8, UInt64, Array(Float64))');
  assert.equal(await checkStateFormats(engine, 'SELECT timeSeriesLimitKMasksState(1, nullIf(number, 1), number, [1., NULL]) AS s' +
    ' FROM numbers(4) GROUP BY number SETTINGS enable_time_series_aggregate_functions = 1'),
  'AggregateFunction(timeSeriesLimitKMasks, UInt8, Nullable(UInt64), UInt64, Array(Nullable(Float64)))');
  assert.equal(await checkStateFormats(engine, 'SELECT timeSeriesBottomKMasksState(1, number, [1.]) AS s' +
    ' FROM numbers(0) SETTINGS enable_time_series_aggregate_functions = 1'),
  'AggregateFunction(timeSeriesBottomKMasks, UInt8, UInt64, Array(Float64))');
}));
