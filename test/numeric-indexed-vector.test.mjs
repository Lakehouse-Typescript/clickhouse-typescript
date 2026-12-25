import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAnswers, checkErrors, checkStateFormats, withEngine } from './helpers/expressions.mjs';

test('numeric indexed vectors are built from maps', () => checkAnswers({
  'numericIndexedVectorToMap(numericIndexedVectorBuild(map(1, 10, 2, -10, 3, 30)))': 'Map(UInt8, Int16)\t{1:10,2:-10,3:30}',
  'numericIndexedVectorToMap(numericIndexedVectorBuild(map(1::UInt32, 1.5, 2, -2.25, 3, 0)))':
    'Map(UInt32, Float64)\t{1:1.5,2:-2.25,3:0}',
  'toTypeName(numericIndexedVectorBuild(map(1::UInt32, 1.5)))':
    'String\tAggregateFunction(groupNumericIndexedVector, UInt32, Float64)',
  'numericIndexedVectorCardinality(numericIndexedVectorBuild(map(1, 10, 2, 0, 3, 30)))': 'UInt64\t3',
  'numericIndexedVectorAllValueSum(numericIndexedVectorBuild(map(1, 10, 2, -20, 3, 30)))': 'Float64\t20',
  'numericIndexedVectorAllValueSum(numericIndexedVectorBuild(map(1, 0.1, 2, 0.2)))': 'Float64\t0.2999999523162842',
  'numericIndexedVectorGetValue(numericIndexedVectorBuild(map(1, 10, 2, 20)), 2)': 'UInt8\t20',
  'numericIndexedVectorGetValue(numericIndexedVectorBuild(map(1, 10, 2, 20)), 3)': 'UInt8\t0',
  'numericIndexedVectorShortDebugString(numericIndexedVectorBuild(map(1, 10, 2, 20, 3, 30)))':
    'String\t{"vector_type":"BSI","index_type":"char8_t","value_type":"char8_t","integer_bit_num":8,' +
      '"fraction_bit_num":0,"zero_indexes_info":{"cardinality":0},"non_zero_indexes_info":{"total_cardinality":3,' +
      '"all_value_sum":60,"number_of_bitmaps":8,"bitmap_info":{"cardinality":{"0":0,"1":2,"2":2,"3":2,"4":2,"5":0,' +
      '"6":0,"7":0}}}}',
  'numericIndexedVectorShortDebugString(numericIndexedVectorBuild(map(1::UInt32, 1.5, 2, -2.25)))':
    'String\t{"vector_type":"BSI","index_type":"unsigned int","value_type":"double","integer_bit_num":40,' +
      '"fraction_bit_num":24,"zero_indexes_info":{"cardinality":0},"non_zero_indexes_info":{"total_cardinality":2,' +
      '"all_value_sum":-0.75,"number_of_bitmaps":64,"bitmap_info":{"cardinality":{"0":0,"1":0,"2":0,"3":0,"4":0,"5":0,' +
      '"6":0,"7":0,"8":0,"9":0,"10":0,"11":0,"12":0,"13":0,"14":0,"15":0,"16":0,"17":0,"18":0,"19":0,"20":0,"21":0,' +
      '"22":1,"23":2,"24":2,"25":0,"26":1,"27":1,"28":1,"29":1,"30":1,"31":1,"32":1,"33":1,"34":1,"35":1,"36":1,' +
      '"37":1,"38":1,"39":1,"40":1,"41":1,"42":1,"43":1,"44":1,"45":1,"46":1,"47":1,"48":1,"49":1,"50":1,"51":1,' +
      '"52":1,"53":1,"54":1,"55":1,"56":1,"57":1,"58":1,"59":1,"60":1,"61":1,"62":1,"63":1}}}}',
  "SELECT hex(numericIndexedVectorBuild(CAST(map(11, 5, 4, 4), 'Map(UInt8, UInt8)')))":
    '0800000000000000010000010B010000020B040101010101',
  'SELECT numericIndexedVectorToMap(groupNumericIndexedVectorState(toUInt32(number % 3), number)) FROM numbers(7)':
    '{0:9,1:5,2:7}',
  'SELECT groupNumericIndexedVector(toUInt32(number), number * 3) AS x, toTypeName(x) FROM numbers(5)': '30\tFloat64',
  "SELECT groupNumericIndexedVector('BSI', 10, 5)(toUInt32(number), number / 4) FROM numbers(5)": '2.5',
  'SELECT groupNumericIndexedVectorIf(toUInt32(number), number, number > 2) FROM numbers(5)': '7',
  'SELECT groupNumericIndexedVectorMerge(s) FROM (SELECT groupNumericIndexedVectorState(toUInt32(number), number) AS s FROM numbers(6) GROUP BY number % 2)':
    '15',
  'SELECT groupNumericIndexedVector(if(number = 1, NULL, toUInt32(number)), if(number = 2, NULL, number)) FROM numbers(5)': '7',
  'hex(numericIndexedVectorBuild(map(1, true)))': 'String\t0800000000000000010000010101010101010101',
}));

test('numeric indexed vector errors', () => checkErrors({
  'numericIndexedVectorBuild()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function numericIndexedVectorBuild doesn't match: passed 0, should be 1"],
  'numericIndexedVectorBuild([1])':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'The argument for function numericIndexedVectorBuild must be Map type'],
  "numericIndexedVectorBuild(map('a', 1))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'The type String of argument for aggregate function groupNumericIndexedVector is illegal, because it cannot be'],
  "numericIndexedVectorBuild(map(1, 'a'))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'The second argument type must be one of Int8, Int16, Int32, Int64, UInt8, UInt16, UInt32, UInt64, Float32,'],
  'numericIndexedVectorToMap(1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument for function numericIndexedVectorToMap must be a NumericIndexedVector but it has type UInt8'],
  'numericIndexedVectorAllValueSum()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function numericIndexedVectorAllValueSum doesn't match: passed 0, should be 1"],
  'numericIndexedVectorShortDebugString(1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument for function numericIndexedVectorShortDebugString must be a NumericIndexedVector but it has'],
  'numericIndexedVectorToMap(numericIndexedVectorBuild(map(3, inf)))':
    ['INCORRECT_DATA', 'NumericIndexedVector does not support Inf'],
  'SELECT groupNumericIndexedVector(number) FROM numbers(5)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function groupNumericIndexedVector requires two arguments'],
  "SELECT groupNumericIndexedVector('XXX', 10, 5)(toUInt32(number), number * 3 / 7) FROM numbers(5)":
    ['BAD_ARGUMENTS', 'Unsupported first parameter XXX of AggregateFunction groupNumericIndexedVector'],
  "SELECT groupNumericIndexedVector('BSI', 60, 30)(toUInt32(number), number * 3 / 7) FROM numbers(5)":
    ['BAD_ARGUMENTS', 'integer_bit_num(60) and fraction_bit_num(30) must <= 64 and 24 respectly'],
  'SELECT numericIndexedVectorToMap(numericIndexedVectorBuild(map(number, number * 2))) FROM numbers(3)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'The first argument type must be one of Int8, Int16, Int32, UInt8, UInt16, UInt32 in BSI'],
}));

test('vectors are combined value by value', () => checkAnswers({
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseAdd(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 10, 2, 5, 3, -2, 5, 7), 'Map(UInt32, Int32)'))))":
    'Map(UInt32, Int32)\t{1:20,2:-15,3:28,4:0,5:7}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseAdd(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), 10))":
    'Map(UInt32, Int32)\t{1:20,2:-10,3:40,4:10}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseAdd(numericIndexedVectorBuild(CAST(map(1, 1.5, 2, -2.25, 3, 8), 'Map(UInt32, Float64)')), 1.5))":
    'Map(UInt32, Float64)\t{1:3,2:-0.75,3:9.5}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseSubtract(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 10, 2, 5, 3, -2, 5, 7), 'Map(UInt32, Int32)'))))":
    'Map(UInt32, Int32)\t{1:0,2:-25,3:32,4:0,5:-7}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseSubtract(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), 10))":
    'Map(UInt32, Int32)\t{1:0,2:-30,3:20,4:-10}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseSubtract(numericIndexedVectorBuild(CAST(map(1, 1.5, 2, -2.25, 3, 8), 'Map(UInt32, Float64)')), 1.5))":
    'Map(UInt32, Float64)\t{1:0,2:-3.75,3:6.5}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseMultiply(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 10, 2, 5, 3, -2, 5, 7), 'Map(UInt32, Int32)'))))":
    'Map(UInt32, Int32)\t{1:100,2:-100,3:-60,4:0,5:0}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseMultiply(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), 10))":
    'Map(UInt32, Int32)\t{1:100,2:-200,3:300,4:0}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseMultiply(numericIndexedVectorBuild(CAST(map(1, 1.5, 2, -2.25, 3, 8), 'Map(UInt32, Float64)')), 1.5))":
    'Map(UInt32, Float64)\t{1:2.25,2:-3.375,3:12}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseDivide(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 10, 2, 5, 3, -2, 5, 7), 'Map(UInt32, Int32)'))))":
    'Map(UInt32, Int32)\t{1:1,2:-4,3:-15,4:0,5:0}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseDivide(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), 10))":
    'Map(UInt32, Int32)\t{1:1,2:-2,3:3,4:0}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseDivide(numericIndexedVectorBuild(CAST(map(1, 1.5, 2, -2.25, 3, 8), 'Map(UInt32, Float64)')), 1.5))":
    'Map(UInt32, Float64)\t{1:1,2:-1.5,3:5.333333313465118}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseEqual(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 10, 2, 5, 3, -2, 5, 7), 'Map(UInt32, Int32)'))))":
    'Map(UInt32, Int32)\t{1:1,4:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseEqual(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), 10))":
    'Map(UInt32, Int32)\t{1:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseEqual(numericIndexedVectorBuild(CAST(map(1, 1.5, 2, -2.25, 3, 8), 'Map(UInt32, Float64)')), 1.5))":
    'Map(UInt32, Float64)\t{1:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseNotEqual(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 10, 2, 5, 3, -2, 5, 7), 'Map(UInt32, Int32)'))))":
    'Map(UInt32, Int32)\t{2:1,3:1,5:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseNotEqual(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), 10))":
    'Map(UInt32, Int32)\t{2:1,3:1,4:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseNotEqual(numericIndexedVectorBuild(CAST(map(1, 1.5, 2, -2.25, 3, 8), 'Map(UInt32, Float64)')), 1.5))":
    'Map(UInt32, Float64)\t{2:1,3:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseLess(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 10, 2, 5, 3, -2, 5, 7), 'Map(UInt32, Int32)'))))":
    'Map(UInt32, Int32)\t{2:1,5:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseLess(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), 10))":
    'Map(UInt32, Int32)\t{2:1,4:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseLess(numericIndexedVectorBuild(CAST(map(1, 1.5, 2, -2.25, 3, 8), 'Map(UInt32, Float64)')), 1.5))":
    'Map(UInt32, Float64)\t{2:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseLessEqual(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 10, 2, 5, 3, -2, 5, 7), 'Map(UInt32, Int32)'))))":
    'Map(UInt32, Int32)\t{1:1,2:1,4:1,5:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseLessEqual(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), 10))":
    'Map(UInt32, Int32)\t{1:1,2:1,4:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseLessEqual(numericIndexedVectorBuild(CAST(map(1, 1.5, 2, -2.25, 3, 8), 'Map(UInt32, Float64)')), 1.5))":
    'Map(UInt32, Float64)\t{1:1,2:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseGreater(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 10, 2, 5, 3, -2, 5, 7), 'Map(UInt32, Int32)'))))":
    'Map(UInt32, Int32)\t{3:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseGreater(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), 10))":
    'Map(UInt32, Int32)\t{3:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseGreater(numericIndexedVectorBuild(CAST(map(1, 1.5, 2, -2.25, 3, 8), 'Map(UInt32, Float64)')), 1.5))":
    'Map(UInt32, Float64)\t{3:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseGreaterEqual(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 10, 2, 5, 3, -2, 5, 7), 'Map(UInt32, Int32)'))))":
    'Map(UInt32, Int32)\t{1:1,3:1,4:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseGreaterEqual(numericIndexedVectorBuild(CAST(map(1, 10, 2, -20, 3, 30, 4, 0), 'Map(UInt32, Int32)')), 10))":
    'Map(UInt32, Int32)\t{1:1,3:1}',
  "numericIndexedVectorToMap(numericIndexedVectorPointwiseGreaterEqual(numericIndexedVectorBuild(CAST(map(1, 1.5, 2, -2.25, 3, 8), 'Map(UInt32, Float64)')), 1.5))":
    'Map(UInt32, Float64)\t{1:1,3:1}',
}));

test('vector operation errors', () => checkErrors({
  'numericIndexedVectorPointwiseAdd(numericIndexedVectorBuild(map(1, 2)))':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function numericIndexedVectorPointwiseAdd doesn't match: passed 1, should be 2"],
  'numericIndexedVectorPointwiseAdd(1, 2)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument for function numericIndexedVectorPointwiseAdd must be a NumericIndexedVector but it has type'],
  "numericIndexedVectorPointwiseAdd(numericIndexedVectorBuild(CAST(map(1, 3), 'Map(UInt32, Int32)')), numericIndexedVectorBuild(CAST(map(1, 3), 'Map(UInt32, Int64)')))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'The nested types in NumericIndexedVector must be the same, but one is (UInt32, Int32), and the other is'],
}));

test('vector states survive the binary formats', () => withEngine(async (engine) => {
  assert.equal(await checkStateFormats(engine, 'SELECT groupNumericIndexedVectorState(toUInt32(number), number * 1.5) AS s' +
    ' FROM numbers(100) GROUP BY number % 3'),
  'AggregateFunction(groupNumericIndexedVector, UInt32, Float64)');
  assert.equal(await checkStateFormats(engine, "SELECT groupNumericIndexedVectorState('BSI', 10, 5)(toUInt8(number), nullIf(number, 3)::Nullable(Float32)) AS s" +
    ' FROM numbers(9) GROUP BY number % 4'),
  "AggregateFunction(groupNumericIndexedVector('BSI', 10, 5), UInt8, Nullable(Float32))");
  assert.equal(await checkStateFormats(engine, 'SELECT groupNumericIndexedVectorState(toUInt32(number), number) AS s' +
    ' FROM numbers(0)'),
  'AggregateFunction(groupNumericIndexedVector, UInt32, UInt64)');
}));
