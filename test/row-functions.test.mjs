import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

test('differences between rows', () => checkAnswers({
  'SELECT runningDifference(number * number) AS d, toTypeName(d) FROM numbers(5) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '0\tInt64 | 1\tInt64 | 3\tInt64 | 5\tInt64 | 7\tInt64',
  'SELECT runningDifference(toInt8(number * 100)) AS d, toTypeName(d) FROM numbers(3) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '0\tInt16 | 100\tInt16 | -156\tInt16',
  'SELECT runningDifference(toFloat32(number / 3)) AS d, toTypeName(d) FROM numbers(3) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '0\tFloat64 | 0.3333333432674408\tFloat64 | 0.3333333432674408\tFloat64',
  "SELECT runningDifference(toDateTime('2020-01-01 00:00:00') + number * 60) AS d, toTypeName(d) FROM numbers(3) SETTINGS allow_deprecated_error_prone_window_functions = 1":
    '0\tInt64 | 60\tInt64 | 60\tInt64',
  "SELECT runningDifference(toDate('2020-01-01') - number) AS d, toTypeName(d) FROM numbers(3) SETTINGS allow_deprecated_error_prone_window_functions = 1":
    '0\tInt32 | -1\tInt32 | -1\tInt32',
  'SELECT runningDifferenceStartingWithFirstValue(if(number in (0, 1), NULL, number * 5)) AS d, toTypeName(d) FROM numbers(5) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '\\N\tNullable(Int64) | \\N\tNullable(Int64) | 10\tNullable(Int64) | 5\tNullable(Int64) | 5\tNullable(Int64)',
  'SELECT runningDifferenceStartingWithFirstValue(number + 5) AS d, toTypeName(d) FROM numbers(3) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '5\tInt64 | 1\tInt64 | 1\tInt64',
  'SELECT runningDifference(x) FROM (SELECT number * number AS x FROM numbers(5) ORDER BY x DESC) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '0 | -7 | -5 | -3 | -1',
  'SELECT number, runningDifference(number) AS d FROM numbers(6) WHERE number % 2 SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '1\t0 | 3\t2 | 5\t2',
  'SELECT sum(runningDifference(number)) FROM numbers(5) SETTINGS allow_deprecated_error_prone_window_functions = 1': '4',
  'SELECT neighbor(number, 1) AS d, toTypeName(d) FROM numbers(4) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '1\tUInt64 | 2\tUInt64 | 3\tUInt64 | 0\tUInt64',
  'SELECT neighbor(number, -1, 10) AS d, toTypeName(d) FROM numbers(4) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '10\tUInt64 | 0\tUInt64 | 1\tUInt64 | 2\tUInt64',
  'SELECT neighbor(number, 0) FROM numbers(3) SETTINGS allow_deprecated_error_prone_window_functions = 1': '0 | 1 | 2',
  'SELECT neighbor(number, number) FROM numbers(4) SETTINGS allow_deprecated_error_prone_window_functions = 1': '0 | 2 | 0 | 0',
  "SELECT neighbor(toString(number), -2, 'none') AS d, toTypeName(d) FROM numbers(4) SETTINGS allow_deprecated_error_prone_window_functions = 1":
    'none\tString | none\tString | 0\tString | 1\tString',
  'SELECT neighbor(toLowCardinality(toString(number)), 1) AS d, toTypeName(d) FROM numbers(4) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '1\tLowCardinality(String) | 2\tLowCardinality(String) | 3\tLowCardinality(String) | \tLowCardinality(String)',
  'SELECT neighbor(if(number = 1, NULL, number), 1) AS d, toTypeName(d) FROM numbers(4) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '\\N\tNullable(UInt64) | 2\tNullable(UInt64) | 3\tNullable(UInt64) | \\N\tNullable(UInt64)',
  'SELECT number, neighbor(number, 1) FROM numbers(10) ORDER BY number DESC LIMIT 3 SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '9\t8 | 8\t7 | 7\t0',
  'SELECT k, neighbor(k, 1) FROM (SELECT number % 5 AS k FROM numbers(10) GROUP BY k ORDER BY k) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '0\t1 | 1\t2 | 2\t3 | 3\t4 | 4\t0',
}));

test('row difference errors', () => checkErrors({
  "SELECT runningDifference('a')":
    ['DEPRECATED_FUNCTION', 'Function runningDifference is deprecated since its usage is error-prone (see docs). Please use proper window'],
  'SELECT runningDifference(1, 2)':
    ['DEPRECATED_FUNCTION', 'Function runningDifference is deprecated since its usage is error-prone (see docs). Please use proper window'],
  'SELECT runningDifference([1])':
    ['DEPRECATED_FUNCTION', 'Function runningDifference is deprecated since its usage is error-prone (see docs). Please use proper window'],
  'SELECT neighbor(number) FROM numbers(4)':
    ['DEPRECATED_FUNCTION', 'Function neighbor is deprecated since its usage is error-prone (see docs). Please use proper window function'],
  "SELECT neighbor(number, 'x') FROM numbers(4)":
    ['DEPRECATED_FUNCTION', 'Function neighbor is deprecated since its usage is error-prone (see docs). Please use proper window function'],
  "SELECT neighbor(number, 1, 'x') FROM numbers(4)":
    ['DEPRECATED_FUNCTION', 'Function neighbor is deprecated since its usage is error-prone (see docs). Please use proper window function'],
  'SELECT neighbor(number, -9223372036854775808) FROM numbers(2)':
    ['DEPRECATED_FUNCTION', 'Function neighbor is deprecated since its usage is error-prone (see docs). Please use proper window function'],
  'SELECT neighbor(number, 1000000000000) AS d, toTypeName(d) FROM numbers(4) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    ['ARGUMENT_OUT_OF_BOUND', 'Too large offset: 1000000000000 in function neighbor'],
}));

test('intervals that run at the same time are counted', () => checkAnswers({
  "SELECT runningConcurrency(toDate('2020-01-01') + number, toDate('2020-01-03') + number) AS d, toTypeName(d) FROM numbers(5)":
    '1\tUInt32 | 2\tUInt32 | 2\tUInt32 | 2\tUInt32 | 2\tUInt32',
  "SELECT runningConcurrency(toDateTime('2020-01-05 00:00:00') + number, toDateTime('2020-01-05 00:00:03') + number * 2) FROM numbers(5)":
    '1 | 2 | 3 | 3 | 4',
  "SELECT runningConcurrency(toDate('2020-01-01'), toDate('2020-01-01')) FROM numbers(3)": '0 | 0 | 0',
}));

test('concurrency errors', () => checkErrors({
  "SELECT runningConcurrency(toDate32('2020-01-01'), toDate32('2020-01-03'))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Arguments for function runningConcurrency must be Date, DateTime, or DateTime64'],
  "SELECT runningConcurrency(toDate('2020-01-01'), toDateTime('2020-01-03 00:00:00'))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Function runningConcurrency must be called with two arguments having the same type'],
  "SELECT runningConcurrency(toNullable(toDate('2020-01-05')), toDate('2020-01-05'))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Function runningConcurrency must be called with two arguments having the same type'],
  "SELECT runningConcurrency(toDate('2020-01-05'), toDate('2020-01-04'))":
    ['INCORRECT_DATA', "Incorrect order of events: '2020-01-05' > '2020-01-04'"],
  "SELECT runningConcurrency(toDate('2020-01-05'))":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function runningConcurrency doesn't match: passed 1, should be 2"],
  'SELECT runningConcurrency(1, 2)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Arguments for function runningConcurrency must be Date, DateTime, or DateTime64'],
  'SELECT runningDifference(number) FROM numbers(2)':
    ['DEPRECATED_FUNCTION', 'Function runningDifference is deprecated since its usage is error-prone (see docs). Please use proper window'],
  'SELECT neighbor(number, 1) FROM numbers(2)':
    ['DEPRECATED_FUNCTION', 'Function neighbor is deprecated since its usage is error-prone (see docs). Please use proper window function'],
}));

test('aggregate states are built and merged row by row', () => checkAnswers({
  "SELECT initializeAggregation('sum', toInt8(-5)) AS s, toTypeName(s) SETTINGS allow_deprecated_error_prone_window_functions = 1":
    '-5\tInt64',
  "SELECT initializeAggregation('count', number) AS s, toTypeName(s) FROM numbers(3) SETTINGS allow_deprecated_error_prone_window_functions = 1":
    '1\tUInt64 | 1\tUInt64 | 1\tUInt64',
  "SELECT initializeAggregation('max', toString(number)) AS s, toTypeName(s) FROM numbers(3) SETTINGS allow_deprecated_error_prone_window_functions = 1":
    '0\tString | 1\tString | 2\tString',
  "SELECT toTypeName(initializeAggregation('uniqState', number % 3) AS s), hex(s) FROM numbers(3) SETTINGS allow_deprecated_error_prone_window_functions = 1":
    'AggregateFunction(1, uniq, UInt8)\t00000100000000 | AggregateFunction(1, uniq, UInt8)\t0000012CCBC234 | ' +
      'AggregateFunction(1, uniq, UInt8)\t000001E7830665',
  "SELECT sumMerge(state) FROM (SELECT initializeAggregation('sumState', number) AS state FROM numbers(100)) SETTINGS allow_deprecated_error_prone_window_functions = 1":
    '4950',
  "SELECT initializeAggregation('quantiles(0.5, 0.9)', number) FROM numbers(2) SETTINGS allow_deprecated_error_prone_window_functions = 1":
    '[0,0] | [1,1]',
  'SELECT k, runningAccumulate(s) AS r, toTypeName(r) FROM (SELECT number AS k, sumState(k) AS s FROM numbers(5) GROUP BY k ORDER BY k) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '0\t0\tUInt64 | 1\t1\tUInt64 | 2\t3\tUInt64 | 3\t6\tUInt64 | 4\t10\tUInt64',
  'SELECT g, runningAccumulate(s, g) FROM (SELECT number AS k, intDiv(k, 3) AS g, sumState(k) AS s FROM numbers(8) GROUP BY k ORDER BY k) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '0\t0 | 0\t1 | 0\t3 | 1\t3 | 1\t7 | 1\t12 | 2\t6 | 2\t13',
  'SELECT runningAccumulate(s) FROM (SELECT uniqExactState(number % 3) AS s FROM numbers(6) GROUP BY number ORDER BY number) SETTINGS allow_deprecated_error_prone_window_functions = 1':
    '1 | 2 | 3 | 3 | 3 | 3',
}));

test('state function errors', () => checkErrors({
  "SELECT initializeAggregation('sum')": ['BAD_ARGUMENTS', 'Function initializeAggregation requires at least 2 arguments'],
  'SELECT initializeAggregation()': ['BAD_ARGUMENTS', 'Function initializeAggregation requires at least 2 arguments'],
  'SELECT initializeAggregation(1, 2)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument for function initializeAggregation must be constant string: name of aggregate function'],
  "SELECT initializeAggregation('nope', 2)": ['UNKNOWN_AGGREGATE_FUNCTION', 'Unknown aggregate function nope'],
  "SELECT initializeAggregation(materialize('sum'), 2)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument for function initializeAggregation must be constant string: name of aggregate function'],
  'SELECT runningAccumulate(1)':
    ['DEPRECATED_FUNCTION', 'Function runningAccumulate is deprecated since its usage is error-prone (see docs). Please use proper window'],
  'SELECT runningAccumulate()':
    ['DEPRECATED_FUNCTION', 'Function runningAccumulate is deprecated since its usage is error-prone (see docs). Please use proper window'],
}));

test('dictionary parts and subcolumns', () => checkAnswers({
  'SELECT lowCardinalityIndices(toLowCardinality(number % 3)) AS s, toTypeName(s) FROM numbers(5)':
    '0\tUInt64 | 1\tUInt64 | 2\tUInt64 | 0\tUInt64 | 1\tUInt64',
  'SELECT lowCardinalityIndices(toLowCardinality(toNullable(toString(number % 3)))) AS s, toTypeName(s) FROM numbers(5)':
    '2\tUInt64 | 3\tUInt64 | 4\tUInt64 | 2\tUInt64 | 3\tUInt64',
  "SELECT x, lowCardinalityIndices(x), lowCardinalityKeys(x) FROM (SELECT arrayJoin(['a', 'b', 'a', '', 'c'])::LowCardinality(String) AS x)":
    'a\t1\t | b\t2\ta | a\t1\tb | \t0\tc | c\t3\t',
  "getSubcolumn([toNullable(1), NULL], 'null')": 'Array(UInt8)\t[0,1]',
  "getSubcolumn([1, 2, 3], 'size0')": 'UInt64\t3',
  "getSubcolumn(toNullable('a'), 'null')": 'UInt8\t0',
  "getSubcolumn((1, 'x')::Tuple(a UInt8, b String), 'b')": 'String\tx',
  "getSubcolumn(map('k', 5), 'keys')": "Array(String)\t['k']",
  "getSubcolumn(map('k', 5), 'values')": 'Array(UInt8)\t[5]',
  [`getSubcolumn('{"a": {"b": 5}}'::JSON(a.b UInt32), 'a.b')`]: 'UInt32\t5',
}));

test('dictionary and subcolumn errors', () => checkErrors({
  'lowCardinalityIndices(1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'col' to function 'lowCardinalityIndices'. Expected:"],
  'lowCardinalityIndices()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function lowCardinalityIndices doesn't match: passed 0, should be 1"],
  "lowCardinalityKeys(toLowCardinality('x'), 1)":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function lowCardinalityKeys doesn't match: passed 2, should be 1"],
  "getSubcolumn([1], 'nope')": ['ILLEGAL_COLUMN', 'There is no subcolumn nope in type Array(UInt8)'],
  'getSubcolumn([1])':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function getSubcolumn doesn't match: passed 1, should be 2"],
  'getSubcolumn([1], 5)':
    ['ILLEGAL_COLUMN', 'The second argument of function getSubcolumn should be a constant string with the name of a subcolumn'],
}));

test('names and ids of parts', () => checkAnswers({
  "mergeTreePartInfo('all_1_2_3')":
    'Tuple(\\n    partition_id String,\\n    prefix String,\\n    suffix String,\\n    min_block Int64,\\n    max_block ' +
      "Int64,\\n    level Int64,\\n    mutation Int64)\t('all','','',1,2,3,0)",
  "mergeTreePartInfo('202401_1_2_3_4')":
    'Tuple(\\n    partition_id String,\\n    prefix String,\\n    suffix String,\\n    min_block Int64,\\n    max_block ' +
      "Int64,\\n    level Int64,\\n    mutation Int64)\t('202401','','',1,2,3,4)",
  "mergeTreePartInfo('all_0_0_0')":
    'Tuple(\\n    partition_id String,\\n    prefix String,\\n    suffix String,\\n    min_block Int64,\\n    max_block ' +
      "Int64,\\n    level Int64,\\n    mutation Int64)\t('all','','',0,0,0,0)",
  "mergeTreePartInfo('a_b_1_1_0')":
    'Tuple(\\n    partition_id String,\\n    prefix String,\\n    suffix String,\\n    min_block Int64,\\n    max_block ' +
      "Int64,\\n    level Int64,\\n    mutation Int64)\t('b','a','',1,1,0,0)",
  "mergeTreePartInfo('patch-8e8b2b5b4c2f1d3a8e8b2b5b4c2f1d3a-all_1_2_3')":
    'Tuple(\\n    partition_id String,\\n    prefix String,\\n    suffix String,\\n    min_block Int64,\\n    max_block ' +
      "Int64,\\n    level Int64,\\n    mutation Int64)\t('patch-8e8b2b5b4c2f1d3a8e8b2b5b4c2f1d3a-all','','',1,2,3,0)",
  "SELECT mergeTreePartInfo(concat('all_', toString(number), '_5_1')) FROM numbers(3)":
    "('all','','',0,5,1,0) | ('all','','',1,5,1,0) | ('all','','',2,5,1,0)",
  "isMergeTreePartCoveredBy('all_1_1_0', 'all_1_2_1')": 'UInt8\t1',
  "isMergeTreePartCoveredBy('all_1_1_0', 'all_1_1_0')": 'UInt8\t1',
  "isMergeTreePartCoveredBy('all_1_2_1', 'all_1_1_0')": 'UInt8\t0',
  "isMergeTreePartCoveredBy('all_1_1_0', 'other_1_2_1')": 'UInt8\t0',
  'partitionId(5)': 'String\t5',
  "partitionId('')": 'String\tf64abffc6c96f8ef72c783f1b9426e19',
  "partitionId('abc', toDate('2024-01-02'))": 'String\t34f8877cfdbce85d3af7c00dda4f1fe4',
  "partitionId(toDate('2024-01-02'))": 'String\t20240102',
  "partitionId(toDateTime('2024-01-02 03:04:05', 'UTC'))": 'String\t1704164645',
  'partitionId(toUInt128(5))': 'String\t7950b33bf17282bc39c6aa3e17c9c7a5',
  "partitionId(toIPv6('::1'))": 'String\t1ebc31932a947b7ca9e898a271e7f028',
  'partitionId(-5)': 'String\t-5',
  'SELECT partitionId(number, toString(number)) FROM numbers(2)':
    '92abd4ecb01f427977ebb50a759526b4 | 8ed953c18a5d34aca612c38fe2990c47',
}));

test('part name errors', () => checkErrors({
  "mergeTreePartInfo('all_1_1')": ['BAD_ARGUMENTS', "Invalid MergeTree part name: 'all_1_1'"],
  "mergeTreePartInfo('x')": ['BAD_ARGUMENTS', "Invalid MergeTree part name: 'x'"],
  'mergeTreePartInfo(5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'part_name' to function 'mergeTreePartInfo'. Expected:"],
  'mergeTreePartInfo()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function mergeTreePartInfo doesn't match: passed 0, should be 1"],
  "isMergeTreePartCoveredBy('all_1_2_1', 'x')": ['BAD_ARGUMENTS', "Invalid MergeTree part name: 'x'"],
  "isMergeTreePartCoveredBy('all_1_2_1')":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function isMergeTreePartCoveredBy doesn't match: passed 1, should be 2"],
  'partitionId()': ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function partitionId requires at least one argument'],
}));
