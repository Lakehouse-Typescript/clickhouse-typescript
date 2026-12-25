import { testCases } from './helpers/sql-cases.mjs';

testCases({
  approx_top_k: [
    [
      'select toTypeName(approx_top_k(3)(number%7)), approx_top_k(3)(number%7), hex(approx_top_kState(3)(number%7)), toTypeName(approx_top_kState(3)(number%7)) from numbers(30)',
      'Array(Tuple(\\n    item UInt8,\\n    count UInt64,\\n    error UInt64))\t[(1,5,0),(0,5,0),(5,4,0)]\t070005000105000504000404000604000204000304004000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000\tAggregateFunction(approx_top_k(3), UInt8)',
    ],
    [
      'select approx_top_k(3)([number%4]), toTypeName(approx_top_k(3)([number%4])), hex(approx_top_kState(3)([number%4])) from numbers(10)',
      '[([1],3,0),([0],3,0),([3],2,0)]\tArray(Tuple(\\n    item Array(UInt8),\\n    count UInt64,\\n    error UInt64))\t04010003000101030001020200010302004000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
    ],
    [
      `select approx_top_k(1)(toLowCardinality('a')), toTypeName(approx_top_k(1)(toLowCardinality('a')))`,
      '[(\'a\',1,0)]\tArray(Tuple(\\n    item String,\\n    count UInt64,\\n    error UInt64))',
    ],
    [
      `select approx_top_k(3)(toDate('2020-01-01')), hex(approx_top_kState(3)(toDate('2020-01-01')))`,
      '[(\'2020-01-01\',1,0)]\t01564701004000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
    ],
    [
      'select approx_top_kIf(2)(number%5,number>7), approx_top_kArray(2)([number%5,number%3]) from numbers(20)',
      '[(3,3,0),(4,3,0)]\t[(0,11,0),(1,11,0)]',
    ],
    [
      'select approx_top_k(0)(number%7) from numbers(30)',
      ['ARGUMENT_OUT_OF_BOUND', `Parameter 0 is illegal for aggregate function 'approx_top_k'`],
    ],
    [
      `select approx_top_k(1,2,'counts',3)(1)`,
      ['TOO_MANY_ARGUMENTS_FOR_FUNCTION', `Aggregate function 'approx_top_k' requires three parameters or less`],
    ],
    ['select approx_top_k([1])(1)', ['CANNOT_CONVERT_TYPE', 'Cannot convert Array to unsigned long']],
  ],
  approx_top_sum: [
    [
      'select approx_top_sum(3)(number%7, number), toTypeName(approx_top_sum(3)(number%7, number)), hex(approx_top_sumState(3)(number%7,number)), toTypeName(approx_top_sumState(3)(number%7,number)) from numbers(30)',
      '[(1,75,0),(0,70,0),(6,66,0)]\tArray(Tuple(\\n    item UInt8,\\n    count UInt64,\\n    error UInt64))\t07014B00004600064200053E00043A000336000232004000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000\tAggregateFunction(approx_top_sum(3), UInt8, UInt64)',
    ],
    ['select approx_top_sum(3)(1,-1)', '[(1,18446744073709551615,0)]'],
    ['select approx_top_sum(3)(1,toInt8(1))', '[(1,1,0)]'],
    ['select approx_top_sum(4,8)(number*number%97,number%5) from numbers(1000)', '[(81,44,0),(70,44,0),(16,44,0),(2,44,0)]'],
    [
      'select approx_top_sum(3)(1)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function approx_top_sum requires two arguments'],
    ],
    [
      'select approx_top_sum(3)(1,1.5)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', `The second argument for aggregate function 'topKWeighted' must have integer type`],
    ],
    [
      `select approx_top_sum(3)(1,'a')`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', `The second argument for aggregate function 'topKWeighted' must have integer type`],
    ],
  ],
  distinctDynamicTypes: [
    [
      `select distinctDynamicTypes(d),toTypeName(distinctDynamicTypes(d)),hex(distinctDynamicTypesState(d)),toTypeName(distinctDynamicTypesState(d)) from (select arrayJoin([42::Dynamic, null::Dynamic, 'Hello'::Dynamic, [1,2,3]::Dynamic, toDate('2020-01-01')::Dynamic, map(1,2)::Dynamic]) as d)`,
      '[\'Date\',\'Map(UInt8, UInt8)\',\'String\']\tArray(String)\t0306537472696E67114D61702855496E74382C2055496E7438290444617465\tAggregateFunction(distinctDynamicTypes, Dynamic)',
    ],
    ['select distinctDynamicTypes(null)', '\\N'],
    [
      `select distinctDynamicTypesIf(d,1) from (select arrayJoin([42::Dynamic, null::Dynamic, 'Hello'::Dynamic, [1,2,3]::Dynamic, toDate('2020-01-01')::Dynamic, map(1,2)::Dynamic]) as d)`,
      `['Date','Map(UInt8, UInt8)','String']`,
    ],
    [
      `select distinctDynamicTypesMerge(s) from (select distinctDynamicTypesState(d) as s from (select arrayJoin([42::Dynamic, null::Dynamic, 'Hello'::Dynamic, [1,2,3]::Dynamic, toDate('2020-01-01')::Dynamic, map(1,2)::Dynamic]) as d) group by toString(d))`,
      `['Date','Map(UInt8, UInt8)','String']`,
    ],
    [`select distinctDynamicTypes(CAST(NULL,'Dynamic'))`, '[]'],
    [
      'select distinctDynamicTypes(1)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument for aggregate function distinctDynamicTypes. Expected type Dynamic'],
    ],
    [
      'select distinctDynamicTypes(1::Variant(UInt8,String))',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Variant(String, UInt8) of argument for aggregate function distinctDynamicTypes. Expected type Dynamic'],
    ],
    [
      'select distinctDynamicTypes()',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Incorrect number of arguments for aggregate function distinctDynamicTypes. Expected single argument with type Dynamic, got 0 arguments'],
    ],
  ],
  distinctJSONPaths: [
    [
      `select distinctJSONPaths(json), toTypeName(distinctJSONPaths(json)), hex(distinctJSONPathsState(json)), toTypeName(distinctJSONPathsState(json)) from (select arrayJoin(['{"a" : 42, "b" : "Hello"}', '{"b" : [1, 2, 3], "c" : {"d" : {"e" : "2020-01-01"}}}', '{"a" : 43, "c" : {"d" : {"f" : [{"g" : 42}]}}}'])::JSON as json)`,
      '[\'a\',\'b\',\'c.d.e\',\'c.d.f\']\tArray(String)\t040161016205632E642E6505632E642E66\tAggregateFunction(distinctJSONPaths, JSON)',
    ],
    [
      `select distinctJSONPaths(json), distinctJSONPathsAndTypes(json) from (select arrayJoin(['{"a" : 42, "b" : "Hello"}', '{"b" : [1, 2, 3], "c" : {"d" : {"e" : "2020-01-01"}}}', '{"a" : 43, "c" : {"d" : {"f" : [{"g" : 42}]}}}'])::JSON(a UInt32, x.y String, z Nullable(Int8)) as json) where 0`,
      '[]\t{}',
    ],
    ['select distinctJSONPaths(null)', '\\N'],
    [
      `select distinctJSONPathsArray([json]) from (select arrayJoin(['{"a" : 42, "b" : "Hello"}', '{"b" : [1, 2, 3], "c" : {"d" : {"e" : "2020-01-01"}}}', '{"a" : 43, "c" : {"d" : {"f" : [{"g" : 42}]}}}'])::JSON as json)`,
      `['a','b','c.d.e','c.d.f']`,
    ],
    [
      `select distinctJSONPathsMerge(s) from (select distinctJSONPathsState(json) as s from (select arrayJoin(['{"a" : 42, "b" : "Hello"}', '{"b" : [1, 2, 3], "c" : {"d" : {"e" : "2020-01-01"}}}', '{"a" : 43, "c" : {"d" : {"f" : [{"g" : 42}]}}}'])::JSON as json) group by toString(json))`,
      `['a','b','c.d.e','c.d.f']`,
    ],
    [
      `select distinctJSONPaths('a')`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of argument for aggregate function distinctJSONPaths. Expected type JSON'],
    ],
    [
      `select distinctJSONPaths(json,1) from (select arrayJoin(['{"a" : 42, "b" : "Hello"}', '{"b" : [1, 2, 3], "c" : {"d" : {"e" : "2020-01-01"}}}', '{"a" : 43, "c" : {"d" : {"f" : [{"g" : 42}]}}}'])::JSON as json)`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Incorrect number of arguments for aggregate function distinctJSONPaths. Expected single argument with type JSON, got 2 arguments'],
    ],
  ],
  distinctJSONPathsAndTypes: [
    [
      `select distinctJSONPathsAndTypesMerge(s) from (select distinctJSONPathsAndTypesState(json) as s from (select arrayJoin(['{"a" : 42, "b" : "Hello"}', '{"b" : [1, 2, 3], "c" : {"d" : {"e" : "2020-01-01"}}}', '{"a" : 43, "c" : {"d" : {"f" : [{"g" : 42}]}}}'])::JSON as json) group by toString(json))`,
      `{'a':['Int64'],'b':['Array(Nullable(Int64))','String'],'c.d.e':['Date'],'c.d.f':['Array(JSON(max_dynamic_types=16, max_dynamic_paths=256))']}`,
    ],
    [
      'select distinctJSONPathsAndTypes(1)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument for aggregate function distinctJSONPathsAndTypes. Expected type JSON'],
    ],
  ],
  estimateCompressionRatio: [
    [
      'select estimateCompressionRatio(number), toTypeName(estimateCompressionRatio(number)), hex(estimateCompressionRatioState(number)), toTypeName(estimateCompressionRatioState(number)) from numbers(1000)',
      '5.006257822277847\tFloat64\tC03EBE0C\tAggregateFunction(estimateCompressionRatio, UInt64)',
    ],
    [
      `select estimateCompressionRatio('Delta,LZ4')(number),estimateCompressionRatio('DoubleDelta')(number) from numbers(1000)`,
      '83.33333333333333\t46.51162790697674',
    ],
    [
      `select estimateCompressionRatio('Gorilla')(toUInt8(number*7)),estimateCompressionRatio('Gorilla')(toUInt16(number*7)) from numbers(1000)`,
      '0.7800312012480499\t1.1280315848843767',
    ],
    [`select hex(estimateCompressionRatioState('LZ4')(1)) from numbers(12)`, '0C26'],
    [
      `select hex(estimateCompressionRatioState('Delta,ZSTD')(toUInt32(number*number))),hex(estimateCompressionRatioState('Delta(1),ZSTD')(toUInt32(number*number))),hex(estimateCompressionRatioState('Delta,Default')(toUInt32(number*number))) from numbers(6000)`,
      'C0BB01E369\tC0BB01E0B801\tC0BB01E369',
    ],
    [
      'select estimateCompressionRatio(1,2)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function estimateCompressionRatio requires exactly one argument'],
    ],
    [
      `select estimateCompressionRatio('ZSTD(3,4)')(1)`,
      ['ILLEGAL_CODEC_PARAMETER', `ZSTD codec can't have window log more than 31 and lower than 10, given 4`],
    ],
    [
      `select hex(estimateCompressionRatioState('T64')(toNullable(number))) from numbers(1000)`,
      ['ILLEGAL_SYNTAX_FOR_CODEC_TYPE', 'T64 codec is not supported for specified type Nullable(UInt64)'],
    ],
  ],
  flameGraph: [
    [
      'select flameGraph([1,2]::Array(UInt64)), toTypeName(flameGraph([1,2]::Array(UInt64))),toTypeName(flameGraphState([1,2]::Array(UInt64))) settings allow_introspection_functions=1',
      '[\'0x0000000000000001;0x0000000000000002 1\']\tArray(String)\tAggregateFunction(flameGraph, Array(UInt64))',
    ],
    [
      `select flameGraph(a) from values('a Array(UInt64)',[1,2],[1,3],[1,2],[1],[2,5,6],[1,2,7],[]) settings allow_introspection_functions=1`,
      `['0x0000000000000001;0x0000000000000002;0x0000000000000007 1','0x0000000000000001;0x0000000000000002 2','0x0000000000000001;0x0000000000000003 1','0x0000000000000001 1','0x0000000000000002;0x0000000000000005;0x0000000000000006 1',' 1']`,
    ],
    [
      `select flameGraph(a,s,p) from values('a Array(UInt64), s Int64, p UInt64',([1],5,1),([2],5,1),([3],5,1),([4],-5,1)) settings allow_introspection_functions=1`,
      `['0x0000000000000001 5','0x0000000000000002 5']`,
    ],
    [
      `select flameGraph(a,s,p) from values('a Array(UInt64), s Int64, p UInt64',([4],-6,1),([4],-5,1),([1],5,1),([2],6,1),([3],5,1)) settings allow_introspection_functions=1`,
      `['0x0000000000000003 5']`,
    ],
    [
      `select flameGraph(a) from values('a Array(String)',['x','y'],['x'],['','z'],['x','','z'],[]) settings allow_introspection_functions=1`,
      `['x;y 1','x;;z 1','x 1',';z 1',' 1']`,
    ],
    [
      'select flameGraph(1) settings allow_introspection_functions=1',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument (trace) for function flameGraph must be Array(UInt64) or Array(String), but it has type UInt8'],
    ],
    [
      'select flameGraph([1]::Array(UInt64),1::Int64,1::UInt64,1) settings allow_introspection_functions=1',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function flameGraph requires 1 to 3 arguments : trace, [size = 1], [ptr = 0]'],
    ],
    [
      'select flameGraph([1,2]::Array(UInt64))',
      ['FUNCTION_NOT_ALLOWED', `Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0`],
    ],
  ],
  groupArrayIntersect: [
    [
      'select toTypeName(groupArrayIntersect([1,2])), groupArrayIntersect([1,2]), hex(groupArrayIntersectState([1,2])), toTypeName(groupArrayIntersectState([1,2]))',
      'Array(UInt8)\t[1,2]\t01020102\tAggregateFunction(groupArrayIntersect, Array(UInt8))',
    ],
    [
      'select groupArrayIntersect(arrayMap(x->x*3, range(20))), hex(groupArrayIntersectState(arrayMap(x->x*3, range(20))))',
      '[0,33,48,15,30,18,12,45,57,36,39,6,21,24,42,3,51,9,27,54]\t01140000210030000F001E0012000C002D003900240027000600150018002A000300330009001B003600',
    ],
    [
      `select groupArrayIntersect([toUUID('00000000-0000-0000-0000-000000000001')]), hex(groupArrayIntersectState([toUUID('00000000-0000-0000-0000-000000000001')]))`,
      '[\'00000000-0000-0000-0000-000000000001\']\t01011000000000000000000100000000000000',
    ],
    [
      `select groupArrayIntersect([(1,'a')]), hex(groupArrayIntersectState([(1,'a')]))`,
      '[(1,\'a\')]\t01010B0102000000000000006100',
    ],
    [
      'select groupArrayIntersectMerge(s) from (select groupArrayIntersectState(range(number,number+number%7*9)) as s from numbers(5,2) group by number%3)',
      '[10,33,48,43,14,46,15,30,47,18,12,17,22,45,16,13,28,44,36,39,6,21,34,32,8,24,19,23,29,31,35,49,11,42,38,41,9,7,25,20,37,27,26,40]',
    ],
    [
      'select groupArrayIntersect(1)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Aggregate function groupArrayIntersect accepts only array type argument'],
    ],
    [
      'select groupArrayIntersect([1],[2])',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function groupArrayIntersect requires single argument'],
    ],
    [
      'select groupArrayIntersect(1)([1])',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Incorrect number of parameters for aggregate function groupArrayIntersect, should be 0'],
    ],
  ],
  groupArraySample: [
    ['select groupArraySample(1,123456)(number) from numbers(4)', '[1]'],
    [
      'select groupArraySample(5,1)([number]), hex(groupArraySampleState(2,1)([number])) from numbers(10)',
      '[[5],[1],[2],[6],[4]]\t02100100000000000000020000000000000010010000000000000004000000000000000A00000000000000293633363431333632323338343637393330303520302032333637303830343336373038313238363131',
    ],
    ['select toTypeName(groupArraySample(3,1)(toNullable(1)))', 'Array(UInt8)'],
    ['select groupArraySample(1000000000000)(1)', '[1]'],
    ['select groupArraySample(3) (number) from numbers(2)', '[0,1]'],
    [
      `select groupArraySample('a')(number) from numbers(3)`,
      ['BAD_ARGUMENTS', 'Parameter for aggregate function groupArraySample should be positive number'],
    ],
    [
      'select groupArraySample(1,2,3)(number) from numbers(3)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Incorrect number of parameters for aggregate function groupArraySample, should be 1 or 2'],
    ],
    [
      'select groupArraySample(1.5)(number) from numbers(3)',
      ['BAD_ARGUMENTS', 'Parameter for aggregate function groupArraySample should be positive number'],
    ],
  ],
  groupFormat: [
    [
      `select toTypeName(groupFormat('JSONEachRow')(number, toString(number))), groupFormat('JSONEachRow')(number, toString(number)), hex(groupFormatState('CSV')(number, toString(number))), toTypeName(groupFormatState('CSV')(number, toString(number))) from numbers(3)`,
      'String\t{"c1":0,"c2":"0"}\\n{"c1":1,"c2":"1"}\\n{"c1":2,"c2":"2"}\\n\t0203000000000000000001000000000000000200000000000000013001310132\tAggregateFunction(groupFormat(\\\'CSV\\\'), UInt64, String)',
    ],
    [
      `select groupFormat('CSV')([number],(1,'a'),toDate(1)) from numbers(2)`,
      '"[0]",1,"a","1970-01-02"\\n"[1]",1,"a","1970-01-02"\\n',
    ],
    [`select groupFormat('CSV')(1) settings format_csv_delimiter='|'`, '1\\n'],
    [
      `select hex(groupFormatState('CSV')(map(toUInt8(number),'a'))) from numbers(2)`,
      '010201000000000000000200000000000000000101610161',
    ],
    ['select groupFormat(\'Values\')(number,\'a\tb\') from numbers(2)', `(0,\\'a\\\\tb\\'),(1,\\'a\\\\tb\\')`],
    [
      'select groupFormat(1)(number) from numbers(3)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'First parameter for aggregate function groupFormat should be a string format name'],
    ],
    [
      'select groupFormat()(number) from numbers(3)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function groupFormat requires exactly one parameter: format name'],
    ],
    [
      `select groupFormat('CSV','a')(1)`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function groupFormat requires exactly one parameter: format name'],
    ],
  ],
  hierarchicalKMeans: [
    [
      'SELECT hierarchicalKMeans(16)([toFloat32(number*7919%61)*1.37,number*number%17/3]::Array(Float32)) FROM numbers(90)',
      '[[39.73,2.9583335],[63.02,0.8333334],[78.774994,5.166667],[16.635714,3.3333335],[1.7614286,2.1904762],[48.2925,2.3333333],[26.578001,2.6000001],[54.571667,0.8888889],[9.133333,3.5925927],[46.2375,5],[69.87,0.9166667],[32.684284,3.6666667],[80.83,1.2222222],[22.742,4],[57.8825,4.5],[76.172,0.8666667]]',
    ],
    ['SELECT hierarchicalKMeans(1)([number*7919%61*1.37,number*number%17/3]) FROM numbers(3)', '[[40.643333,0.5555556]]'],
    [
      'SELECT hierarchicalKMeans(30,4,20,1000000,7)([number*7919%61*1.37,number*number%17/3]) FROM numbers(3)',
      '[[0,0],[68.5,0.33333334],[53.43,1.3333334]]',
    ],
    [
      'SELECT hierarchicalKMeans(30,4,20,1000000,7)([toFloat32(number%5),toFloat32(number%3)]) FROM numbers(3)',
      '[[0,0],[1,1],[2,2]]',
    ],
    [
      'SELECT hex(hierarchicalKMeansMergeState(4,16,20,8,1)(s)) FROM (SELECT hierarchicalKMeansState(4,16,20,8,1)([toFloat32(number)]) s, 0 k FROM numbers(4) UNION ALL SELECT hierarchicalKMeansState(4,16,20,8,1)([toFloat32(number+100)]) s, 1 k FROM numbers(4) ORDER BY k)',
      '010808000000000000803F00000040000040400000C8420000CA420000CC420000CE422A363336343133363232333834363739333030352030203130343531323136333739323030383232343637',
    ],
    [
      'SELECT hierarchicalKMeans()([1.5::Float32]) FROM numbers(2)',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function hierarchicalKMeans requires at least the parameter k'],
    ],
    [
      'SELECT hierarchicalKMeans(2,2,0)([1.5::Float32]) FROM numbers(2)',
      ['BAD_ARGUMENTS', 'hierarchicalKMeans: max_iter must be greater than 0'],
    ],
    [
      'SELECT hierarchicalKMeans(2)([]::Array(Float32)) FROM numbers(2)',
      ['BAD_ARGUMENTS', 'hierarchicalKMeans: input vector must not be empty'],
    ],
  ],
  mergedJSONPatch: [
    [
      `select mergedJSONPatch(j,k), hex(mergedJSONPatchState(j,k)), toTypeName(mergedJSONPatchState(j,k)), toTypeName(mergedJSONPatch(j,k)) from (select '{"a":1}'::JSON as j, 1 as k)`,
      '{"a":1}\t010161090A010000000000000001\tAggregateFunction(mergedJSONPatch, JSON, UInt8)\tJSON',
    ],
    [
      `select mergedJSONPatch(j,k),hex(mergedJSONPatchState(j,k)) from (select arrayJoin([('{"a":{"b":1}}',1),('{"a":5}',2)]) as x, (x.1)::JSON as j, x.2 as k)`,
      '{"a":5}\t010161090A050000000000000002',
    ],
    [
      `select mergedJSONPatch(j,k),hex(mergedJSONPatchState(j,k)) from (select '{"b":1,"a":1,"c":{"z":1,"y":2},"d":1,"e":1}'::JSON as j, 1 as k)`,
      '{"a":1,"b":1,"c":{"y":2,"z":1},"d":1,"e":1}\t060161090A0100000000000000010162090A01000000000000000103632E79090A02000000000000000103632E7A090A0100000000000000010164090A0100000000000000010165090A010000000000000001',
    ],
    [`select hex(mergedJSONPatchState(j,true)) from (select '{"b":1}'::JSON as j)`, '010162090A010000000000000001'],
    [
      `select hex(mergedJSONPatchState(j,CAST('a','Enum8(\\'a\\'=3)'))) from (select '{"b":1}'::JSON as j)`,
      '010162090A01000000000000000206',
    ],
    [
      `select mergedJSONPatch(j,k) from (select '{"a":1}'::JSON as j, [1] as k)`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Array(UInt8) of second argument for aggregate function mergedJSONPatch. Composite and Variant/Dynamic sort key types are not supported. Use a scalar sort key (e.g. a numeric version or timestamp column)'],
    ],
    [
      `select mergedJSONPatch(j,k) from (select '{"a":1}'::JSON as j, (1,2) as k)`,
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Tuple(UInt8, UInt8) of second argument for aggregate function mergedJSONPatch. Composite and Variant/Dynamic sort key types are not supported. Use a scalar sort key (e.g. a numeric version or timestamp column)'],
    ],
    [
      `select mergedJSONPatch(1)(j,1) from (select '{"a":1}'::JSON as j)`,
      ['AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS', 'Aggregate function mergedJSONPatch cannot have parameters'],
    ],
  ],
  minMap: [
    [
      `select minMap([1,2],[3,4]), toTypeName(minMap([1,2],[3,4])), hex(minMapState([1,2],['b','c'])), toTypeName(maxMapState([1,2],['b','c']))`,
      '([1,2],[3,4])\tTuple(Array(UInt8), Array(UInt8))\t02010162020163\tAggregateFunction(1, maxMap, Array(UInt8), Array(String))',
    ],
    [`select minMap([1,2],['a','b'],[3.5,4])`, `([1,2],['a','b'],[3.5,4])`],
  ],
  minMappedArrays: [
    [`select minMappedArrays([1,2],['a','b'],[3.5,4])`, `([1,2],['a','b'],[3.5,4])`],
    ['select toTypeName(minMappedArrays([today()],[toDecimal32(1.5,1)]))', 'Tuple(Array(Date), Array(Decimal(9, 1)))'],
    ['select minMappedArrays([1,1],[[1,2],[1]])', '([1],[[1]])'],
    ['select minMappedArrays([1],[map(1,1)])', '([1],[{1:1}])'],
    [
      'select minMappedArrays([1,2],[null,1]), hex(minMappedArraysState([1,2],[null,1]))',
      '([1,2],[0,1])\t02010102000100000000000000',
    ],
  ],
  sumMap: [
    [
      'select sumMap([1,2],[3,4]), toTypeName(sumMap([1,2],[3,4])), toTypeName(sumMapState([1,2],[3,4])), hex(sumMapState([1,2],[3,4]))',
      '([1,2],[3,4])\tTuple(Array(UInt8), Array(UInt64))\tAggregateFunction(1, sumMap, Array(UInt8), Array(UInt8))\t02010300000000000000020400000000000000',
    ],
    ['select sumMap([1,1],[3,1])', '([1],[4])'],
    [
      `select sumMap(['2020-01-01'::Date],[toDecimal32(1.5,1)]),toTypeName(sumMap([today()],[toDecimal32(1.5,1)]))`,
      '([\'2020-01-01\'],[1.5])\tTuple(Array(Date), Array(Decimal(9, 1)))',
    ],
    ['select sumMap([(1,2)],[1])', '([(1,2)],[1])'],
    ['select sumMapMerge(s) from (select sumMappedArraysState([1],[2]) as s)', '([1],[2])'],
  ],
  sumMapFiltered: [
    ['select sumMapFiltered([1,2])([1,2,3],[3,4,5],[7,8,9])', '([1,2],[3,4],[7,8])'],
    ['select hex(sumMapFilteredState([1])([1::Int64],[1]))', '0101000000000000000100000000000000'],
    ['select sumMapFiltered([1.])([1,2],[3,1])', '([],[])'],
    [`select sumMapFiltered(['2020-01-01'])([toDate('2020-01-01')],[3])`, '([],[])'],
    [
      'select toTypeName(sumMapFilteredState([1,2])([true,false],[3,1]))',
      'AggregateFunction(1, sumMapFiltered([1, 2]), Array(Bool), Array(UInt8))',
    ],
    ['select sumMapFiltered([1,2])([1,2,3],[3,4])', ['BAD_ARGUMENTS', 'Sizes of keys and values arrays do not match']],
    [
      'select sumMapFiltered([1],2)([1,2,3],[3,4,5])',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Aggregate function 'sumMapFiltered' requires exactly one parameter of Array type`],
    ],
    [
      'select sumMapFiltered([1,2])([1],2)',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument #2 for function sumMapFiltered must be an array, not UInt8'],
    ],
  ],
  sumMapFilteredWithOverflow: [
    [
      'select toTypeName(sumMapFilteredWithOverflow([1])([1,2],[3,4])), sumMapFilteredWithOverflow([1])([1,2],[3,4]), toTypeName(sumMapFilteredWithOverflowState([1])([1,2],[3,4]))',
      'Tuple(Array(UInt8), Array(UInt8))\t([1],[3])\tAggregateFunction(1, sumMapFilteredWithOverflow([1]), Array(UInt8), Array(UInt8))',
    ],
    ['select hex(sumMapFilteredWithOverflowState([1])([1,2],[toInt8(3),1]))', '01010300000000000000'],
  ],
  sumMappedArrays: [
    [
      'select sumMappedArrays([1,2],[3,4]), toTypeName(sumMappedArrays([1,2],[3,4])), toTypeName(sumMappedArraysState([1,2],[3,4])), hex(sumMappedArraysState([1,2],[3,4]))',
      '([1,2],[3,4])\tTuple(Array(UInt8), Array(UInt64))\tAggregateFunction(1, sumMap, Array(UInt8), Array(UInt8))\t02010300000000000000020400000000000000',
    ],
    [
      'select sumMappedArrays([1.5,nan],[1.5,2.5]),toTypeName(sumMappedArrays([1.5,nan],[toFloat32(1.5),2.5]))',
      '([1.5,nan],[1.5,2.5])\tTuple(Array(Float64), Array(Float64))',
    ],
    ['select sumMappedArrays([[1]],[1])', '([[1]],[1])'],
    ['select sumMappedArraysIf([1],[2],number%2) from numbers(3)', '([1],[2])'],
    ['select sumMappedArrays(NULL)', '\\N'],
    [
      'select sumMappedArrays(1)([1,1],[3,1])',
      ['AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS', 'Aggregate function sumMap cannot have parameters'],
    ],
    [
      'select sumMappedArrays(tuple([1]))',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function sumMappedArrays requires at least two arguments of Array type or one argument of tuple of two arrays'],
    ],
    [
      'select sumMappedArrays([1],[[1]])',
      ['ILLEGAL_TYPE_OF_ARGUMENT', 'Values for -Map cannot be summed, passed type Array(UInt8)'],
    ],
  ],
  sumMapWithOverflow: [
    [
      'select toTypeName(sumMapWithOverflow([1,2],[3,4])), toTypeName(sumMapWithOverflowState([1,2],[3,4])), hex(sumMapWithOverflowState([1,2],[3,4]))',
      'Tuple(Array(UInt8), Array(UInt8))\tAggregateFunction(1, sumMapWithOverflow, Array(UInt8), Array(UInt8))\t02010300000000000000020400000000000000',
    ],
    ['select sumMapWithOverflow([1,2],[200,4]) from numbers(3)', '([1,2],[88,12])'],
    ['select toTypeName(sumMapWithOverflow([today()],[toDecimal32(1.5,1)]))', 'Tuple(Array(Date), Array(Decimal(9, 1)))'],
    ['select sumMapWithOverflow([null,1],[200,4]) from numbers(3)', '([NULL,1],[88,12])'],
  ],
  topK: [
    ['select topK(3)(number%7) from numbers(30)', '[1,0,5]'],
    [`select topK(10,3,'counts')(number%7) from numbers(30)`, '[(0,5,0),(1,5,0),(5,4,0),(4,4,0),(6,4,0),(2,4,0),(3,4,0)]'],
    [`select topK(5,3,'counts')(number%40) from numbers(100)`, '[(11,3,0),(14,3,0),(13,3,0),(15,3,0),(12,3,0)]'],
    [`select topK(3,3,'counts')(number*number%7) from numbers(1000)`, '[(2,286,0),(4,286,0),(1,285,0)]'],
    ['select number%2 as k, topK(4)(number%13) from numbers(50) group by k order by k', '0\t[1,3,12,5]\n1\t[2,4,0,6]'],
  ],
  uniqTheta: [
    ['select uniqTheta(number) from numbers(7680)', '7680'],
    ['select uniqTheta(number) from numbers(10000)', '10013'],
    [
      `select hex(uniqThetaState('a')),hex(uniqThetaState('')),hex(uniqThetaState('abcdefgh')),hex(uniqThetaState('abcdefghi')),hex(uniqThetaState('abcdefghijklmno')),hex(uniqThetaState('abcdefghijklmnop')),hex(uniqThetaState('abcdefghijklmnopq')),hex(uniqThetaState('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz'))`,
      '1001030300001ACC9317C11D528507017B\t1001030300001ACC93DC8D24339151380F\t1001030300001ACC937531BA2C61423A6F\t1001030300001ACC9369B4358E2D4DD076\t1001030300001ACC930701CA580D8FF237\t1001030300001ACC934F34E965C7B8155B\t1001030300001ACC9306E6C3B4F7EEFA68\t1001030300001ACC939207E28F3CD04842',
    ],
    ['select uniqTheta(null), uniqTheta(toNullable(1)), uniqTheta(number,null) from numbers(3)', '0\t1\t0'],
    ['select uniqTheta(toString(number)) from numbers(7680)', '7680'],
    [
      'select uniqTheta(1)(2)',
      ['AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS', 'Aggregate function uniqTheta cannot have parameters'],
    ],
    [
      'select uniqTheta()',
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Incorrect number of arguments for aggregate function uniqTheta'],
    ],
  ],
});
