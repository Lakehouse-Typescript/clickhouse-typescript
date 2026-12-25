import { testCases } from './helpers/sql-cases.mjs';

testCases({
  aggThrow: [
    [
      'SELECT aggThrow(0.)(n) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '0',
    ],
    [
      'SELECT aggThrow(1.)(n) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      ['AGGREGATE_FUNCTION_THROW', 'Aggregate function aggThrow has thrown exception successfully'],
    ],
  ],
  analysisOfVariance: [
    ['select analysisOfVariance(1,number%2) from numbers(3)', '(nan,nan)'],
    ['select analysisOfVariance(number%2,number%2) from numbers(8)', '(nan,nan)'],
    ['select ANOVA(number,number%2), Analysisofvariance(number,number%2) from numbers(5)', '(0,1)\t(0,1)'],
    ['select analysisOfVariance(number*7%11,number%3) from numbers(15)', '(1.4336283185840701,0.2765046548165785)'],
    ['select analysisOfVariance(number*7%11,number%4) from numbers(31)', '(0.37078398871980256,0.7746940446219972)'],
    [
      'select analysisOfVariance(1,2,3)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function analysisOfVariance requires two arguments'],
    ],
    [
      'select analysisOfVariance(1,-1) from numbers(3)',
      ['BAD_ARGUMENTS', 'Second argument of aggregate function analysisOfVariance should be a native unsigned integer'],
    ],
    [
      `select analysisOfVariance('a',1)`,
      ['BAD_ARGUMENTS', 'Aggregate function analysisOfVariance only supports numerical argument types'],
    ],
  ],
  any: [
    [
      'SELECT any(x) RESPECT NULLS, any(x) IGNORE NULLS, anyLast(if(n > 5, NULL, n)) RESPECT NULLS FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '\\N\t1\t\\N',
    ],
  ],
  any_respect_nulls: [
    [
      'SELECT any_respect_nulls(x), anyLast_respect_nulls(if(n > 5, NULL, n)) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '\\N\t\\N',
    ],
  ],
  anyLast_respect_nulls: [
    [
      'SELECT anyLast_respect_nulls(x) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '11',
    ],
  ],
  approx_top_k: [
    [
      'SELECT quantile(0.5)(v), quantiles(0.25, 0.75)(v), approx_top_k(2)(b) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '10.625\t[4.5,15.9375]\t[(0,6,0),(1,6,0)]',
    ],
  ],
  categoricalInformationValue: [
    ['select toTypeName(categoricalInformationValue(1,1)), categoricalInformationValue(1,1)', 'Array(Float64)\t[nan]'],
    ['select categoricalInformationValue(number<5, number%3=0, number%2) from numbers(10)', '[0.08109302162163283,0]'],
    [
      'select categoricalInformationValue(number%5<3, number%7<=3, number%3=0) from numbers(100)',
      '[0.0005321383805647259,0.00026752641473277137]',
    ],
    ['select categoricalInformationValue(true,true)', '[nan]'],
    [
      'select categoricalInformationValue(x,1),hex(categoricalInformationValueState(x,1)), hex(categoricalInformationValueState(1,x)) from (select arrayJoin([0,1,NULL]) as x)',
      '[nan]\t010000000000000000010000000000000000000000000000000200000000000000\t010100000000000000010000000000000001000000000000000100000000000000',
    ],
    [
      'select categoricalInformationValue(toUInt16(1),1)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'All the arguments of aggregate function categoricalInformationValue should be UInt8'],
    ],
    [
      'select categoricalInformationValue(1,toUInt16(1))',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'All the arguments of aggregate function categoricalInformationValue should be UInt8'],
    ],
    [
      'select categoricalInformationValue(1)(1,1)',
      ['AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS', 'Aggregate function categoricalInformationValue cannot have parameters'],
    ],
  ],
  contingency: [
    ['select contingency(number*number%7, number%5) from numbers(100)', '0.0750540665598879'],
    [
      `select hex(contingencyState(toNullable(1),2)), hex(contingencyState('a',toFloat32(2)))`,
      '010100000000000000014769A5692A310962010000000000000001D2D33DBDEA4FD1AC0100000000000000014769A5692A310962D2D33DBDEA4FD1AC0100000000000000\t010000000000000001FAAC03D02C6620240100000000000000011EB5BB43BF09E9E6010000000000000001FAAC03D02C6620241EB5BB43BF09E9E60100000000000000',
    ],
  ],
  covarPopMatrix: [
    [
      'SELECT covarPopMatrix(v, n), covarPopMatrix(v) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '[[50.69097222222223,2.2083333333333335],[2.2083333333333335,11.916666666666666]]\t[[50.69097222222223]]',
    ],
    [
      'SELECT covarPopMatrix()',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function covarPopMatrix requires at least one argument'],
    ],
  ],
  covarSampMatrix: [
    [
      'SELECT covarSampMatrix(v, n) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '[[55.29924242424243,2.409090909090909],[2.409090909090909,13]]',
    ],
    [
      'SELECT covarSampMatrix(v, n, b) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '[[55.29924242424243,2.409090909090909,0.5],[2.409090909090909,13,0.2727272727272727],[0.5,0.2727272727272727,0.2727272727272727]]',
    ],
    [
      'SELECT covarSampMatrix(x, n) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '[[12.75,12.75],[12.75,12.75]]',
    ],
    [
      `SELECT covarSampMatrix('a')`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Aggregate function covarSampMatrix only supports numerical types'],
    ],
  ],
  cramersV: [
    [
      'select toTypeName(cramersV(1,2)), cramersV(number%3, number%2), theilsU(number%3,number%2), contingency(number%3,number%2), cramersVBiasCorrected(number%3,number%2) from numbers(20)',
      'Float64\t0.11952286093343915\t0.00653915404246937\t0.11867816581938512\t0',
    ],
    ['select cramersV(1, 1), theilsU(1,1), contingency(1,1), cramersVBiasCorrected(1,1) from numbers(3)', 'nan\t0\t0\tnan'],
    ['select cramersV(1, 1), theilsU(1,1), contingency(1,1), cramersVBiasCorrected(1,1) from numbers(0)', 'nan\tnan\tnan\tnan'],
    [
      'select cramersV(number, 1), theilsU(number,1), contingency(number,1), cramersVBiasCorrected(number,1) from numbers(5)',
      'nan\t-0\t0\tnan',
    ],
    ['select hex(cramersVState(toNullable(1),NULL::Nullable(UInt8)))', '00'],
    ['select cramersV(1)', ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function cramersV requires two arguments']],
    [
      `select hex(cramersVState((1,'a'),[1,2]))`,
      ['NOT_IMPLEMENTED', 'Method getDataAt is not supported for Tuple(UInt8, String)'],
    ],
    [`select hex(cramersVState(['a'],1))`, ['NOT_IMPLEMENTED', 'Method getDataAt is not supported for Array(String)']],
  ],
  cramersVBiasCorrected: [
    ['select cramersVBiasCorrected(number*number%7, number%5) from numbers(100)', '0'],
    ['select cramersVBiasCorrected(number%7, intDiv(number%7,2)) from numbers(100)', '0.9842509842514764'],
    [
      'select cramersVBiasCorrected(number%4, number%7*number%6),cramersV(number%4, number%7*number%6),contingency(number%4, number%7*number%6),theilsU(number%4, number%7*number%6) from numbers(50)',
      '0.22815411759368615\t0.3884689429775818\t0.5582456168936984\t0.19665878481380197',
    ],
  ],
  entropy: [
    [
      'select toTypeName(entropy(number)), entropy(number%7), hex(entropyState(number%7)) from numbers(20)',
      'Float64\t2.7954618442383214\t07000300000000000000010300000000000000060200000000000000040300000000000000020300000000000000030300000000000000050300000000000000',
    ],
    ['select entropy(NULL), entropy(toNullable(number)) from numbers(3)', '\\N\t1.584962500721156'],
    [
      `select hex(entropyState(toDecimal32(number,2))), hex(entropyState(toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0'))) from numbers(3)`,
      '0327CE54FF1D18F720AE20AE8E61FDAE5F01000000000000006863666865D2A504BE8D583ED71DE94301000000000000003CB6AC6836AE9AD6A42087DA67F06FAD0100000000000000\t01E711B35C04C4F061A0DBD36A00A67B900300000000000000',
    ],
    [
      `select hex(entropyState(true)), hex(entropyState(toDateTime(1))), hex(entropyState(toIPv4('1.2.3.4'))), hex(entropyState(toBFloat16(1))), hex(entropyState(toDate32(1))), hex(entropyState(toDateTime64(1,3)))`,
      '01010100000000000000\t01010000000100000000000000\t01040302010100000000000000\t01803F0100000000000000\t012EB8560569D188411BFC165B33E4DEFF0100000000000000\t017D0F4E09CC03140F3640620EDB0176DD0100000000000000',
    ],
    [
      `select hex(entropyState(toFixedString('ab',2))), hex(entropyState(toNullable('a')))`,
      '012F06B32389C5FD4E919488C482829FAA0100000000000000\t01010B790D4E754BADDE8F56A1E209B2506C0100000000000000',
    ],
    ['select entropy()', ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Incorrect number of arguments for aggregate function entropy']],
    ['select entropy(1)(1)', ['AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS', 'Aggregate function entropy cannot have parameters']],
  ],
  evalMLMethod: [
    [
      `select evalMLMethod(s, 3, 1) from (select stochasticLinearRegressionState(0.01,0.1,3,'SGD')(number*2,number,number%3) as s from numbers(20))`,
      '5.845554013045124',
    ],
    [
      `select evalMLMethod(s, 3, 1) from (select stochasticLogisticRegressionState(0.01,0.1,3,'SGD')(number%2,number,number%3) as s from numbers(20))`,
      '0.5764294889437345',
    ],
    [
      `select evalMLMethod(s, number, 1) from (select stochasticLogisticRegressionState(0.01,0.1,3,'SGD')(number%2,number,number%3) as s from numbers(20)) as a, numbers(3) as b`,
      '0.5060271505525771\n0.5296611796421884\n0.5531629429026642',
    ],
    [
      `select toTypeName(evalMLMethod(s, 1, 1)) from (select stochasticLogisticRegressionState(0.01,0.1,3,'SGD')(number%2,number,number%3) as s from numbers(20))`,
      'Float64',
    ],
  ],
  kolmogorovSmirnovTest: [
    [
      'select toTypeName(kolmogorovSmirnovTest(number, number%2)), kolmogorovSmirnovTest(number, number%2), hex(kolmogorovSmirnovTestState(number, number%2)), toTypeName(kolmogorovSmirnovTestState(number, number%2)) from numbers(10)',
      'Tuple(\\n    d_statistic Float64,\\n    p_value Float64)\t(0.2,1)\t050500000000000000000000000000000040000000000000104000000000000018400000000000002040000000000000F03F000000000000084000000000000014400000000000001C400000000000002240\tAggregateFunction(kolmogorovSmirnovTest, UInt64, UInt8)',
    ],
    [
      `select KolmogorovSmirnovTest('less')(number*number%31,number%3=0) from numbers(1000)`,
      '(0.005313696930463421,0.9828583372570743)',
    ],
    [
      `select KolmogorovSmirnovTest('two-sided','asymp')(number*number%31+number%3,number%3=0) from numbers(1000)`,
      '(0.10122098146050258,0.020962142464199918)',
    ],
    [
      `select KolmogorovSmirnovTest('less','asymp')(number*number%31+number%3,number%3=0) from numbers(1000)`,
      '(0.10122098146050258,0.009578805036827594)',
    ],
    ['select KolmogorovSmirnovTest(number*number%31+number%3,number%3=0) from numbers(20000)', '(0.09686611971809463,0)'],
    [
      'select kolmogorovSmirnovTest(1)(number,number%2) from numbers(10)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Aggregate function kolmogorovSmirnovTest require first parameter to be a String'],
    ],
    [
      `select kolmogorovSmirnovTest('two-sided','exact',1)(number,number%2) from numbers(10)`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function kolmogorovSmirnovTest require two parameter or less'],
    ],
    [
      'select kolmogorovSmirnovTest(1) from numbers(10)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function kolmogorovSmirnovTest requires two arguments'],
    ],
  ],
  kurtPop: [
    ['SELECT kurtPop(toBool(number)), kurtPop(toLowCardinality(number)) from numbers(5)', '3.2499999999999973\t1.7'],
    [
      'SELECT number%3 as k, kurtPop(number), skewSamp(number*number) from numbers(50) group by k with totals order by k',
      '0\t1.7916666666666667\t0.6064661492719373\n1\t1.7916666666666667\t0.5862042331701369\n2\t1.7905882352941176\t0.5623505227786672\n\n0\t1.7990396158463386\t0.6295742847334732',
    ],
    [
      'SELECT number, kurtPop(number) over (order by number rows between 3 preceding and current row), skewPop(number*number) over (order by number) from numbers(10)',
      '0\tnan\tnan\n1\t1\t0\n2\t1.5\t0.5280049792181888\n3\t1.64\t0.6297376093294461\n4\t1.64\t0.6605273785271688\n5\t1.64\t0.6712773405631233\n6\t1.64\t0.6748257910357244\n7\t1.64\t0.6754369040970769\n8\t1.64\t0.6747773849639617\n9\t1.64\t0.6735701055423582',
    ],
  ],
  kurtSamp: [
    [
      'SELECT kurtSamp(x), kurtPop(x), skewSamp(x) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '1.3164167627835448\t1.6660899653979238\t0',
    ],
    [
      'SELECT kurtSamp(v) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12)) WHERE n < 1',
      'nan',
    ],
    [`SELECT kurtSamp('a')`, ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of argument for aggregate function kurtSamp']],
  ],
  mannWhitneyUTest: [
    [
      `select mannWhitneyUTest('greater')(number, number%2),mannWhitneyUTest('less')(number, number%2),mannWhitneyUTest('two-sided',0)(number, number%2),mannWhitneyUTest('two-sided',1)(number, number%2),toTypeName(mannWhitneyUTestState('two-sided',1)(number, number%2)) from numbers(10)`,
      '(10,0.7345653480157459)\t(10,0.33805165701157347)\t(10,0.6015081344405899)\t(10,0.6761033140231469)\tAggregateFunction(mannWhitneyUTest(\\\'two-sided\\\', 1), UInt64, UInt8)',
    ],
    [`select mannWhitneyUTest('greater',2)(number, number%2) from numbers(10)`, '(10,0.7345653480157459)'],
    ['select mannWhitneyUTest(1,number%2) from numbers(20)', '(50,1)'],
    [`select mannWhitneyUTest('greater',true)(number, number%2) from numbers(10)`, '(10,0.7345653480157459)'],
    [
      'select mannWhitneyUTestMerge(s) from (select mannWhitneyUTestState(number*7919%1013,number%7=0) as s from numbers(1000) group by number%3)',
      '(61233,0.9895192583291967)',
    ],
    [
      `select mannWhitneyUTest('greater',1,2)(number, number%2) from numbers(10)`,
      ['TOO_MANY_ARGUMENTS_FOR_FUNCTION', 'Aggregate function mannWhitneyUTest require two parameter or less'],
    ],
    [`select mannWhitneyUTest('a',1)`, ['NOT_IMPLEMENTED', 'Aggregate function mannWhitneyUTest only supports numerical types']],
    [
      'select mannWhitneyUTest(if(number=3,nan,number), number%2) from numbers(10) settings max_execution_time=2',
      ['NOT_IMPLEMENTED', 'Aggregate function mannWhitneyUTest only supports numerical types'],
    ],
  ],
  maxMappedArrays: [
    [
      'SELECT maxMappedArrays([n % 3, 1], [n, 2]) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '([0,1,2],[9,10,11])',
    ],
    [
      `SELECT maxMappedArrays((['a', 'b'], [n, 5])) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))`,
      `(['a','b'],[11,5])`,
    ],
    ['SELECT maxMappedArrays([1, 2], [3])', ['BAD_ARGUMENTS', 'Sizes of keys and values arrays do not match']],
  ],
  meanZTest: [
    ['select meanZTest(0.,0.,0.95)(number,number%2) from numbers(10)', '(nan,0,-1,-1)'],
    ['select meanZTest(1.,2.,0.95)(number,number%2) from numbers(0)', '(nan,0,nan,nan)'],
    ['select meanZTest(5.,2.5,0.5)(number*7%11,number%2) from numbers(15)', '(0,1,-0.6684403925714013,0.6684403925714013)'],
    [
      'select meanZTest(5.,2.5,0.9)(number*3%11,number*5%7<3) from numbers(14)',
      '(-3.5925849560819945,0.0003274138586601293,-5.345438369832226,-1.987894963501108)',
    ],
    [
      'select meanZTest(3.,2.,0.9)(number*4%17,number*5%7<3) from numbers(14)',
      '(3.3665016461206925,0.0007612812784549301,1.4489827226434016,4.217683944023264)',
    ],
    ['select meanZTest(1,2,0.95)(number,number%2) from numbers(10)', ['BAD_GET', 'Bad get: has UInt64, requested Float64']],
    [
      'select meanZTest(-1.,2.,0.95)(number,number%2) from numbers(10)',
      ['BAD_ARGUMENTS', 'Population variance parameters must be larger than or equal to zero in aggregate function meanZTest'],
    ],
    [
      'select meanZTest(inf,2.,0.95)(number,number%2) from numbers(4)',
      ['BAD_ARGUMENTS', 'Aggregate function meanZTest requires finite parameter values'],
    ],
  ],
  nothing: [
    [
      'SELECT nothing(NULL), nothingNull(1), nothingUInt64(1), toTypeName(nothingUInt64(1)), toTypeName(nothingNull(1))',
      '\\N\t\\N\t0\tUInt64\tNullable(Nothing)',
    ],
    ['SELECT toTypeName(nothing(NULL)), toTypeName(nothing(1))', 'Nullable(Nothing)\tUInt8'],
  ],
  rankCorr: [
    ['select rankCorr(1,2) from numbers(5)', '1'],
    ['select rankCorr(1,2) from numbers(1)', 'nan'],
    ['select rankCorr(number,nan) from numbers(3)', 'nan'],
    ['select rankCorr(number,inf) from numbers(3)', '0.5'],
    ['select rankCorr(number%3,number*7%5) from numbers(100)', '0.08365736573657367'],
    ['select rankCorr(1)', ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function rankCorr requires two arguments']],
    [`select rankCorr('a',1)`, ['NOT_IMPLEMENTED', 'Aggregate function rankCorr only supports numerical types']],
    [
      'select rankCorr(1)(1,1)',
      ['AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS', 'Aggregate function rankCorr cannot have parameters'],
    ],
  ],
  regr_avgx: [
    ['SELECT regr_avgx(toFloat32(sin(number)),number), regr_avgx(number%7, -number) from numbers(100)', '49.5\t-49.5'],
    ['SELECT regr_avgx(number,1), regr_avgx(1,number) , regr_avgx(1,1) from numbers(3)', '1\t1\t1'],
    ['SELECT regr_avgx(number,1) , regr_avgx(1.0,1) from numbers(0)', 'nan\tnan'],
    ['SELECT regr_avgx(number,1), regr_avgx(1,number) , regr_avgx(1,1) from numbers(1)', '1\t0\t1'],
  ],
  regr_avgy: [
    [
      'SELECT regr_avgy(toFloat32(sin(number)),number), regr_avgy(number%7, -number) from numbers(100)',
      '0.0037919454369693996\t2.95',
    ],
    ['SELECT regr_avgy(number,1), regr_avgy(1,number) , regr_avgy(1,1) from numbers(3)', '1\t1\t1'],
    ['SELECT regr_avgy(number,1) , regr_avgy(1.0,1) from numbers(0)', 'nan\tnan'],
    ['SELECT regr_avgy(number,1), regr_avgy(1,number) , regr_avgy(1,1) from numbers(1)', '0\t1\t1'],
  ],
  regr_count: [
    ['select toTypeName(regr_countMerge(s)) from (select regr_countState(1,1) as s)', 'UInt64'],
    [
      'select regr_countOrNull(1,1), regr_countIf(1,1,0), regr_countArray([1,2],[3,4]), regr_countOrNull(1,1) from numbers(0)',
      '\\N\t0\t0\t\\N',
    ],
    [
      'select number%3 as k, number%2 as j, regr_count(number,number), regr_slope(number*number,number), regr_sxy(number*number,number) from numbers(50) group by k,j with cube order by k,j,3,4',
      '0\t0\t9\t48\t103680\n0\t0\t17\t48\t176256\n0\t0\t25\t48\t249600\n0\t0\t50\t49\t510212.5\n0\t1\t8\t48\t72576\n0\t1\t25\t50\t260000\n1\t0\t8\t50\t75600\n1\t0\t17\t50\t183600\n1\t1\t9\t50\t108000\n2\t0\t8\t46\t69552\n2\t0\t16\t49\t149940\n2\t1\t8\t52\t78624',
    ],
    [
      'select number%3 as k, number%2 as j, regr_count(number,number), regr_slope(number*number,number), regr_sxy(number*number,number) from numbers(50) group by k,j with rollup order by k,j,3,4',
      '0\t0\t9\t48\t103680\n0\t0\t17\t48\t176256\n0\t0\t50\t49\t510212.5\n0\t1\t8\t48\t72576\n1\t0\t8\t50\t75600\n1\t0\t17\t50\t183600\n1\t1\t9\t50\t108000\n2\t0\t8\t46\t69552\n2\t0\t16\t49\t149940\n2\t1\t8\t52\t78624',
    ],
    [
      `select regr_count('a',[1])`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal types String and Array(UInt8) of arguments for aggregate function regr_count'],
    ],
    ['select regr_count(1)', ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function regr_count requires two arguments']],
  ],
  regr_intercept: [
    [
      'SELECT regr_intercept(toFloat32(sin(number)),number), regr_intercept(number%7, -number) from numbers(100)',
      '0.04711421353115451\t2.8623762376237627',
    ],
    ['SELECT regr_intercept(number,1), regr_intercept(1,number) , regr_intercept(1,1) from numbers(3)', 'nan\t1\tnan'],
    ['SELECT regr_intercept(number,1) , regr_intercept(1.0,1) from numbers(0)', 'nan\tnan'],
    ['SELECT regr_intercept(number,1), regr_intercept(1,number) , regr_intercept(1,1) from numbers(1)', 'nan\tnan\tnan'],
  ],
  regr_r2: [
    ['SELECT regr_r2(number,1) , regr_r2(1.0,1) from numbers(0)', 'nan\tnan'],
    [
      'SELECT regr_r2(v, n), regr_avgx(v, n), regr_avgy(v, x), regr_count(v, x), regr_sxy(v, x) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '0.008073165275713395\t5.5\t11\t9\t-15',
    ],
    [
      'SELECT hex(regr_r2MergeState(s)), regr_r2Merge(s) from (select regr_r2State(sin(number), cos(number)) s from numbers(60) group by number%3 order by number%3) settings max_threads=1',
      '3C00000000000000000000000000F03F000000000000000070182627C1A64DC044BF9AA68807FF3FF4FB1B48B12F5640F071287C3FDC3D408799F598F36F00C0\t0.00002116785877177851',
    ],
    ['select regr_r2(toUInt64(18446744073709551615)-number,number) from numbers(3)', '1'],
    ['select REGR_R2(number,number*number), Regr_count(1,1) from numbers(4)', '0.9183673469387755\t4'],
    [
      'select regr_r2(toBFloat16(1),1)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal types BFloat16 and UInt8 of arguments for aggregate function regr_r2'],
    ],
    [
      `select regr_r2('a',1)`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal types String and UInt8 of arguments for aggregate function regr_r2'],
    ],
    ['select regr_r2(1)', ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function regr_r2 requires two arguments']],
  ],
  regr_slope: [
    [
      'SELECT regr_slope(toFloat32(sin(number)),number), regr_slope(number%7, -number) from numbers(100)',
      '-0.0008751973352360628\t-0.0017701770177017701',
    ],
    ['SELECT regr_slope(number,1), regr_slope(1,number) , regr_slope(1,1) from numbers(3)', 'nan\t0\tnan'],
    ['SELECT regr_slope(number,1) , regr_slope(1.0,1) from numbers(0)', 'nan\tnan'],
    ['SELECT regr_slope(number,1), regr_slope(1,number) , regr_slope(1,1) from numbers(1)', 'nan\tnan\tnan'],
  ],
  regr_sxx: [
    ['SELECT regr_sxx(toFloat32(sin(number)),number), regr_sxx(number%7, -number) from numbers(100)', '83325\t83325'],
    [
      'SELECT number%7 as k, regr_sxx(sin(number),cos(number*number)*k) from numbers(100) group by k with totals order by k',
      '0\t0\n1\t2.8545262292317393\n2\t27.51481163153811\n3\t61.76859435501723\n4\t148.00224185538153\n5\t171.11813695451826\n6\t247.208316296019\n\n0\t674.6850983781812',
    ],
    ['SELECT regr_sxx(number,1), regr_sxx(1,number) , regr_sxx(1,1) from numbers(3)', '0\t2\t0'],
    ['SELECT regr_sxx(number,1) , regr_sxx(1.0,1) from numbers(0)', 'nan\tnan'],
    ['SELECT regr_sxx(number,1), regr_sxx(1,number) , regr_sxx(1,1) from numbers(1)', '0\t0\t0'],
  ],
  regr_sxy: [
    [
      'SELECT regr_sxy(toFloat32(sin(number)),number), regr_sxy(number%7, -number) from numbers(100)',
      '-72.92581795854494\t-147.5',
    ],
    ['SELECT regr_sxy(number,1), regr_sxy(1,number) , regr_sxy(1,1) from numbers(3)', '0\t0\t0'],
    ['SELECT regr_sxy(number,1) , regr_sxy(1.0,1) from numbers(0)', 'nan\tnan'],
    ['SELECT regr_sxy(number,1), regr_sxy(1,number) , regr_sxy(1,1) from numbers(1)', '0\t0\t0'],
  ],
  regr_syy: [
    ['SELECT regr_syy(number,1), regr_syy(1,number) , regr_syy(1,1) from numbers(3)', '2\t0\t0'],
    ['SELECT regr_syy(number,1) , regr_syy(1.0,1) from numbers(0)', 'nan\tnan'],
    ['SELECT regr_syy(number,1), regr_syy(1,number) , regr_syy(1,1) from numbers(1)', '0\t0\t0'],
  ],
  singleValueOrNull: [
    [
      'SELECT singleValueOrNull(b), singleValueOrNull(1), singleValueOrNull(NULL) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '\\N\t1\t\\N',
    ],
    [
      'SELECT singleValueOrNull(x) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12)) WHERE n < 2',
      '1',
    ],
    [
      'SELECT toTypeName(singleValueOrNull(b)), toTypeName(singleValueOrNullState(b)) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      'Nullable(UInt8)\tAggregateFunction(singleValueOrNull, UInt8)',
    ],
    ['SELECT singleValueOrNull([1])', ['ILLEGAL_TYPE_OF_ARGUMENT', 'Nested type Array(UInt8) cannot be inside Nullable type']],
  ],
  skewPop: [
    ['SELECT skewPop(number),skewSamp(number), kurtSamp(number), kurtPop(number) from numbers(0)', 'nan\tnan\tnan\tnan'],
    ['SELECT skewPop(number),skewSamp(number), kurtSamp(number), kurtPop(number) from numbers(1)', 'nan\tnan\tnan\tnan'],
    ['SELECT skewPop(number),skewSamp(number), kurtSamp(number), kurtPop(number) from numbers(2)', '0\t0\t0.25\t1'],
    [
      'SELECT skewPop(x),skewSamp(x), kurtSamp(x), kurtPop(x), toTypeName(kurtPop(x)), hex(kurtPopState(x)) from (select toDecimal64(number*number,3) as x from numbers(100))',
      '0.6440904335963366\t0.6344532708910215\t2.105558854912166\t2.14831022845849\tFloat64\t000000000000594000000000780A144100008064EE0FDD410014873BCD15A9421D7D15F481937743',
    ],
    [
      `SELECT skewPop(x),skewSamp(x), kurtSamp(x), kurtPop(x), toTypeName(kurtPop(x)), hex(kurtPopState(x)) from (select (number*number%7)::Enum8('a'=0,'b'=1,'c'=2,'d'=4) as x from numbers(100))`,
      '0.3268703336765367\t0.32197955681529283\t1.7654383678044185\t1.801283917768002\tFloat64\t00000000000059400000000000A0684000000000006882400000000000F49F400000000000DDBD40',
    ],
  ],
  skewSamp: [
    [
      'SELECT skewSamp(v), kurtSamp(v) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '0.07113821192667162\t1.4734045258510846',
    ],
    [
      'SELECT skewSamp(v) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12)) WHERE n < 1',
      'nan',
    ],
    [
      'SELECT skewSamp(v) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12)) WHERE n < 0',
      'nan',
    ],
    [
      'SELECT hex(skewSampState(v)), toTypeName(skewSampState(v)) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '00000000000028400000000000405E400000000080919C40000000009853DE40\tAggregateFunction(skewSamp, Float64)',
    ],
    [`SELECT skewSamp('a')`, ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of argument for aggregate function skewSamp']],
  ],
  stochasticLinearRegression: [
    ['select stochasticLinearRegression(number*2,number) from numbers(10)', '[0,0]'],
    [
      `select stochasticLinearRegression(0.01,0.1,3,'Nesterov')(number*2,number,number%3) from numbers(20)`,
      '[-42.09080387444034,-1.8471986263254225,-1.8761385200897633]',
    ],
    [
      `select hex(stochasticLinearRegressionState(0.01,0.1,3,'SGD')(number*2,number)) from numbers(5)`,
      '7B14AE47E17AA43F01111111111111B13F01000000000000000285EB51B81E055840E8B4814E1BE83A400200000000000000',
    ],
    ['select stochasticLinearRegression(number,number) from numbers(0)', '[0,0]'],
    [
      `select stochasticLinearRegressionMerge(0.01,0.1,3,'Adam')(s) from (select stochasticLinearRegressionState(0.01,0.1,3,'Adam')(number*2,number) as s from numbers(20) group by number%3 order by number%3)`,
      '[0.01819376162890968,0.019028845690426295]',
    ],
    [
      `select stochasticLinearRegression(0.1,0.1,3,'x')(number,number)  from numbers(10)`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', `Invalid parameter for weights updater. The only supported are 'SGD', 'Momentum' and 'Nesterov'`],
    ],
    [
      `select stochasticLinearRegression('a')(number,number)  from numbers(10)`,
      ['CANNOT_CONVERT_TYPE', 'Cannot convert String to double'],
    ],
    [
      'select stochasticLinearRegression(toDecimal32(number,1),toInt8(number))  from numbers(10)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument 0 of type Decimal(9, 1) must be numeric for aggregate function stochasticLinearRegression'],
    ],
  ],
  stochasticLogisticRegression: [
    [
      `select stochasticLogisticRegression(0.1,0.1,4,'SGD')(if(number%2=1,1,-1),number,number%3) from numbers(20)`,
      '[-0.47445809561605407,-0.027648107008095724,-0.038089749631684496]',
    ],
    [
      `select stochasticLogisticRegression(0.1,0.1,4,'Momentum')(if(number%2=1,1,-1),number,number%3) from numbers(20)`,
      '[-0.4665385456990897,-0.03018106385544855,-0.0388273801838403]',
    ],
    [
      `select stochasticLogisticRegression(0.1,0.1,4,'Adam')(if(number%2=1,1,-1),number,number%3) from numbers(20)`,
      '[0.04045544155125829,-0.13291461128675672,-0.22430826223168024]',
    ],
    [
      `select hex(stochasticLogisticRegressionState(0.01,0.1,3,'Adam')(1,number)) from numbers(5)`,
      '47927C98DE7A843F0147927C98DE7A843F0100000000000000026AFEEB73FF530B408E7B176EB647EF3F020000000000000002989999999999A93F989999999999A93F0200AAF1D24D62303F00AAF1D24D62303F',
    ],
    [
      'select stochasticLogisticRegression(number%2,number,number%3) from numbers(50)',
      '[0.9669495086794527,-0.22666076158366488,2.1880030756528397]',
    ],
  ],
  studentTTest: [
    [
      'select toTypeName(studentTTest(number, number%2)), studentTTest(number, number%2), hex(studentTTestState(number, number%2)), toTypeName(studentTTestState(number, number%2)) from numbers(10)',
      'Tuple(\\n    t_statistic Float64,\\n    p_value Float64)\t(-0.5,0.6305360755569763)\t00000000000014400000000000001440000000000000344000000000000039400000000000005E400000000000A06440\tAggregateFunction(studentTTest, UInt64, UInt8)',
    ],
    ['select studentTTest(1,1.5), studentTTest(toDecimal32(1,2),1)', '(nan,nan)\t(nan,nan)'],
    ['select studentTTest(number,number%2) from numbers(0)', '(nan,nan)'],
    ['select studentTTest(number*7%11,number*5%7<3) from numbers(12)', '(-0.8450731482098295,0.4178301938195777)'],
    ['select studentTTest(0.999)(number*7%11,number*5%7<3) from numbers(3)', '(1.4433756729740645,0.3857222661549801,nan,nan)'],
    [
      'select studentTTest(0.95,1)(number, number%2) from numbers(10)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function studentTTest requires zero or one parameter'],
    ],
    [`select studentTTest('a')(number, number%2) from numbers(10)`, ['BAD_GET', 'Bad get: has String, requested Float64']],
    [
      'select studentTTest(toDecimal32(0.95,2))(number,number%2) from numbers(6)',
      ['BAD_GET', 'Bad get: has Decimal32, requested Float64'],
    ],
  ],
  studentTTestOneSample: [
    [
      'select toTypeName(studentTTestOneSample(number, 3)), studentTTestOneSample(number, 3), hex(studentTTestOneSampleState(number, 3)), studentTTestOneSample(0.95)(number, 3), toTypeName(studentTTestOneSample(0.95)(number, 3)) from numbers(10)',
      'Tuple(\\n    t_statistic Float64,\\n    p_value Float64)\t(1.5666989036012806,0.1516274744876827)\t000000000000244000000000008046400000000000D071400000000000000840\t(1.5666989036012806,0.1516274744876827,2.334149410331831,6.665850589668169)\tTuple(\\n    t_statistic Float64,\\n    p_value Float64,\\n    confidence_interval_low Float64,\\n    confidence_interval_high Float64)',
    ],
    ['select studentTTestOneSample(1,1) from numbers(5)', '(nan,nan)'],
    ['select studentTTestOneSample(1,2) from numbers(5)', '(nan,nan)'],
    ['select studentTTestOneSample(1,2) from numbers(0)', '(nan,nan)'],
    [
      'select studentTTestOneSample(0.95)(number*7%11,2) from numbers(15)',
      '(3.3541019662496847,0.004725243322338365,3.0816444674316656,6.918355532568334)',
    ],
    [
      `select studentTTestOneSample(1,'a')`,
      ['BAD_ARGUMENTS', 'Aggregate function studentTTestOneSample only supports numerical types'],
    ],
    [
      `select studentTTestOneSample('a',1)`,
      ['BAD_ARGUMENTS', 'Aggregate function studentTTestOneSample only supports numerical types'],
    ],
    [
      'select studentTTestOneSample(1.5)(1,2) from numbers(5)',
      ['BAD_ARGUMENTS', 'Confidence level parameter must be between 0 and 1 in aggregate function studentTTestOneSample'],
    ],
  ],
  theilsU: [
    [
      'SELECT theilsU(b, n % 3), contingency(b, n % 3), cramersVBiasCorrected(b, n % 3) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '-0\t0\t0',
    ],
    ['select theilsU(number*number%7, number%5) from numbers(100)', '0.002128459566629797'],
    [
      'select hex(theilsUState(1,2)),hex(cramersVBiasCorrectedState(1,2))',
      '0100000000000000014769A5692A310962010000000000000001D2D33DBDEA4FD1AC0100000000000000014769A5692A310962D2D33DBDEA4FD1AC0100000000000000\t0100000000000000014769A5692A310962010000000000000001D2D33DBDEA4FD1AC0100000000000000014769A5692A310962D2D33DBDEA4FD1AC0100000000000000',
    ],
  ],
  timeSeriesBottomKMasks: [
    [
      'SELECT timeSeriesBottomKMasks(2, 1, [1., 2.])',
      ['UNKNOWN_AGGREGATE_FUNCTION', 'Aggregate function timeSeriesBottomKMasks is in private preview and disabled by default. Enable it with setting enable_time_series_aggregate_functions'],
    ],
  ],
  uniqTheta: [
    [
      'SELECT uniqTheta(n), uniqTheta(b), uniqTheta(n, b), uniqTheta(toString(n % 5)), uniqTheta(x) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '12\t2\t12\t5\t9',
    ],
    [
      'SELECT hex(uniqThetaState(b)), toTypeName(uniqThetaState(b)) FROM (select number n, (number*7919%101)/4 v, number%2 b, if(number%4=0,NULL,number) x from numbers(12))',
      '2002030300001ACC930200000000000000649F00331E40E8035443E83313D70104\tAggregateFunction(uniqTheta, UInt8)',
    ],
  ],
  welchTTest: [
    [
      'select welchTTest(0.95)(number*7919%1013,number%3=0) from numbers(10000)',
      '(0.026327330964860226,0.9789970437422681,-12.000367111945579,12.327087726418526)',
    ],
    ['select welchTTest(0.95)(1,number%2) from numbers(6)', '(nan,nan,nan,nan)'],
    [
      'select welchTTest(0.95)(number*7%11,number*5%7<3) from numbers(9)',
      '(-0.8624688162573727,0.43171252265396715,-8.967381131707562,4.567381131707562)',
    ],
    [
      'select welchTTest(0.99)(number*number*7%11,number*5%7<3) from numbers(15)',
      '(-0.060440810698478384,0.9527771669641976,-5.499572301688396,5.285286587402682)',
    ],
    ['select welchTTest(number+100*(number%2),number%2) from numbers(15)', '(-42.00840252084029,2.8725448826041224e-15)'],
  ],
});
