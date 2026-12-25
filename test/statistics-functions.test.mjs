import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

test('sample sizes of experiments', () => checkAnswers({
  'minSampleSizeConversion(0.25, 0.03, 0.80, 0.05)':
    'Tuple(\\n    minimum_sample_size Float64,\\n    detect_range_lower Float64,\\n    detect_range_upper ' +
      'Float64)\t(3396.077603219163,0.22,0.28)',
  'minSampleSizeConversion(0.9, 0.05, 0.9, 0.05)':
    'Tuple(\\n    minimum_sample_size Float64,\\n    detect_range_lower Float64,\\n    detect_range_upper ' +
      'Float64)\t(581.0820538344756,0.85,0.9500000000000001)',
  'minSampleSizeConversion(0.9, 0.1, 1.95, 0.01)':
    'Tuple(\\n    minimum_sample_size Float64,\\n    detect_range_lower Float64,\\n    detect_range_upper ' +
      'Float64)\t(nan,nan,nan)',
  'minSampleSizeContinuous(112.25, 21.1, 0.03, 0.80, 0.05)':
    'Tuple(\\n    minimum_sample_size Float64,\\n    detect_range_lower Float64,\\n    detect_range_upper ' +
      'Float64)\t(616.2931945826209,108.8825,115.6175)',
  'minSampleSizeContinuous(20., 10., 0.05, nan, 0.05)':
    'Tuple(\\n    minimum_sample_size Float64,\\n    detect_range_lower Float64,\\n    detect_range_upper ' +
      'Float64)\t(nan,nan,nan)',
  'minSampleSizeContinuous(112.25, 0, 0.03, 0.80, 0.05)':
    'Tuple(\\n    minimum_sample_size Float64,\\n    detect_range_lower Float64,\\n    detect_range_upper Float64)\t(0,' +
      '108.8825,115.6175)',
  'SELECT minSampleSizeConversion(0.1 * (number + 1), 0.01, 0.8, 0.05).1 FROM numbers(3)':
    '14750.790469044938 | 25582.244525675207 | 33274.14667264979',
}));

test('sample size errors', () => checkErrors({
  'minSampleSizeConversion()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function minSampleSizeConversion doesn't match: passed 0, should be 4"],
  "minSampleSizeConversion('x', 0.03, 0.80, 0.05)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'p1' to function 'minSampleSizeConversion'. Expected:"],
  'minSampleSizeContinuous(20., 10., 0.05, 0.8)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function minSampleSizeContinuous doesn't match: passed 4, should be 5"],
  "minSampleSizeContinuous('x', 21.1, 0.03, 0.80, 0.05)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'baseline' to function 'minSampleSizeContinuous'."],
  'minSampleSizeConversion(toNullable(0.9), 0.05, 0.9, 0.05)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'p1' to function 'minSampleSizeConversion'. Expected:"],
}));

test('two proportions are compared', () => checkAnswers({
  "proportionsZTest(10, 11, 100, 101, 0.95, 'unpooled')":
    'Tuple(\\n    z_statistic Float64,\\n    p_value Float64,\\n    confidence_interval_low Float64,\\n    ' +
      'confidence_interval_high Float64)\t(-0.20656724435948853,0.8363478437079654,-0.09345975390115283,' +
      '0.07563797172293502)',
  "proportionsZTest(10, 11, 100, 101, 0.95, 'pooled')":
    'Tuple(\\n    z_statistic Float64,\\n    p_value Float64,\\n    confidence_interval_low Float64,\\n    ' +
      'confidence_interval_high Float64)\t(-0.20650660711849533,0.8363952042359353,-0.09345975390115283,' +
      '0.07563797172293502)',
  "proportionsZTest(30, 11, 100, 101, 0.9, 'pooled')":
    'Tuple(\\n    z_statistic Float64,\\n    p_value Float64,\\n    confidence_interval_low Float64,\\n    ' +
      'confidence_interval_high Float64)\t(3.361574426510562,0.0007749946757920068,0.10008715653226263,' +
      '0.28209106128951955)',
  "proportionsZTest(10, 0, 100, 0, 0.95, 'unpooled')":
    'Tuple(\\n    z_statistic Float64,\\n    p_value Float64,\\n    confidence_interval_low Float64,\\n    ' +
      'confidence_interval_high Float64)\t(nan,nan,nan,nan)',
  "proportionsZTest(0, 0, 0, 0, 0.95, 'unpooled')":
    'Tuple(\\n    z_statistic Float64,\\n    p_value Float64,\\n    confidence_interval_low Float64,\\n    ' +
      'confidence_interval_high Float64)\t(nan,nan,nan,nan)',
  "SELECT round(proportionsZTest(number * 10, 11, 100, 101, 0.95, 'pooled').1, 6) FROM numbers(3)": 'nan | -0.206507 | 1.787804',
}));

test('proportion errors', () => checkErrors({
  "proportionsZTest(10, 11, 100, 101, 0.95, 'other')":
    ['BAD_ARGUMENTS', 'The sixth argument String of function proportionsZTest must be equal to `pooled` or `unpooled`'],
  "proportionsZTest(-10, 11, 100, 101, 0.95, 'pooled')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'The 1th Argument of function proportionsZTest must be an unsigned integer'],
  "proportionsZTest(10.5, 11, 100, 101, 0.95, 'pooled')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'The 1th Argument of function proportionsZTest must be an unsigned integer'],
  'proportionsZTest(10, 11, 100, 101, 0.95)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function proportionsZTest doesn't match: passed 5, should be 6"],
  "proportionsZTest(10, 11, 100, 101, 'x', 'pooled')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'The fifth argument String of function proportionsZTest should be a float,'],
}));

test('time series are decomposed', () => checkAnswers({
  'seriesDecomposeSTL([10.1, 20.45, 40.34, 10.1, 20.45, 40.34, 10.1, 20.45, 40.34, 10.1, 20.45, 40.34], 3)':
    'Array(Array(Float32))\t[[-13.529999,-3.1799996,16.71,-13.53,-3.1799996,16.71,-13.53,-3.1799996,16.710001,' +
      '-13.530001,-3.180001,16.710001],[23.63,23.63,23.630003,23.630001,23.630001,23.630001,23.630001,23.630001,' +
      '23.630001,23.630001,23.630001,23.629997],[0,0.0000019073486,-0.0000019073486,0,0,0,0,0,-0.0000019073486,0,0,' +
      '0.0000019073486],[10.1,20.449999,40.340004,10.100001,20.45,40.34,10.100001,20.45,40.340004,10.1,20.45,' +
      '40.339996]]',
  'seriesDecomposeSTL([1, 2, 3, 4, 5, 6], 2)':
    'Array(Array(Float32))\t[[-0.0669184,0.006906718,-0.0011058226,0.0011059642,-0.006906718,0.066918135],[1.0437887,' +
      '2.0241039,3.0056496,3.9943502,4.975896,5.956211],[0.023129702,-0.031010628,-0.0045437813,0.0045437813,' +
      '0.031010628,-0.023129463],[0.9768703,2.0310106,3.0045438,3.9954562,4.9689894,6.0231295]]',
  'SELECT arrayMap(x -> round(x, 3), seriesDecomposeSTL(arrayMap(x -> (x % 4 = 0) * 5. + x, range(12)), 4)[2])':
    '[1.323,2.302,3.283,4.264,5.247,6.245,7.255,8.253,9.236,10.217,11.198,12.177]',
  'seriesOutliersDetectTukey([-3, 2, 15, 3, 5, 6, 4, 5, 12, 45, 12, 3, 3, 4, 5, 6])':
    'Array(Float64)\t[0,0,0,0,0,0,0,0,0,27,0,0,0,0,0,0]',
  'seriesOutliersDetectTukey([-3, 2, 15, 3, 5, 6, 4, 5, 12, 45, 12, 3, 3, 4, 5, 6], 0.2, 0.8, 1.5)':
    'Array(Float64)\t[0,0,0,0,0,0,0,0,0,19.5,0,0,0,0,0,0]',
  'seriesOutliersDetectTukey([1, 2, 3, 4, 50]::Array(Int8))': 'Array(Float64)\t[0,0,0,0,43]',
  'seriesPeriodDetectFFT([1, 4, 6, 1, 4, 6, 1, 4, 6, 1, 4, 6, 1, 4, 6, 1, 4, 6, 1, 4, 6])': 'Float64\t3',
  'seriesPeriodDetectFFT(arrayMap(x -> abs((x % 6) - 3), range(1000)))': 'Float64\t6',
  'seriesPeriodDetectFFT([1., inf, 1., 2., 1.])': 'Float64\t2',
  'seriesPeriodDetectFFT([1, 1])': 'Float64\tnan',
  'SELECT seriesPeriodDetectFFT(arrayMap(x -> (x % (number + 2)) * 1.5, range(50))) FROM numbers(4)': '5 | 3 | 4 | 5',
}));

test('time series errors', () => checkErrors({
  'seriesDecomposeSTL([1, 2, 3, 4, 5], -1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'period' to function 'seriesDecomposeSTL'. Expected:"],
  'seriesDecomposeSTL([1, 2, 3], 2)': ['BAD_ARGUMENTS', 'At least four data points are needed for function seriesDecomposeSTL'],
  'seriesDecomposeSTL([1, NULL, 3, 4, 5], 2)':
    ['ILLEGAL_COLUMN', 'Illegal column Array(Nullable(UInt8)) of first argument of function seriesDecomposeSTL'],
  "seriesDecomposeSTL([1, 2, 3, 4], 'x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'period' to function 'seriesDecomposeSTL'. Expected:"],
  'seriesDecomposeSTL([1, 2, 3, 4])':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function seriesDecomposeSTL doesn't match: passed 1, should be 2"],
  'seriesOutliersDetectTukey()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function seriesOutliersDetectTukey needs either 1 or 4 arguments; passed 0'],
  'seriesOutliersDetectTukey(5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'time_series' to function 'seriesOutliersDetectTukey'."],
  'seriesOutliersDetectTukey([1, 2, 3])':
    ['BAD_ARGUMENTS', 'At least four data points are needed for function seriesOutliersDetectTukey'],
  'seriesOutliersDetectTukey([1, 2, 3, 4, 5], 0.9, 0.1, 1.5)':
    ['BAD_ARGUMENTS', 'The third argument of function seriesOutliersDetectTukey must be in range [0.02, 0.98]'],
  'seriesOutliersDetectTukey([1, 2, 3, 4, 5], 0.1, 0.9)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function seriesOutliersDetectTukey needs either 1 or 4 arguments; passed 3'],
  'seriesOutliersDetectTukey([1, 2, 3, 4, 5], 0.1, 0.9, -1.5)':
    ['BAD_ARGUMENTS', 'The fourth argument of function seriesOutliersDetectTukey must be a non-negative number'],
  'seriesPeriodDetectFFT(5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'time_series' to function 'seriesPeriodDetectFFT'."],
  "seriesPeriodDetectFFT(['x'])":
    ['ILLEGAL_COLUMN', 'Illegal column Array(String) of first argument of function seriesPeriodDetectFFT'],
  'seriesPeriodDetectFFT()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function seriesPeriodDetectFFT doesn't match: passed 0, should be 1"],
}));

test('vectors are assigned to the nearest centroid', () => checkAnswers({
  'assignCentroid([1.0, 2.0], [[0.0, 0.0], [1.0, 2.5]])': 'UInt32\t1',
  'assignCentroid([4.0, 5.0]::Array(Float32), [[0.0, 0.0], [1.0, 2.5], [5.0, 5.0]]::Array(Array(Float32)))': 'UInt32\t2',
  'SELECT assignCentroid([number / 3, number / 2], [[0.0, 0.0], [1.0, 2.0], [3., 3.], [5., 6.]]) FROM numbers(6)':
    '0 | 0 | 1 | 1 | 1 | 1',
  '__divideIntegers(7, 2)': 'UInt8\t3',
  '__divideIntegers(-7, 2)': 'Int8\t-3',
  'SELECT __divideIntegers(number, 2) FROM numbers(4)': '0 | 0 | 1 | 1',
}));

test('centroid errors', () => checkErrors({
  'assignCentroid([1.0, 2.0], []::Array(Array(Float32)))': ['BAD_ARGUMENTS', 'assignCentroid: centroids array is empty'],
  'assignCentroid([1.0, 2.0], [[]]::Array(Array(Float32)))': ['BAD_ARGUMENTS', 'assignCentroid: centroids have zero dimension'],
  'assignCentroid([1.0], [[1.0, 2.0]])':
    ['SIZES_OF_ARRAYS_DONT_MATCH', 'assignCentroid: input vector has 1 dimensions but centroids have 2'],
  'assignCentroid(5, [[1.0, 2.0]])': ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument of assignCentroid must be an array of floats'],
  'assignCentroid([1.0])':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function assignCentroid doesn't match: passed 1, should be 2"],
  '__divideIntegers(1, 0)': ['ILLEGAL_DIVISION', 'Division by zero'],
  '__divideIntegers(1)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function __divideIntegers doesn't match: passed 1, should be 2"],
}));
