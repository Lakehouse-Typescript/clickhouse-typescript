import { testCases } from './helpers/sql-cases.mjs';

testCases({
  aggThrow: [
    [
      'SELECT aggThrow(0.)(number), toTypeName(aggThrowState(0.)(number)), hex(aggThrowState(0.)(number)) from numbers(3)',
      '0\tAggregateFunction(aggThrow(0.), UInt64)\t00',
    ],
    ['SELECT aggThrow(1.)(1)', ['AGGREGATE_FUNCTION_THROW', 'Aggregate function aggThrow has thrown exception successfully']],
    ['SELECT aggThrow(1)(1)', ['BAD_GET', 'Bad get: has UInt64, requested Float64']],
    [
      'SELECT aggThrow(0.,1)(1)',
      ['TOO_MANY_ARGUMENTS_FOR_FUNCTION', 'Aggregate function aggThrow cannot have more than one parameter'],
    ],
  ],
  any: [
    [
      'SELECT any(number) RESPECT NULLS, any(if(number=0,NULL,number)) RESPECT NULLS, anyLast(if(number=0,NULL,number)) RESPECT NULLS, any(if(number=0,NULL,number)) IGNORE NULLS FROM numbers(3)',
      '0\t\\N\t2\t1',
    ],
  ],
  any_respect_nulls: [
    [
      'SELECT hex(any_respect_nullsState(x)), hex(any_respect_nullsState(number)), hex(any_respect_nullsState(toString(number))), hex(anyLast_respect_nullsState(x)), toTypeName(any_respect_nullsState(x)) FROM (SELECT if(number%2=0, NULL, number) AS x, number, toUInt8(number%2) AS c FROM numbers(5))',
      '02\t030000000000000000\t030130\t02\tAggregateFunction(any_respect_nulls, Nullable(UInt64))',
    ],
    [
      'SELECT any_respect_nulls(NULL), toTypeName(any_respect_nulls(NULL)), hex(any_respect_nullsState(NULL)), toTypeName(any_respect_nullsState(NULL))',
      '\\N\tNullable(Nothing)\t02\tAggregateFunction(any_respect_nulls, Nullable(Nothing))',
    ],
    [
      'SELECT any_respect_nullsDistinct(x), any_respect_nullsResample(0,2,1)(x,number),any_respect_nullsMap(map(1,x)),any_respect_nullsMap(x,number) FROM (SELECT if(number%2=0, NULL, number) AS x, number, toUInt8(number%2) AS c FROM numbers(5))',
      '\\N\t[NULL,1]\t{1:NULL}\t{0:NULL,1:1,2:NULL,3:3,4:NULL}',
    ],
    [
      `SELECT any_respect_nulls(x), hex(any_respect_nullsState(x)) FROM (SELECT toLowCardinality(toNullable('ab')) as x)`,
      'ab\t0300026162',
    ],
    [`SELECT any_respect_nulls(x), hex(any_respect_nullsState(x)) FROM (SELECT (1,'a',NULL) as x)`, '(1,\'a\',NULL)\t0301016101'],
    [
      'SELECT any_respect_nullsSimpleState(x), toTypeName(any_respect_nullsSimpleState(x)) from (select toNullable(1) as x)',
      '1\tSimpleAggregateFunction(any_respect_nulls, Nullable(UInt8))',
    ],
    [
      'SELECT any_respect_nullsMap(x,x) FROM (SELECT if(number%2=0, NULL, number) AS x FROM numbers(5))',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Map key type Nullable(UInt64) is not supported by combinator Map'],
    ],
    [
      'SELECT any_respect_nulls(x,x) FROM (SELECT 1 as x)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function any_respect_nulls requires single argument'],
    ],
    [
      'SELECT any_respect_nulls(1)(x) FROM (SELECT 1 as x)',
      ['AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS', 'Aggregate function any_respect_nulls cannot have parameters'],
    ],
    [
      'SELECT any_respect_nullsMerge(s) from (select anyState(number) as s from numbers(3))',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type AggregateFunction(any, UInt64) of argument for aggregate function with Merge suffix because it corresponds to different aggregate function: any instead of any_respect_nulls'],
    ],
  ],
  groupArray: [
    [
      'SELECT groupArrayArgMin(number,number%2), groupArrayArgMax(number, number%3), groupArrayArgMin(2)(number,1) from numbers(10)',
      '[0,2,4,6,8]\t[2,5,8]\t[0,1]',
    ],
    ['SELECT groupArrayDistinctArgMin(number%7*13, 1) from numbers(20)', '[0,13,26,39,52,65,78]'],
  ],
  kurtPop: [
    [
      'WITH t AS (SELECT if(number=0, NULL, number) AS x, number, toUInt8(number%2) AS c FROM numbers(5)) SELECT kurtPop(number), kurtPop(x), hex(kurtPopState(x)), toTypeName(kurtPopState(x)), hex(kurtPopState(number)) FROM t',
      '1.7\t1.64\t01000000000000104000000000000024400000000000003E4000000000000059400000000000207640\tAggregateFunction(kurtPop, Nullable(UInt64))\t000000000000144000000000000024400000000000003E4000000000000059400000000000207640',
    ],
    [
      'WITH t AS (SELECT if(number=0, NULL, number) AS x, number, toUInt8(number%2) AS c FROM numbers(5)) SELECT hex(kurtPopOrNullState(x)), hex(kurtPopOrDefaultState(x)), toTypeName(kurtPopOrNull(x)), toTypeName(kurtPopOrDefault(x)) FROM t',
      '000000000000104000000000000024400000000000003E400000000000005940000000000020764001\t01000000000000104000000000000024400000000000003E400000000000005940000000000020764001\tNullable(Float64)\tNullable(Float64)',
    ],
    [
      'WITH t AS (SELECT if(number=0, NULL, number) AS x, number, toUInt8(number%2) AS c FROM numbers(5)) SELECT kurtPopArgMin(x,number), toTypeName(kurtPopArgMin(x,number)), hex(kurtPopArgMinState(x, number)), toTypeName(kurtPopArgMinState(x, number)) FROM t',
      'nan\tNullable(Float64)\t01000000000000F03F000000000000F03F000000000000F03F000000000000F03F000000000000F03F010100000000000000\tAggregateFunction(kurtPopArgMin, Nullable(UInt64), UInt64)',
    ],
    [
      'WITH t AS (SELECT if(number=0, NULL, number) AS x, number, toUInt8(number%2) AS c FROM numbers(5)) SELECT kurtPopMap(map(1,x)), kurtPopMap(x,number), hex(kurtPopMapState(map(1,x))), toTypeName(kurtPopMap(map(1,x))), toTypeName(kurtPopMap(x,number)), toTypeName(kurtPopMapState(x,number)) FROM t',
      '{1:1.64}\t{1:nan,2:nan,3:nan,4:nan}\t010101000000000000104000000000000024400000000000003E4000000000000059400000000000207640\tMap(UInt8, Nullable(Float64))\tMap(UInt64, Float64)\tAggregateFunction(kurtPopMap, Nullable(UInt64), UInt64)',
    ],
    [
      'WITH t AS (SELECT if(number=0, NULL, number) AS x, number, toUInt8(number%2) AS c FROM numbers(5)) SELECT kurtPopArray([x,number]), hex(kurtPopArrayState([x,number])), kurtPopArrayIf([x,number],c), kurtPopArrayArray([[x],[number]]) FROM t',
      '1.8434693877551003\t01000000000000224000000000000034400000000000004E4000000000000069400000000000208640\t1\t1.8434693877551003',
    ],
    ['SELECT kurtPopArray([NULL])', '\\N'],
    [
      'WITH t AS (SELECT if(number=0, NULL, number) AS x, number, toUInt8(number%2) AS c FROM numbers(5)) SELECT kurtPopIf(number,number) FROM t',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt64 of the last argument of an aggregate function with the If suffix: the last argument is the condition and must be UInt8. If the condition is missing, it goes after the arguments of the aggregate function'],
    ],
    [
      'SELECT kurtPopMerge(1)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument for aggregate function with Merge suffix. It must be AggregateFunction(...)'],
    ],
    [
      'SELECT kurtPopForEach([1],[1,2])',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function kurtPop requires single argument'],
    ],
    ['SELECT kurtPop(1,2)', ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function kurtPop requires single argument']],
  ],
  nothing: [
    [
      `SELECT nothing(1), toTypeName(nothing(1)), hex(nothingState(1)), toTypeName(nothingState(1)), nothing('a'), nothing(), toTypeName(nothing()), toTypeName(nothingState())`,
      '0\tUInt8\t00\tAggregateFunction(nothing, UInt8)\t\t\\N\tNullable(Nothing)\tAggregateFunction(nothing)',
    ],
  ],
  nothingNull: [
    [
      'SELECT nothingNull(1), toTypeName(nothingNull(1)), hex(nothingNullState(1)), toTypeName(nothingNullState(1)), toTypeName(nothingUInt64State(1)), nothingUInt64(1), toTypeName(nothingUInt64(1)), nothingUInt64(), nothingUInt64(NULL)',
      '\\N\tNullable(Nothing)\t00\tAggregateFunction(nothingNull, UInt8)\tAggregateFunction(nothingUInt64, UInt8)\t0\tUInt64\t0\t0',
    ],
  ],
  nothingUInt64: [
    [
      'SELECT nothingUInt64(x), hex(nothingUInt64State(x)), toTypeName(nothingState(x)),nothing(x) from (select toNullable(1) as x)',
      '0\t0100\tAggregateFunction(nothing, Nullable(UInt8))\t0',
    ],
  ],
  quantiles: [
    [
      'SELECT toTypeName(quantilesResampleState(0.5,0.9,0,4,1)(number,number)), quantilesResample(0.5,0.9,0,4,1)(number,number) from numbers(4)',
      'AggregateFunction(quantilesResample(0.5, 0.9, 0, 4, 1), UInt64, UInt64)\t[[0,0],[1,1],[2,2],[3,3]]',
    ],
  ],
  regr_count: [
    [
      `SELECT hex(regr_countMapState(1,1,repeat('ab',number))) FROM numbers(9)`,
      '09106162616261626162616261626162616201000000000000000C61626162616261626162616201000000000000000861626162616261620100000000000000066162616261620100000000000000046162616201000000000000000E6162616261626162616261626162010000000000000002616201000000000000000A616261626162616261620100000000000000000100000000000000',
    ],
  ],
  singleValueOrNull: [
    [
      'SELECT hex(singleValueOrNullState(number)), singleValueOrNull(number), toTypeName(singleValueOrNull(number)), hex(singleValueOrNullState(if(number=0,NULL,number))) from numbers(3)',
      '010000000000000000\t\\N\tNullable(UInt64)\t010100000000000000',
    ],
    [
      `SELECT singleValueOrNull(1), hex(singleValueOrNullState('ab')), singleValueOrNull(tuple(1,2)),singleValueOrNull('a'), toTypeName(singleValueOrNull('a')) from numbers(3)`,
      '1\t03000000616200\t(1,2)\ta\tNullable(String)',
    ],
    ['SELECT singleValueOrNullMerge(s) from (select singleValueOrNullState(number) as s from numbers(2) group by number)', '\\N'],
    ['SELECT singleValueOrNullMerge(s) from (select singleValueOrNullState(1) as s from numbers(2) group by number)', '1'],
    ['SELECT singleValueOrNull([1])', ['ILLEGAL_TYPE_OF_ARGUMENT', 'Nested type Array(UInt8) cannot be inside Nullable type']],
    [
      'SELECT singleValueOrNull(1,2)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function singleValueOrNull requires single argument'],
    ],
  ],
  sum: [
    [
      'SELECT sumArgMax(number, toFloat64(if(number=3,nan,number))),sumArgMin(number, toFloat64(if(number=3,nan,number))),sumArgMax(number, toFloat64(if(number=0,nan,number))),sumArgMin(number, toFloat64(if(number=0,nan,number))) from numbers(5)',
      '4\t0\t4\t1',
    ],
    [
      'SELECT sumArgMax(number, toString(number)), countArgMax(number%3), sumArgMax(number, [number%3]), sumArgMax(number, tuple(number%3, 1)), hex(sumArgMaxState(number, tuple(number%3, 1))), hex(sumArgMaxState(number, toString(number%3))) from numbers(5)',
      '4\t1\t2\t2\t0200000000000000010201\t0200000000000000020000003200',
    ],
    [
      'SELECT sumArgMax(number, NULL), sumArgMax(number, if(number>2,NULL,number)), toTypeName(sumArgMax(number, if(number>2,NULL,number))) from numbers(5)',
      '\\N\t2\tNullable(UInt64)',
    ],
    ['SELECT sum(1) IGNORE NULLS', '1'],
    ['SELECT sum(1) RESPECT NULLS', ['NOT_IMPLEMENTED', 'Function sum does not support RESPECT NULLS']],
  ],
  sumMap: [
    [
      'SELECT hex(sumMapState(map(number,1))) FROM numbers(12)',
      '0C0B0000000000000001000000000000000A00000000000000010000000000000009000000000000000100000000000000080000000000000001000000000000000700000000000000010000000000000006000000000000000100000000000000050000000000000001000000000000000400000000000000010000000000000003000000000000000100000000000000020000000000000001000000000000000100000000000000010000000000000000000000000000000100000000000000',
    ],
  ],
  uniq: [
    [
      'WITH t AS (SELECT if(number=0, NULL, number) AS x, number, toUInt8(number%2) AS c FROM numbers(5)) SELECT toTypeName(uniqArgMaxState(number,number)), hex(uniqArgMaxState(number,number)), toTypeName(uniqResampleState(0,4,1)(number,number)), hex(uniqResampleState(0,4,1)(number,number)) FROM t',
      'AggregateFunction(1, uniqArgMax, UInt64, UInt64)\t0000017518F0A8010400000000000000\tAggregateFunction(1, uniqResample(0, 4, 1), UInt64, UInt64)\t000001000000000000012CCBC234000001E7830665000001CED8F809',
    ],
    [
      'SELECT hex(uniqResampleState(0,2,1)(number,number)), hex(uniqExactResampleState(0,2,1)(number,number)), hex(quantileExactResampleState(0.5,0,2,1)(number,number)), hex(minResampleState(0,2,1)(number,number)), hex(countResampleState(0,2,1)(number)) from numbers(5)',
      '000001000000000000012CCBC234\t010000000000000000010100000000000000\t010000000000000000010100000000000000\t010000000000000000010100000000000000\t0101',
    ],
  ],
  uniqExact: [
    [
      'SELECT uniqExactResample(0,4,2)(number%3,number), groupUniqArrayResample(0,4,2)(number%3,number), minResample(0,4,2)(number%3,number),topKResample(2,0,4,2)(number%3,number), avgResample(0,4,2)(number%3,number), argMaxResample(0,4,2)(number, -number,number) FROM numbers(3)',
      '[2,1]\t[[0,1],[2]]\t[0,2]\t[[0,1],[2]]\t[0.5,2]\t[0,2]',
    ],
  ],
});
