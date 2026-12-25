import { testCases } from './helpers/sql-cases.mjs';

testCases({
  boundingRatio: [
    [
      'select toTypeName(boundingRatio(number, number*2)), boundingRatio(number, number*2), hex(boundingRatioState(number, number*2+1)), toTypeName(boundingRatioState(number, number*2)) from numbers(5)',
      'Float64\t2\t000000000000000000000000000000F03F00000000000010400000000000002240\tAggregateFunction(boundingRatio, UInt64, UInt64)',
    ],
    ['select boundingRatio(1,2), hex(boundingRatioState(1,2)) from numbers(0)', 'nan\t01'],
    [
      `select boundingRatio(today(),1), boundingRatio(toDecimal32(1,1),1),boundingRatio(toDateTime(1),1), boundingRatio('a'::Enum8('a'=1),2)`,
      'nan\tnan\tnan\tnan',
    ],
    ['select boundingRatio(toDateTime64(number,3),number*3.5) from numbers(3)', '3.5'],
    [
      'select boundingRatioMerge(s), hex(boundingRatioMergeState(s)) from (select boundingRatioState(number*7%10,number*number) as s from numbers(30) group by number%4)',
      '32.111111111111114\t000000000000000000000000000000000000000000000022400000000000107240',
    ],
    ['select boundingRatio(1)', ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function boundingRatio requires two arguments']],
    [
      'select boundingRatio(1)(1,2)',
      ['AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS', 'Aggregate function boundingRatio cannot have parameters'],
    ],
    [`select boundingRatio(toIPv4('1.1.1.1'),1)`, ['NOT_IMPLEMENTED', 'Cannot get the value of IPv4 as Float64']],
  ],
  corrMatrix: [
    ['select corrMatrix(1), covarPopMatrix(1), covarSampMatrix(1)', '[[nan]]\t[[0]]\t[[nan]]'],
    [
      'select corrMatrix(1,2), covarPopMatrix(1,2), covarSampMatrix(1,2) from numbers(0)',
      '[[nan,nan],[nan,nan]]\t[[nan,nan],[nan,nan]]\t[[nan,nan],[nan,nan]]',
    ],
    [
      'select corrMatrix(1,2), covarPopMatrix(1,2), covarSampMatrix(1,2) from numbers(3)',
      '[[nan,nan],[nan,nan]]\t[[0,0],[0,0]]\t[[0,0],[0,0]]',
    ],
    [
      'select corrMatrixMerge(s) from (select corrMatrixState(number,number*7%31,number%5) as s from numbers(30) group by number%4)',
      '[[1,0.12690094466504548,0.16339011369947534],[0.12690094466504548,1,0.044833506009888405],[0.16339011369947534,0.044833506009888405,1]]',
    ],
    ['select corrMatrix(number*7%31,number%5) from numbers(30)', '[[1,0.044833506009888405],[0.044833506009888405,1]]'],
    [`select corrMatrix('a')`, ['ILLEGAL_TYPE_OF_ARGUMENT', 'Aggregate function corrMatrix only supports numerical types']],
    [
      'select corrMatrix(1)(1)',
      ['AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS', 'Aggregate function corrMatrix cannot have parameters'],
    ],
    [
      'select corrMatrix(toInt128(1))',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Aggregate function corrMatrix only supports numerical types'],
    ],
  ],
  covarPopMatrix: [
    [
      'select hex(covarPopMatrixState(number,number)) from numbers(3)',
      '000000000000084000000000000008400000000000000840000000000000144000000000000008400000000000000840000000000000084000000000000014400000000000000840000000000000084000000000000008400000000000001440',
    ],
  ],
  deltaSum: [
    [
      'select toTypeName(deltaSumState(number)), hex(deltaSumState(number)), deltaSum(number) from numbers(5)',
      'AggregateFunction(deltaSum, UInt64)\t04000000000000000000000000000000040000000000000001\t4',
    ],
    ['select toTypeName(deltaSum(toUInt8(number))), hex(deltaSumState(toUInt8(number))) from numbers(5)', 'UInt8\t04000401'],
    ['select deltaSum(toInt8(arrayJoin([-127,127,-3,3,3,125])))', '126'],
    [
      'select hex(deltaSumState(x)) from (select toNullable(number) x from numbers(5))',
      '0104000000000000000000000000000000040000000000000001',
    ],
    [
      'select number, deltaSum(number*7%13) over (order by number rows between 3 preceding and 1 following), deltaSum(number*7%13) over (order by number), deltaSumTimestamp(number*7%13, number) over (partition by number%2 order by number) from numbers(20) order by number',
      '0\t7\t0\t0\n1\t7\t7\t0\n2\t14\t7\t1\n3\t14\t14\t1\n4\t14\t14\t2\n5\t14\t21\t2\n6\t14\t21\t3\n7\t14\t28\t3\n8\t14\t28\t4\n9\t14\t35\t4\n10\t14\t35\t5\n11\t14\t42\t5\n12\t7\t42\t6\n13\t14\t42\t5\n14\t7\t49\t7\n15\t14\t49\t6\n16\t14\t56\t8\n17\t14\t56\t7\n18\t14\t63\t9\n19\t7\t63\t8',
    ],
    [
      `select deltaSum(toDate('2020-01-01'))`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Date of argument for aggregate function deltaSum'],
    ],
    ['select deltaSum()', ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Incorrect number of arguments for aggregate function deltaSum']],
    [
      `select deltaSum(1::Enum8('a'=1))`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type Enum8('a' = 1) of argument for aggregate function deltaSum`],
    ],
  ],
  deltaSumTimestamp: [
    [
      `select toTypeName(deltaSumTimestamp(toFloat32(number),toDateTime(number,'UTC'))), hex(deltaSumTimestampState(toFloat32(number*2),toDateTime(number+1,'UTC'))) from numbers(5)`,
      'Float32\t000000410000000001000000000000410500000001',
    ],
    ['select deltaSumTimestamp(1,1.5)', '0'],
    [
      'select deltaSumTimestampMerge(s), hex(deltaSumTimestampMergeState(s)) from (select intDiv(number,5) as k, deltaSumTimestampState(number*7%13, number) as s from numbers(50) group by k order by k) settings max_threads=1',
      '161\tA100000000000000000005310000000000000001',
    ],
    [
      'select deltaSumTimestampMerge(s), hex(deltaSumTimestampMergeState(s)) from (select intDiv(number,5) as k, deltaSumTimestampState(number*7%13, number) as s from numbers(50) group by k order by k desc) settings max_threads=1',
      '161\tA100000000000000000005310000000000000001',
    ],
    [
      'select deltaSumTimestampMerge(s), hex(deltaSumTimestampMergeState(s)) from (select number as k, deltaSumTimestampState(number*7%13, intDiv(number,3)) as s from numbers(10) group by k order by k) settings max_threads=1',
      '22\t160700000000000000000B030000000000000001',
    ],
    [
      `select deltaSumTimestamp(1,'a')`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of argument for aggregate function deltaSumTimestamp, must be Int, Float, Date, DateTime'],
    ],
    [
      'select deltaSumTimestamp(toInt128(1),1)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Int128 of argument for aggregate function deltaSumTimestamp, this type is not supported'],
    ],
    [
      'select deltaSumTimestamp(true,true), hex(deltaSumTimestampState(true,true))',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Bool of argument for aggregate function deltaSumTimestamp, this type is not supported'],
    ],
  ],
  exponentialMovingAverage: [
    ['select toTypeName(exponentialMovingAverage(1)(1,2))', 'Float64'],
    ['select exponentialMovingAverage(0)(1,2)', '1'],
    ['select exponentialMovingAverage(1.5)(toDecimal32(1,1),2)', '0.3700394750525634'],
    ['select exponentialMovingAverage(1)(toInt256(1),1), exponentialMovingAverage(1)(1,1.5)', '0.5\t0.5'],
    ['select exponentialMovingAverage(3)(number*7%11, number*3%17) from numbers(40)', '9.632541068261647'],
    [
      'select exponentialMovingAverage(1,2)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function exponentialMovingAverage requires exactly one parameter: half decay time'],
    ],
    [`select exponentialMovingAverage('a')(1,2)`, ['CANNOT_CONVERT_TYPE', 'Cannot convert String to double']],
    [
      'select exponentialMovingAverage(1)(1,toDateTime(1))',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Both arguments for aggregate function exponentialMovingAverage must have numeric type, got DateTime'],
    ],
  ],
  exponentialTimeDecayedAvg: [
    ['select toTypeName(exponentialTimeDecayedAvg(10)(1,2) over ())', 'Float64'],
    ['select exponentialTimeDecayedAvg(0)(1,1) over ()', 'nan'],
    ['select exponentialTimeDecayedAvg(-1)(1,1) over ()', '1'],
    [
      'select exponentialTimeDecayedAvg(1)(1,toDateTime(1)) over (), exponentialTimeDecayedAvg(1)(1,toDateTime64(1,3)) over ()',
      '1\t1',
    ],
    [
      'select exponentialTimeDecayedAvg(1,2) over ()',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function exponentialTimeDecayedAvg takes exactly one parameter'],
    ],
    [`select exponentialTimeDecayedAvg('a')(1,2) over ()`, ['CANNOT_CONVERT_TYPE', 'Cannot convert String to double']],
    [`select exponentialTimeDecayedAvg(1)('a',1) over ()`, ['BAD_ARGUMENTS', `Argument 0 must be a number, 'String' given`]],
  ],
  exponentialTimeDecayedCount: [
    [
      'select exponentialTimeDecayedCount(1)(1,1) over ()',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function exponentialTimeDecayedCount takes exactly one argument'],
    ],
    [
      `select exponentialTimeDecayedCount(1)('a') over ()`,
      ['BAD_ARGUMENTS', `Argument 0 must be DateTime, DateTime64 or a number, 'String' given`],
    ],
  ],
  exponentialTimeDecayedMax: [
    [
      'select exponentialTimeDecayedMax(1)(1) over ()',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function exponentialTimeDecayedMax takes exactly two arguments'],
    ],
  ],
  exponentialTimeDecayedSum: [
    [
      'select toTypeName(exponentialTimeDecayedSum(1)(toDecimal32(1.5,2),toDecimal32(1.5,2)) over ()),exponentialTimeDecayedSum(1)(toDecimal32(1.5,2),toDecimal32(1.5,2)) over ()',
      'Float64\t1.5',
    ],
    ['select exponentialTimeDecayedSum(toDecimal32(1.5,1))(1,1) over ()', '1'],
    [
      'select exponentialTimeDecayedSum(1)(toNullable(1),1) over ()',
      ['BAD_ARGUMENTS', `Argument 0 must be a number, 'Nullable(UInt8)' given`],
    ],
    [
      'select exponentialTimeDecayedSum(1.5,2)(1,1) over ()',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function exponentialTimeDecayedSum takes exactly one parameter'],
    ],
    [
      'select exponentialTimeDecayedSumIf(1)(1,1,1) over ()',
      ['BAD_ARGUMENTS', `The function 'exponentialTimeDecayedSum' can only be used as a window function, not as an aggregate function`],
    ],
  ],
  gini: [
    [
      'select toTypeName(gini(number)), gini(number), hex(giniState(number)), toTypeName(giniState(number)) from numbers(5)',
      'Float64\t0.4\t0500000000000000000100000000000000020000000000000003000000000000000400000000000000\tAggregateFunction(gini, UInt64)',
    ],
    ['select gini(1) from numbers(0)', 'nan'],
    ['select gini(arrayJoin([1,nan,3]))', '0.25'],
    ['select gini(number%77/3) from numbers(1000)', '0.33767467467467466'],
    ['select gini(toFloat32(number%77/3)) from numbers(1000)', '0.33767467492883013'],
    ['select gini(-number) from numbers(5)', ['BAD_ARGUMENTS', 'Aggregate function `gini` does not support negative values']],
    ['select gini(arrayJoin([1,inf,3]))', ['BAD_ARGUMENTS', 'Aggregate function `gini` does not support infinite values']],
    [
      'select gini(today())',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Date of argument of aggregate function gini, must be a number'],
    ],
  ],
  histogram: [
    [
      'select toTypeName(histogram(5)(number)), histogram(5)(number), hex(histogramState(5)(number)), toTypeName(histogramState(5)(number)) from numbers(20)',
      'Array(Tuple(Float64, Float64, Float64))\t[(0,3.5,4),(3.5,7.5,4),(7.5,11.75,4.125),(11.75,16,4.625),(16,19,3.25)]\t0000000000000000000000000000334005000000000000F83F000000000000104000000000000016400000000000001040000000000000234000000000000010400000000000002C40000000000000144000000000000032400000000000000840\tAggregateFunction(histogram(5), UInt64)',
    ],
    [
      'select histogram(5)(number), hex(histogramState(5)(number)) from numbers(1)',
      '[(0,0,1)]\t00000000000000000000000000000000010000000000000000000000000000F03F',
    ],
    ['select histogram(5)(toInt128(1))', '[(1,1,1)]'],
    ['select histogram(3)(arrayJoin([1,1,1])), histogram(1)(number) from numbers(4)', '[(1,1,12)]\t[(0,3,12)]'],
    [
      'select number%3 as k, histogram(3)(number*number%1013) from numbers(1000) group by k order by k',
      '0\t[(0,367.4894499762921,113.625),(367.4894499762921,709.3269278452765,111.125),(709.3269278452765,1012,109.25)]\n1\t[(1,304.9696534308604,113.875),(304.9696534308604,626.9030987844546,103.5),(626.9030987844546,1002,115.625)]\n2\t[(4,345.46383177570107,106.125),(345.46383177570107,678.9828571428575,104.125),(678.9828571428575,1012,122.75)]',
    ],
    ['select histogram(0)(number) from numbers(3)', ['BAD_ARGUMENTS', 'Bin count should be positive']],
    [
      'select histogram(5,1)(number) from numbers(3)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function histogram requires single parameter: bins count'],
    ],
    [
      'select histogram(5)(today())',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Date of argument for aggregate function histogram'],
    ],
  ],
  intervalLengthSum: [
    ['select intervalLengthSum(1,2)(1,2)', '1'],
    [
      'select intervalLengthSum(toDate(1),toDate(5)), intervalLengthSum(toDateTime(1),toDateTime(5)), toTypeName(intervalLengthSum(toDateTime(1),toDateTime(5)))',
      '4\t4\tUInt64',
    ],
    [
      'select intervalLengthSum(toInt64(5),toInt64(-3)), intervalLengthSum(toInt64(-5),toInt64(3)), toTypeName(intervalLengthSum(toInt64(-5),toInt64(3)))',
      '8\t8\tUInt64',
    ],
    [
      'select hex(intervalLengthSumState(toUInt32((number*7)%20), toUInt32((number*7)%20+3))) from numbers(8)',
      '0008000000000000000000000003000000070000000A0000000E000000110000000100000004000000080000000B0000000F000000120000000200000005000000090000000C000000',
    ],
    [
      'select hex(intervalLengthSumMergeState(s)) from (select intervalLengthSumState(toUInt8(number*7%20),toUInt8(number*7%20+2)) as s from numbers(9) group by number%3)',
      '0109000000000000000002010302040709080A090B0E100F111012',
    ],
    [
      'select intervalLengthSum(1)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function intervalLengthSum requires two timestamps argument'],
    ],
    [
      'select intervalLengthSum(toInt128(1),toInt128(2))',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Int128 of argument of aggregate function intervalLengthSum, must be native integral type, Date/DateTime or Float'],
    ],
    [
      'select intervalLengthSum(toDate32(1),toDate32(2))',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Date32 of argument of aggregate function intervalLengthSum, must be native integral type, Date/DateTime or Float'],
    ],
  ],
  largestTriangleThreeBuckets: [
    ['select hex(largestTriangleThreeBucketsState(3)(nan,1)), hex(largestTriangleThreeBucketsState(3)(1,nan))', '0000\t0000'],
    [
      'select hex(largestTriangleThreeBucketsMergeState(3)(s)) from (select largestTriangleThreeBucketsState(3)(number*7%5,number) as s from numbers(6) group by number%2)',
      '06060000000000000000000000000000104000000000000008400000000000000040000000000000F03F0000000000000000000000000000000000000000000000400000000000001040000000000000F03F00000000000008400000000000001440',
    ],
  ],
  lttb: [
    ['select lttb(4)(number, number*7%11) from numbers(20)', '[(0,0),(3,10),(17,9),(19,1)]'],
    [
      `select lttb(4)(toDate(number), toDateTime64(number,3,'UTC')), toTypeName(lttb(4)(toDate(number), toDateTime64(number,3,'UTC'))) from numbers(5)`,
      '[(\'1970-01-01\',\'1970-01-01 01:00:00.000\'),(\'1970-01-02\',\'1970-01-01 01:00:01.000\'),(\'1970-01-03\',\'1970-01-01 01:00:02.000\'),(\'1970-01-05\',\'1970-01-01 01:00:04.000\')]\tArray(Tuple(Date, DateTime64(3)))',
    ],
    ['select lttb(4)(1,1) from numbers(0)', '[]'],
    ['select lttb(5)(number, number*7%11) from numbers(16)', '[(0,0),(3,10),(5,2),(11,0),(15,6)]'],
    [
      'select lttb(12)(number/3, number*7919%1013/7) from numbers(333)',
      '[(0,0),(3.6666666666666665,143.42857142857142),(12.666666666666666,8.714285714285714),(25.666666666666668,135.71428571428572),(34.666666666666664,1),(45.666666666666664,141.85714285714286),(58.333333333333336,5.857142857142857),(67.66666666666667,134.14285714285714),(78.33333333333333,12),(91.33333333333333,139),(100.33333333333333,4.285714285714286),(110.66666666666667,53.285714285714285)]',
    ],
    [
      `select lttb('a')(number, number*7%11) from numbers(20)`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Aggregate function largestTriangleThreeBuckets require first parameter to be a UInt64'],
    ],
    [
      'select lttb(3.5)(number, number*7%11) from numbers(20)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Aggregate function largestTriangleThreeBuckets require first parameter to be a UInt64'],
    ],
    [
      'select lttb(3)(number) from numbers(20)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function largestTriangleThreeBuckets requires two arguments'],
    ],
  ],
  maxIntersections: [
    ['select maxIntersections(1,1), maxIntersectionsPosition(1,1) from numbers(3)', '0\t0'],
    [
      `select maxIntersections(a,b), maxIntersectionsPosition(a,b) from values('a Nullable(Int32), b Nullable(Int32)',(1,3),(2,NULL),(NULL,4),(NULL,NULL),(3,2),(3,3))`,
      '1\t1',
    ],
    [
      'select maxIntersections(5,1),hex(maxIntersectionsState(5,1)), maxIntersections(nan,1.)',
      '0\t02050000000000000001000000000000000100000000000000FFFFFFFFFFFFFFFF\t0',
    ],
    ['select maxIntersections(true,true)', '0'],
    [
      'select hex(maxIntersectionsMergeState(s)) from (select maxIntersectionsState(toUInt8(number*7%5),toUInt8(number*7%5+2)) as s from numbers(6) group by number%3)',
      '0C000000000000000001000000000000000200000000000000FFFFFFFFFFFFFFFF010000000000000001000000000000000300000000000000FFFFFFFFFFFFFFFF020000000000000001000000000000000400000000000000FFFFFFFFFFFFFFFF030000000000000001000000000000000500000000000000FFFFFFFFFFFFFFFF040000000000000001000000000000000600000000000000FFFFFFFFFFFFFFFF000000000000000001000000000000000200000000000000FFFFFFFFFFFFFFFF',
    ],
    [
      `select maxIntersections(1,'a')`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'maxIntersections: second argument must be represented by integer'],
    ],
    [
      'select maxIntersections(toDecimal32(1,1),1)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal types Decimal(9, 1) and UInt8 of argument for aggregate function maxIntersections'],
    ],
    [
      'select maxIntersections(number*7%31,number*7%31+number%5), maxIntersectionsPosition(number*7%31,number*7%31+number%5) from numbers(100)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'maxIntersections: arguments must have the same type'],
    ],
  ],
  maxIntersectionsPosition: [
    [
      'select maxIntersectionsPosition(toUInt8(1),toInt32(1))',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'maxIntersectionsPosition: arguments must have the same type'],
    ],
  ],
  nonNegativeDerivative: [
    ['select toTypeName(nonNegativeDerivative(1,toDateTime(1)) over ())', 'Float64'],
    [
      'select number, nonNegativeDerivative(number*3%7, toDateTime64(number/2,3), interval 3 second) over (order by number) from numbers(5)',
      '0\t0\n1\t18\n2\t18\n3\t0\n4\t18',
    ],
    ['select nonNegativeDerivative(1,toDateTime(1),interval 0 second) over ()', '0'],
    [
      'select number, nonNegativeDerivative(number, toDateTime(5)) over (order by number) from numbers(5)',
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0',
    ],
    [
      'select nonNegativeDerivative(toDecimal32(1,1),toDateTime(1)) over (),nonNegativeDerivative(toInt128(1),toDateTime(1)) over (),nonNegativeDerivative(true,toDateTime(1)) over ()',
      '0\t0\t0',
    ],
    [
      'select nonNegativeDerivative(1,toDateTime(1))',
      ['BAD_ARGUMENTS', `The function 'nonNegativeDerivative' can only be used as a window function, not as an aggregate function`],
    ],
    [
      'select nonNegativeDerivative(1) over ()',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function nonNegativeDerivative takes 2 or 3 arguments'],
    ],
    [`select nonNegativeDerivative('a',toDateTime(1)) over ()`, ['BAD_ARGUMENTS', `Argument 0 must be a number, 'String' given`]],
  ],
  sequenceNextNode: [
    [
      `select sequenceNextNode('forward','head')(toUInt64(number*3000000000),toString(number),1,1) from numbers(4) settings enable_funnel_functions=1`,
      '3',
    ],
    [
      `select sequenceNextNode('forward')(ts,action,action='A',1) from values('ts DateTime, id UInt8, action String', ('1970-01-01 09:00:00',1,'A'),('1970-01-01 09:00:01',1,'B'),('1970-01-01 09:00:02',1,'C'),('1970-01-01 09:00:03',1,'D'),('1970-01-01 09:00:04',1,'B'),('1970-01-01 09:00:05',1,'E')) settings enable_funnel_functions=1`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Aggregate function 'sequenceNextNode' requires 2 parameters (direction, head)`],
    ],
    [
      `select sequenceNextNode('forward','head')(ts,1,action='A',1) from values('ts DateTime, id UInt8, action String', ('1970-01-01 09:00:00',1,'A'),('1970-01-01 09:00:01',1,'B'),('1970-01-01 09:00:02',1,'C'),('1970-01-01 09:00:03',1,'D'),('1970-01-01 09:00:04',1,'B'),('1970-01-01 09:00:05',1,'E')) settings enable_funnel_functions=1`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of second argument of aggregate function sequenceNextNode, must be String'],
    ],
    [
      `select sequenceNextNode('forward','head')(ts,action) from values('ts DateTime, id UInt8, action String', ('1970-01-01 09:00:00',1,'A'),('1970-01-01 09:00:01',1,'B'),('1970-01-01 09:00:02',1,'C'),('1970-01-01 09:00:03',1,'D'),('1970-01-01 09:00:04',1,'B'),('1970-01-01 09:00:05',1,'E')) settings enable_funnel_functions=1`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function sequenceNextNode requires at least 3 arguments'],
    ],
  ],
  sparkbar: [
    [
      'select toTypeName(sparkbar(9)(number,number)), sparkbar(9)(number,number), hex(sparkbarState(9)(number,number)), toTypeName(sparkbarState(9)(number,number)) from numbers(5)',
      'String\t ▂ ▄ ▆ █ \t00000000000000000400000000000000000000000000000004000000000000000401000000000000000100000000000000040000000000000004000000000000000300000000000000030000000000000002000000000000000200000000000000\tAggregateFunction(sparkbar(9), UInt64, UInt64)',
    ],
    ['select sparkbar(4)(number,number) from numbers(7)', '▂▃▅█'],
    [
      'select hex(sparkbarState(5)(toUInt8(number),toFloat32(1.5))) from numbers(3)',
      '00020000C03F0000C03F03000000C03F010000C03F020000C03F',
    ],
    ['select sparkbar(5)(number*number,number) from numbers(10)', '▂▄▅▇█'],
    [
      'select sparkbar(50)(number%100,toUInt8(number%77)),sparkbar(50)(number%100,toInt8(number%77)),sparkbar(50)(number%100,toFloat32(number%77/3)),sparkbar(50)(number%100,number%77/3) from numbers(400)',
      '████▃▃▄▄▄███████▄▄█████████▄███████████████▃▃▄▄███\t██████████████████████████████████████████████████\t▅▆▆▆▄▄▄▅▅▅▅▆▆▆▆▅▄▅▅▅▅▆▆▆▇▇▇▅▅▅▆▆▆▆▇▇▇█▆▅▆▆▅▄▄▄▅▅▅▆\t▅▆▆▆▄▄▄▅▅▅▅▆▆▆▆▅▄▅▅▅▅▆▆▆▇▇▇▅▅▅▆▆▆▆▇▇▇█▆▅▆▆▅▄▄▄▅▅▅▆',
    ],
    ['select sparkbar(1025)(number,number) from numbers(10)', ['BAD_ARGUMENTS', 'Parameter width must be in range [2, 1024]']],
    [
      'select sparkbar()(number,1) from numbers(10)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `The number of params does not match for aggregate function 'sparkbar', expected 1 or 3, got 0`],
    ],
    ['select sparkbar(5.5)(number,number) from numbers(10)', ['BAD_GET', 'Bad get: has Float64, requested UInt64']],
  ],
  timeSeriesBottomKMasks: [
    [
      'select hex(timeSeriesBottomKMasksState(2,s.1,s.2)) from (SELECT arrayJoin([(1, [10., 1., NULL],7), (2, [20., 2., 2.],5), (3, [30., NULL, 1.],3)]::Array(Tuple(UInt64, Array(Nullable(Float64)), UInt64))) AS s) settings enable_time_series_aggregate_functions=1',
      '0101030200000000000000020000000000000002000000000000000200000000000034400200000000000000000000000000244001000000000000000200000000000000400200000000000000000000000000F03F01000000000000000200000000000000400200000000000000000000000000F03F0300000000000000',
    ],
    [
      'select hex(timeSeriesBottomKMasksState(1,s.1,s.2)) from (SELECT arrayJoin([(1, [10., 1., NULL],7), (2, [20., 2., 2.],5), (3, [30., NULL, 1.],3)]::Array(Tuple(UInt64, Array(Nullable(Float64)), UInt64))) AS s) settings enable_time_series_aggregate_functions=1',
      '010103010000000000000001000000000000000100000000000000010000000000002440010000000000000001000000000000F03F010000000000000001000000000000F03F0300000000000000',
    ],
    [
      `select hex(timeSeriesBottomKMasksState(3,s.1,s.2)) from (select arrayJoin(CAST([(1,[5.]),(2,[3.]),(3,[4.]),(4,[1.]),(5,[7.]),(6,[6.]),(7,[2.])],'Array(Tuple(UInt64,Array(Float64)))')) as s) settings enable_time_series_aggregate_functions=1`,
      '01010103000000000000000300000000000008400200000000000000000000000000F03F040000000000000000000000000000400700000000000000',
    ],
  ],
  timeSeriesLimitKMasks: [
    [
      `select hex(timeSeriesLimitKMasksState(3,s.1,toUInt64(s.1*7%11),s.2)) from (select arrayJoin(CAST([(1,[5.]),(2,[3.]),(3,[4.]),(4,[1.]),(5,[7.]),(6,[6.]),(7,[2.])],'Array(Tuple(UInt64,Array(Float64)))')) as s) settings enable_time_series_aggregate_functions=1`,
      '010101030000000000000003050000000000000007000000000000000200000000000000050000000000000003000000000000000200000000000000',
    ],
    [
      `select timeSeriesLimitKMasks(3,s.1,'a',s.2) from (select arrayJoin(CAST([(1,[5.]),(2,[3.])],'Array(Tuple(UInt64,Array(Float64)))')) as s) settings enable_time_series_aggregate_functions=1`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of 3rd argument (sampling_key) for aggregate function timeSeriesLimitKMasks, expected UInt64'],
    ],
    [
      `select timeSeriesLimitKMasks(3,s.1,toUInt32(1),s.2) from (select arrayJoin(CAST([(1,[5.]),(2,[3.])],'Array(Tuple(UInt64,Array(Float64)))')) as s) settings enable_time_series_aggregate_functions=1`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt32 of 3rd argument (sampling_key) for aggregate function timeSeriesLimitKMasks, expected UInt64'],
    ],
    [
      `select timeSeriesLimitKMasks(3,s.1,s.2) from (select arrayJoin(CAST([(1,[5.]),(2,[3.])],'Array(Tuple(UInt64,Array(Float64)))')) as s) settings enable_time_series_aggregate_functions=1`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function timeSeriesLimitKMasks requires 4 arguments: timeSeriesLimitKMasks(k, key, sampling_key, values)'],
    ],
  ],
  timeSeriesTopKMasks: [
    [
      `select hex(timeSeriesTopKMasksState(1,s.1,s.2)) from (select arrayJoin(CAST([(7,[1.5])],'Array(Tuple(UInt64,Array(Float64)))')) as s) settings enable_time_series_aggregate_functions=1`,
      '010101010000000000000001000000000000F83F0700000000000000',
    ],
    [
      'select timeSeriesTopKMasks([1,2,0],s.1,s.2) from (SELECT arrayJoin([(1, [10., 1., NULL],7), (2, [20., 2., 2.],5), (3, [30., NULL, 1.],3)]::Array(Tuple(UInt64, Array(Nullable(Float64)), UInt64))) AS s) settings enable_time_series_aggregate_functions=1',
      '[(1,[0,1,0]),(2,[0,1,0]),(3,[1,0,0])]',
    ],
    [
      'select timeSeriesTopKMasks(0,s.1,s.2),hex(timeSeriesTopKMasksState(0,s.1,s.2)) from (SELECT arrayJoin([(1, [10., 1., NULL],7), (2, [20., 2., 2.],5), (3, [30., NULL, 1.],3)]::Array(Tuple(UInt64, Array(Nullable(Float64)), UInt64))) AS s) settings enable_time_series_aggregate_functions=1',
      '[]\t010103000000000000000000000000000000000000000000000000000000',
    ],
    [
      `select timeSeriesTopKMasks(1,s.1,s.2) from (select arrayJoin(CAST([(7,[1.5,nan,1]),(7,[1.6,nan,2]),(3,[1,1,2])],'Array(Tuple(UInt64,Array(Float64)))')) as s) settings enable_time_series_aggregate_functions=1`,
      '[(3,[0,1,1]),(7,[1,0,0])]',
    ],
    [
      'select timeSeriesTopKMasksMerge(s) from (select timeSeriesTopKMasksState(2,number,[toFloat64(number*number%7),toFloat64(number*number%5)]) as s from numbers(10) group by number%3) settings enable_time_series_aggregate_functions=1',
      '[(2,[1,1]),(3,[0,1]),(5,[1,0])]',
    ],
    [
      'select timeSeriesTopKMasks(2,s.1) from (SELECT arrayJoin([(1, [10., 1., NULL],7), (2, [20., 2., 2.],5), (3, [30., NULL, 1.],3)]::Array(Tuple(UInt64, Array(Nullable(Float64)), UInt64))) AS s) settings enable_time_series_aggregate_functions=1',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function timeSeriesTopKMasks requires 3 arguments: timeSeriesTopKMasks(k, key, values)'],
    ],
    [
      'select timeSeriesTopKMasksMerge(s) from (select timeSeriesTopKMasksState(number%3+1,number,[toFloat64(number*number%7),toFloat64(number*number%5)]) as s from numbers(10) group by number%3) settings enable_time_series_aggregate_functions=1',
      ['BAD_ARGUMENTS', 'Cannot merge states of aggregate function timeSeriesTopKMasks created with different arguments: the sizes of the `values` arrays and the values of `k` must be the same for all rows'],
    ],
    [
      'select hex(timeSeriesTopKMasksState(12,number,[toFloat64(number*number*7919%101)])),hex(timeSeriesBottomKMasksState(12,number,[toFloat32(number*number*7919%101)])),hex(timeSeriesLimitKMasksState(12,number,number*number*7919%101,[toFloat64(1)])) from numbers(60) settings enable_time_series_aggregate_functions=1',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of 3rd argument (sampling_key) for aggregate function timeSeriesLimitKMasks, expected UInt64'],
    ],
  ],
});
