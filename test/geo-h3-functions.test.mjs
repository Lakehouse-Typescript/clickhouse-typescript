import { testFunctionCases, testFunctionErrors } from './helpers/function-cases.mjs';
import { testCoordinateDigests } from './helpers/geo-cases.mjs';

testFunctionCases({
  geoToH3: [
    ['geoToH3(55.71290588, 37.79506683, 15)', 'UInt64', '644325524701193974'],
    ['geoToH3(1., NULL, 3)', 'Nullable(Nothing)', null],
    ['geoToH3(toLowCardinality(55.71290588), 37.79506683, 15)', 'LowCardinality(UInt64)', '644325524701193974'],
  ],
  h3CellAreaM2: [
    ['h3CellAreaM2(579205133326352383)', 'Float64', '4106166334463.919'],
  ],
  h3CellAreaRads2: [
    ['h3CellAreaRads2(579205133326352383)', 'Float64', '0.10116268528089557'],
  ],
  h3Distance: [
    ['h3Distance(590080540275638271, 590103561300344831)', 'Int64', '6'],
    ['h3Distance(576495936675512319, 577199624117288959)', 'Int64', '-1'],
    ['h3Distance(576495936675512319, 576495936675512319)', 'Int64', '0'],
  ],
  h3EdgeAngle: [
    ['h3EdgeAngle(10)', 'Float64', '0.0006822586214258879'],
    ['h3EdgeAngle(NULL)', 'Nullable(Nothing)', null],
    ['h3EdgeAngle(toNullable(3))', 'Nullable(Float64)', '0.6203443459459533'],
  ],
  h3EdgeLengthKm: [
    ['h3EdgeLengthKm(15)', 'Float64', '0.000584169'],
  ],
  h3EdgeLengthM: [
    ['h3EdgeLengthM(15)', 'Float64', '0.58416863'],
  ],
  h3ExactEdgeLengthKm: [
    ['h3ExactEdgeLengthKm(1310277011704381439)', 'Float64', '195.44963163407323'],
  ],
  h3ExactEdgeLengthM: [
    ['h3ExactEdgeLengthM(1310277011704381439)', 'Float64', '195449.63163407322'],
  ],
  h3ExactEdgeLengthRads: [
    ['h3ExactEdgeLengthRads(1310277011704381439)', 'Float64', '0.03067798011897646'],
  ],
  h3GetBaseCell: [
    ['h3GetBaseCell(612916788725809151)', 'UInt8', '12'],
  ],
  h3GetDestinationIndexFromUnidirectionalEdge: [
    ['h3GetDestinationIndexFromUnidirectionalEdge(1248204388774707199)', 'UInt64', '599686043507097599'],
  ],
  h3GetFaces: [
    ['h3GetFaces(599686042433355775)', 'Array(UInt8)', '[7]'],
    ['h3GetFaces(576531121047601151)', 'Array(UInt8)', '[1,2]'],
    ['h3GetFaces(576636674163867647)', 'Array(UInt8)', '[3,4,0,1,2]'],
  ],
  h3GetIndexesFromUnidirectionalEdge: [
    [
      'h3GetIndexesFromUnidirectionalEdge(1248204388774707199)', 'Tuple(\n    origin UInt64,\n    destination UInt64)',
      '(599686042433355775,599686043507097599)',
    ],
  ],
  h3GetPentagonIndexes: [
    [
      'h3GetPentagonIndexes(3)', 'Array(UInt64)',
      '[590112357393367039,590464201114255359,590816044835143679,591308626044387327,591695654137364479,' +
      '592012313486163967,592188235346608127,592504894695407615,592891922788384767,593384503997628415,' +
      '593736347718516735,594088191439405055]',
    ],
  ],
  h3GetResolution: [
    ['h3GetResolution(617420388352917503)', 'UInt8', '9'],
  ],
  h3GetUnidirectionalEdge: [
    ['h3GetUnidirectionalEdge(599686042433355775, 599686043507097599)', 'UInt64', '1248204388774707199'],
    ['h3GetUnidirectionalEdge(599686042433355775, 599686042433355775)', 'UInt64', '0'],
    ['h3GetUnidirectionalEdge(599686042433355775, 590103561300344831)', 'UInt64', '0'],
  ],
  h3GetUnidirectionalEdgeBoundary: [
    [
      'h3GetUnidirectionalEdgeBoundary(1248204388774707199)', 'Array(Tuple(Float64, Float64))',
      '[(37.4201286776778,-122.03773496427027),(37.337556084353004,-122.090428929044)]',
    ],
  ],
  h3GetUnidirectionalEdgesFromHexagon: [
    [
      'h3GetUnidirectionalEdgesFromHexagon(599686042433355775)', 'Array(UInt64)',
      '[1248204388774707199,1320261982812635135,1392319576850563071,1464377170888491007,1536434764926418943,' +
      '1608492358964346879]',
    ],
    [
      'h3GetUnidirectionalEdgesFromHexagon(590112357393367039)', 'Array(UInt64)',
      '[0,1310688297772646399,1382745891810574335,1454803485848502271,1526861079886430207,1598918673924358143]',
    ],
  ],
  h3HexAreaKm2: [
    ['h3HexAreaKm2(13)', 'Float64', '0.00004387026794728296'],
  ],
  h3HexAreaM2: [
    ['h3HexAreaM2(13)', 'Float64', '43.87026794728301'],
  ],
  h3HexRing: [
    [
      'h3HexRing(590080540275638271, toUInt16(1))', 'Array(UInt64)',
      '[590080815153545215,590080471556161535,590080677714591743,590077585338138623,590077447899185151,590079509483487231]',
    ],
    [
      'h3HexRing(590080540275638271, toUInt16(2))', 'Array(UInt64)',
      '[590096620633194495,590080746434068479,590080883873021951,590080608995115007,590078547410812927,' +
      '590078616130289663,590077310460231679,590077173021278207,590077516618661887,590079578202963967,' +
      '590079372044533759,590079784361394175]',
    ],
    ['h3HexRing(590112357393367039, toUInt16(0))', 'Array(UInt64)', '[590112357393367039]'],
  ],
  h3IndexesAreNeighbors: [
    ['h3IndexesAreNeighbors(617420388351344639, 617420388352655359)', 'UInt8', '1'],
    ['h3IndexesAreNeighbors(617420388351344639, 617420388351344639)', 'UInt8', '0'],
    ['h3IndexesAreNeighbors(617420388351344639, 590112357393367039)', 'UInt8', '0'],
  ],
  h3IsPentagon: [
    ['h3IsPentagon(644721767722457330)', 'UInt8', '0'],
    ['h3IsPentagon(590112357393367039)', 'UInt8', '1'],
  ],
  h3IsResClassIII: [
    ['h3IsResClassIII(617420388352917503)', 'UInt8', '1'],
  ],
  h3IsValid: [
    ['h3IsValid(630814730351855103)', 'UInt8', '1'],
    ['h3IsValid(toNullable(644325524701193974))', 'Nullable(UInt8)', '1'],
    ['h3IsValid(toLowCardinality(644325524701193974))', 'LowCardinality(UInt8)', '1'],
  ],
  h3Line: [
    [
      'h3Line(590080540275638271, 590103561300344831)', 'Array(UInt64)',
      '[590080540275638271,590080471556161535,590080883873021951,590106516237844479,590104385934065663,' +
      '590103630019821567,590103561300344831]',
    ],
    ['h3Line(590080540275638271, 590080540275638271)', 'Array(UInt64)', '[590080540275638271]'],
  ],
  h3NumHexagons: [
    ['h3NumHexagons(3)', 'Int64', '41162'],
    ['h3NumHexagons(15)', 'Int64', '569707381193162'],
  ],
  h3PointDistKm: [
    ['h3PointDistKm(-10.0, 0.0, 10.0, 0.0)', 'Float64', '2223.9010395045884'],
  ],
  h3PointDistM: [
    ['h3PointDistM(-10.0, 0.0, 10.0, 0.0)', 'Float64', '2223901.0395045886'],
  ],
  h3PointDistRads: [
    ['h3PointDistRads(-10.0, 0.0, 10.0, 0.0)', 'Float64', '0.3490658503988659'],
    ['h3PointDistRads(nan, 0.0, 10.0, 0.0)', 'Float64', 'nan'],
    ['h3PointDistRads(1000., 0.0, 10.0, 0.0)', 'Float64', '1.5707963267948954'],
  ],
  h3PolygonToCells: [
    [
      'h3PolygonToCells([(0.,0.),(0.,10.),(10.,10.),(10.,0.)], 1)', 'Array(UInt64)',
      '[582525658442235903,583031433791012863,583268928302612479]',
    ],
    ['h3PolygonToCells([(0.,0.),(0.,10.),(10.,10.)], NULL)', 'Nullable(Nothing)', null],
    ['h3PolygonToCells(CAST([] AS Polygon), 1)', 'Array(UInt64)', '[]'],
  ],
  h3PolygonToCellsWithContainment: [
    [
      'h3PolygonToCellsWithContainment([(0.,0.),(0.,10.),(10.,10.),(10.,0.)], 1, 0)', 'Array(UInt64)',
      '[582525658442235903,583031433791012863,583268928302612479]',
    ],
    ['h3PolygonToCellsWithContainment([(0.,0.),(0.,10.),(10.,10.),(10.,0.)], 1, toInt32(1))', 'Array(UInt64)', '[]'],
    ['h3PolygonToCellsWithContainment([(0.,0.),(0.,10.),(10.,10.),(10.,0.)], 1, NULL)', 'Nullable(Nothing)', null],
  ],
  h3ToCenterChild: [
    ['h3ToCenterChild(577023702256844799, 1)', 'UInt64', '581496515558637567'],
    ['h3ToCenterChild(581496515558637567, 0)', 'UInt64', '0'],
    ['h3ToCenterChild(581496515558637567, 1)', 'UInt64', '581496515558637567'],
  ],
  h3ToChildren: [
    [
      'h3ToChildren(599405990164561919, 6)', 'Array(UInt64)',
      '[603909588852408319,603909588986626047,603909589120843775,603909589255061503,603909589389279231,' +
      '603909589523496959,603909589657714687]',
    ],
    ['h3ToChildren(599405990164561919, 4)', 'Array(UInt64)', '[]'],
    [
      'h3ToChildren(590112357393367039, 4)', 'Array(UInt64)',
      '[594615896891195391,594615914071064575,594615922660999167,594615931250933759,594615939840868351,594615948430802943]',
    ],
  ],
  h3ToGeo: [
    [
      'h3ToGeo(644325524701193974)', 'Tuple(\n    latitude Float64,\n    longitude Float64)',
      '(55.71290243145667,37.795066168302505)',
    ],
    ['h3ToGeo(NULL)', 'Nullable(Nothing)', null],
    [
      'h3ToGeo(toNullable(644325524701193974))', 'Nullable(Tuple(latitude Float64, longitude Float64))',
      '(55.71290243145667,37.795066168302505)',
    ],
  ],
  h3ToGeoBoundary: [
    [
      'h3ToGeoBoundary(644325524701193974)', 'Array(Tuple(Float64, Float64))',
      '[(55.71290022535552,37.79505811173474),(55.71289713485415,37.79506506997184),(55.71289934095484,' +
      '37.79507312653982),(55.71290463755744,37.79507422487167),(55.71290772805917,37.79506726663346),(55.7129055219579,' +
      '37.795059210064515)]',
    ],
  ],
  h3ToParent: [
    ['h3ToParent(599405990164561919, 3)', 'UInt64', '590398848891879423'],
    ['h3ToParent(599405990164561919, 5)', 'UInt64', '599405990164561919'],
    ['h3ToParent(599405990164561919, 6)', 'UInt64', '0'],
  ],
  h3ToString: [
    ['h3ToString(617420388352917503)', 'String', '89184926cdbffff'],
  ],
  h3UnidirectionalEdgeIsValid: [
    ['h3UnidirectionalEdgeIsValid(1248204388774707199)', 'UInt8', '1'],
    ['h3UnidirectionalEdgeIsValid(toUInt64(5))', 'UInt8', '0'],
  ],
  h3kRing: [
    [
      'h3kRing(644325529233966508, 1)', 'Array(UInt64)',
      '[644325529233966508,644325529233966497,644325529233966510,644325529233966504,644325529233966509,' +
      '644325529233966355,644325529233966354]',
    ],
    [
      'h3kRing(590112357393367039, 1)', 'Array(UInt64)',
      '[590112357393367039,590112494832320511,590112563551797247,590112632271273983,590112700990750719,590112769710227455]',
    ],
    [
      'h3kRing(644325529233966508, toUInt64(1))', 'Array(UInt64)',
      '[644325529233966508,644325529233966497,644325529233966510,644325529233966504,644325529233966509,' +
      '644325529233966355,644325529233966354]',
    ],
  ],
  stringToH3: [
    ["stringToH3('89184926cc3ffff')", 'UInt64', '617420388351344639'],
    ["stringToH3(toFixedString('89184926cc3ffff', 16))", 'UInt64', '617420388351344639'],
    ["stringToH3(toLowCardinality('89184926cc3ffff'))", 'LowCardinality(UInt64)', '617420388351344639'],
  ],
});

testFunctionErrors('H3 functions reject wrong arguments', [
  ['geoToH3(55.71290588, 37.79506683, 16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['geoToH3(nan, 437., 3)', 'INCORRECT_DATA'],
  ['h3CellAreaM2(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3CellAreaM2(1248204388774707199)', 'INCORRECT_DATA'],
  ['h3CellAreaRads2(toUInt64(5))', 'INCORRECT_DATA'],
  ['h3Distance(590080540275638271, 5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3Distance(590080540275638271, toUInt64(5))', 'INCORRECT_DATA'],
  ['h3EdgeAngle(16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3EdgeAngle(-1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3EdgeLengthKm(16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3EdgeLengthM(255)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3ExactEdgeLengthKm(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3ExactEdgeLengthKm(590080540275638271)', 'INCORRECT_DATA'],
  ['h3ExactEdgeLengthM(toUInt64(5))', 'INCORRECT_DATA'],
  ['h3ExactEdgeLengthRads(toUInt64(5))', 'INCORRECT_DATA'],
  ['h3GetBaseCell(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3GetBaseCell(1248204388774707199)', 'INCORRECT_DATA'],
  ['h3GetDestinationIndexFromUnidirectionalEdge(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3GetDestinationIndexFromUnidirectionalEdge(toUInt64(5))', 'INCORRECT_DATA'],
  ['h3GetFaces(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3GetFaces(1248204388774707199)', 'INCORRECT_DATA'],
  ['h3GetIndexesFromUnidirectionalEdge(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3GetIndexesFromUnidirectionalEdge(toUInt64(5))', 'INCORRECT_DATA'],
  ['h3GetOriginIndexFromUnidirectionalEdge(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3GetOriginIndexFromUnidirectionalEdge(toUInt64(5))', 'INCORRECT_DATA'],
  ['h3GetPentagonIndexes(16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3GetRes0Indexes(1)', 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH'],
  ['h3GetResolution(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3GetResolution(1248204388774707199)', 'INCORRECT_DATA'],
  ['h3GetUnidirectionalEdge(599686042433355775, 5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3GetUnidirectionalEdge(599686042433355775, toUInt64(5))', 'INCORRECT_DATA'],
  ['h3GetUnidirectionalEdgeBoundary(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3GetUnidirectionalEdgeBoundary(toUInt64(5))', 'INCORRECT_DATA'],
  ['h3GetUnidirectionalEdgesFromHexagon(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3GetUnidirectionalEdgesFromHexagon(toUInt64(5))', 'INCORRECT_DATA'],
  ['h3HexAreaKm2(16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3HexAreaM2(16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3HexRing(590080540275638271, 1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3HexRing(590112357393367039, 1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3IndexesAreNeighbors(617420388351344639, 5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3IndexesAreNeighbors(617420388351344639, toUInt64(5))', 'INCORRECT_DATA'],
  ['h3IsPentagon(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3IsPentagon(1248204388774707199)', 'INCORRECT_DATA'],
  ['h3IsResClassIII(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3IsResClassIII(1248204388774707199)', 'INCORRECT_DATA'],
  ['h3IsValid(12345)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ["h3IsValid('a')", 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3Line(590080540275638271, 5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3Line(590080540275638271, toUInt64(5))', 'INCORRECT_DATA'],
  ['h3NumHexagons(16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3PointDistRads(-10, 0.0, 10.0, 0.0)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3PointDistRads(toFloat32(-10), 0.0, 10.0, 0.0)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3PolygonToCells([(0.,0.),(0.,10.),(10.,10.),(10.,0.)], 16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3PolygonToCells([], 1)', 'BAD_ARGUMENTS'],
  ['h3PolygonToCellsWithContainment([(0.,0.),(0.,10.),(10.,10.),(10.,0.)], 1, 4)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3PolygonToCellsWithContainment([(0.,0.),(0.,10.),(10.,10.),(10.,0.)], 1, 4294967296)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3ToCenterChild(577023702256844799, 16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3ToCenterChild(toUInt64(5), 1)', 'INCORRECT_DATA'],
  ['h3ToChildren(599405990164561919, 16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3ToChildren(toUInt64(5), 6)', 'INCORRECT_DATA'],
  ['h3ToGeo(0)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3ToGeo(toInt64(644325524701193974))', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3ToGeoBoundary(1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3ToGeoBoundary(toUInt64(5))', 'INCORRECT_DATA'],
  ['h3ToParent(599405990164561919, 16)', 'ARGUMENT_OUT_OF_BOUND'],
  ['h3ToParent(toUInt64(5), 3)', 'INCORRECT_DATA'],
  ['h3ToString(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3ToString(toUInt64(5))', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3UnidirectionalEdgeIsValid(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3kRing(644325529233966508, -1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['h3kRing(5, 1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ["stringToH3('')", 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['stringToH3(5)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
]);

testCoordinateDigests('H3 functions match ClickHouse for many coordinates', [
  ['geoToH3(b, a, (n % 16)::UInt8)', '2564845242097574255'],
  ['h3GetBaseCell(geoToH3(b, a, (n % 16)::UInt8))', '10419511603680128099'],
  ['h3ToString(h3ToParent(geoToH3(b, a, 12), (n % 12)::UInt8))', '11837026629543665429'],
  ['arraySort(h3kRing(geoToH3(b, a, (n % 16)::UInt8), 2))', '12346281032241397695'],
  ['h3ToChildren(geoToH3(b, a, (n % 14)::UInt8), (n % 14 + 1)::UInt8)', '9687116651565984134'],
  ['h3GetFaces(geoToH3(b, a, (n % 16)::UInt8))', '2621264954338745389'],
  [
    'h3GetOriginIndexFromUnidirectionalEdge(h3GetUnidirectionalEdgesFromHexagon(geoToH3(b, a, (n % 16)::UInt8))[2])',
    '2564845242097574255',
  ],
]);
