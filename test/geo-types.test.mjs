import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';
import { formatResult } from '../dist/protocol/text-formats.js';
import { testFunctionCases, withEngine } from './helpers/function-cases.mjs';

async function checkQueries(engine, cases) {
  for (const [sql, expected] of cases) {
    const result = await engine.execute(sql);
    const format = /FORMAT (\w+)$/.exec(sql)?.[1] ?? 'TabSeparated';
    assert.equal(formatResult(result, format, 0).body.toString().trimEnd(), expected, sql);
  }
}

test('geo types are column types', () => withEngine(async (engine) => {
  for (const sql of [
    'CREATE TABLE t (n UInt8, p Point, r Ring, l LineString, mp MultiPoint, ml MultiLineString, pg Polygon, m ' +
      'MultiPolygon, g Geometry) ENGINE = MergeTree ORDER BY n',
    'INSERT INTO t VALUES (1, (1,2), [(0,0),(0,3),(3,3)], [(0,0),(3,4)], [(1,1),(2,2)], [[(0,0),(1,1)]], ' +
      '[[(0,0),(0,3),(3,3)],[(1,1.5),(1,2),(1.5,2)]], [[[(0,0),(0,1),(1,1)]]], (5,6)::Point), (2, (3,4), [], [], [], [], [], ' +
      '[], NULL)',
    'INSERT INTO t (n, g) SELECT 3, [[(0,0),(0,3),(3,3)]]::Polygon',
  ]) await engine.execute(sql);
  await checkQueries(engine, [
    [
      'DESCRIBE TABLE t',
      'n\tUInt8\t\t\t\t\t\np\tPoint\t\t\t\t\t\nr\tRing\t\t\t\t\t\nl\tLineString\t\t\t\t\t\nmp\tMultiPoint\t\t\t\t\t\nml\tMul' +
        'tiLineString\t\t\t\t\t\npg\tPolygon\t\t\t\t\t\nm\tMultiPolygon\t\t\t\t\t\ng\tGeometry',
    ],
    [
      'SELECT * FROM t ORDER BY n',
      '1\t(1,2)\t[(0,0),(0,3),(3,3)]\t[(0,0),(3,4)]\t[(1,1),(2,2)]\t[[(0,0),(1,1)]]\t[[(0,0),(0,3),(3,3)],[(1,1.5),(1,2),' +
        '(1.5,2)]]\t[[[(0,0),(0,1),(1,1)]]]\t(5,6)\n2\t(3,4)\t[]\t[]\t[]\t[]\t[]\t[]\t\\N\n3\t(0,' +
        '0)\t[]\t[]\t[]\t[]\t[]\t[]\t[[(0,0),(0,3),(3,3)]]',
    ],
    [
      'SELECT * FROM t ORDER BY n FORMAT JSONEachRow',
      '{"n":1,"p":[1,2],"r":[[0,0],[0,3],[3,3]],"l":[[0,0],[3,4]],"mp":[[1,1],[2,2]],"ml":[[[0,0],[1,1]]],"pg":[[[0,0],[0,3],' +
        '[3,3]],[[1,1.5],[1,2],[1.5,2]]],"m":[[[[0,0],[0,1],[1,1]]]],"g":[5,6]}\n{"n":2,"p":[3,4],"r":[],"l":[],"mp":[],' +
        '"ml":[],"pg":[],"m":[],"g":null}\n{"n":3,"p":[0,0],"r":[],"l":[],"mp":[],"ml":[],"pg":[],"m":[],"g":[[[0,0],[0,3],[3,' +
        '3]]]}',
    ],
    [
      'SELECT n, wkt(p), wkt(r), wkt(l), wkt(ml), wkt(pg), wkt(m), wkt(g) FROM t ORDER BY n',
      '1\tPOINT(1 2)\tPOLYGON((0 0,0 3,3 3))\tLINESTRING(0 0,3 4)\tMULTILINESTRING((0 0,1 1))\tPOLYGON((0 0,0 3,3 3,0 0),(1 ' +
        '1.5,1 2,1.5 2,1 1.5))\tMULTIPOLYGON(((0 0,0 1,1 1,0 0)))\tPOINT(5 6)\n2\tPOINT(3 ' +
        '4)\tPOLYGON()\tLINESTRING()\tMULTILINESTRING()\tPOLYGON()\tMULTIPOLYGON()\t\\N\n3\tPOINT(0 ' +
        '0)\tPOLYGON()\tLINESTRING()\tMULTILINESTRING()\tPOLYGON()\tMULTIPOLYGON()\tPOLYGON((0 0,0 3,3 3,0 0))',
    ],
    [
      'SELECT n, areaCartesian(r), perimeterCartesian(pg), areaCartesian(g), variantType(g) FROM t ORDER BY n',
      '1\t0\t7\t0\tPoint\n2\t0\t0\t0\tNone\n3\t0\t0\t0\tPolygon',
    ],
    [
      'SELECT n, pointInPolygon(p, [(0,0),(0,10),(2,10),(2,0)]), pointInPolygon((1., 1.2), r) FROM t WHERE n < 2 ORDER BY n',
      '1\t1\t1',
    ],
    [
      "SELECT n, p.1, r[1], variantElement(g, 'Point') FROM t ORDER BY n",
      '1\t1\t(0,0)\t(5,6)\n2\t3\t(0,0)\t\\N\n3\t0\t(0,0)\t\\N',
    ],
    [
      'SELECT p, count() FROM t GROUP BY p ORDER BY p',
      '(0,0)\t1\n(1,2)\t1\n(3,4)\t1',
    ],
  ]);
}));

test('geo functions read columns with NULL and LowCardinality', () => withEngine(async (engine) => {
  await checkQueries(engine, [
    [
      'SELECT greatCircleDistance(if(number = 1, NULL, 10.), 0., 0., number) FROM numbers(3)',
      '1111950.5197522943\n\\N\n1133804.3141844876',
    ],
    [
      "SELECT geohashDecode(if(number = 1, NULL, 'ezs42')) FROM numbers(2)",
      '(-5.60302734375,42.60498046875)\n\\N',
    ],
    [
      'SELECT h3ToGeo(if(number = 1, NULL, 644325524701193974)), toTypeName(h3ToGeo(materialize(toNullable(1::UInt64)))) ' +
        'FROM numbers(2)',
      '(55.71290243145667,37.795066168302505)\tNullable(Tuple(latitude Float64, longitude ' +
        'Float64))\n\\N\tNullable(Tuple(latitude Float64, longitude Float64))',
    ],
    [
      'SELECT geohashEncode(toLowCardinality(1.5::Float64), 2.5, 5) SETTINGS allow_suspicious_low_cardinality_types=1',
      's03n4',
    ],
    [
      "SELECT toTypeName(geohashDecode(toLowCardinality('ezs42'))), geohashDecode(toLowCardinality('ezs42'))",
      'Tuple(\\n    longitude Float64,\\n    latitude Float64)\t(-5.60302734375,42.60498046875)',
    ],
    [
      "SELECT readWKTPoint(if(number = 1, NULL, 'POINT(1 2)')), toTypeName(readWKTPoint(materialize(toNullable('POINT(1 " +
        "2)')))) FROM numbers(2)",
      '(1,2)\tNullable(Point)\n\\N\tNullable(Point)',
    ],
    [
      "SELECT toTypeName(readWKT(toLowCardinality('POINT(1 2)'))), readWKT(toLowCardinality('POINT(1 2)'))",
      'Geometry\t(1,2)',
    ],
    [
      "SELECT MGRSToGeo(if(number = 1, NULL, '31UDQ4825111935')) FROM numbers(2)",
      '(2.294495618908297,48.85822536113692)\n\\N',
    ],
    [
      'SELECT if(number = 1, [(1,2)]::Ring, [(3.,4.)]::Ring) AS x, toTypeName(x) FROM numbers(2)',
      '[(3,4)]\tRing\n[(1,2)]\tRing',
    ],
    [
      'SELECT if(number = 1, (1,2)::Geometry, NULL) AS x, toTypeName(x) FROM numbers(2)',
      '\\N\tGeometry\n(1,2)\tGeometry',
    ],
    [
      'SELECT (1,2)::Point UNION ALL SELECT (3,4)::Point ORDER BY 1',
      '(1,2)\n(3,4)',
    ],
  ]);
}));

test('geo types keep their names in binary formats', () => withEngine(async (engine) => {
  const columns = '(1,2)::Point AS p, [[(1,2),(3,4)]]::Polygon AS a, [(5,6)]::Ring::Geometry AS g, NULL::Geometry AS n';
  const withDynamic = await engine.execute(`SELECT ${columns}, [(1,2)]::Ring::Dynamic AS d`);
  const rowBinary = encodeRowBinary(withDynamic, 'RowBinaryWithNamesAndTypes');
  assert.equal(rowBinary.toString('hex'),
    '05017001610167016e016405506f696e7407506f6c79676f6e0847656f6d657472790847656f6d657472790744796e616d696300000000' +
      '0000f03f00000000000000400102000000000000f03f000000000000004000000000000008400000000000001040050100000000000014' +
      '400000000000001840ff2c0452696e6701000000000000f03f0000000000000040');
  const native = encodeNativeBlock(await engine.execute(`SELECT ${columns}`));
  assert.equal(native.toString('hex'),
    '0401017005506f696e74000000000000f03f0000000000000040016107506f6c79676f6e01000000000000000200000000000000000000' +
      '000000f03f00000000000008400000000000000040000000000000104001670847656f6d65747279000000000000000005010000000000' +
      '000000000000000014400000000000001840016e0847656f6d657472790000000000000000ff');
  const [block] = await decodeNativeBlocks(native, 0);
  assert.deepEqual(block.columnTypes, ['Point', 'Polygon', 'Geometry', 'Geometry']);
}));

testFunctionCases({
  'named geo types': [
    ['(1,2)::Point', 'Point', '(1,2)'],
    ['[(1,2),(3,4)]::LineString', 'LineString', '[(1,2),(3,4)]'],
    ['[[(1,2),(3,4)]]::MultiLineString', 'MultiLineString', '[[(1,2),(3,4)]]'],
    ['[[(1,2)]]::Geometry', 'Geometry', '[[(1,2)]]'],
    ['[(1,2)]::MultiPoint::Geometry', 'Geometry', '[(1,2)]'],
    ['NULL::Geometry', 'Geometry', ''],
    ["'(1,2)'::Geometry", 'Geometry', '(1,2)'],
    ['([[(1,2),(3,4)]]::Polygon)[1]', 'Ring', '[(1,2),(3,4)]'],
    ['(1,2)::Point = (1,2)', 'UInt8', '1'],
    ['arrayMap(x -> x.1, [(1,2),(3,4)]::Ring)', 'Array(Float64)', '[1,3]'],
    ['arrayReverse([(1,2),(3,4)]::Ring)', 'Ring', '[(3,4),(1,2)]'],
    ['length([(1,2),(3,4)]::Ring)', 'UInt64', '2'],
    ['materialize((1,2)::Point)', 'Point', '(1,2)'],
    ['toString((1,2)::Point)', 'String', '(1,2)'],
    ["variantElement((1,2)::Point::Geometry, 'Ring')", 'Ring', '[]'],
    ["defaultValueOfTypeName('Polygon')", 'Polygon', '[]'],
    ["CAST((1,2), 'Nullable(Point)')", 'Nullable(Point)', '(1,2)'],
    ['(1,2)::Point * 2', 'Tuple(Float64, Float64)', '(2,4)'],
    ['cityHash64([(1,2)]::Ring)', 'UInt64', '14384217817705543214'],
    ['((1,2)::Tuple(a Float64,b Float64))::Point', 'Point', '(1,2)'],
    ['JSONExtract(\'{"a":[1,2]}\', \'a\', \'Point\')', 'Point', '(1,2)'],
    ['toTypeName(NULL::Geometry)', 'String', 'Geometry'],
    ['arrayFlatten([[(1,2)]]::Polygon)', 'Array(Point)', '[(1,2)]'],
    ['tupleConcat((1,2)::Point, (3,4)::Point)', 'Tuple(Float64, Float64, Float64, Float64)', '(1,2,3,4)'],
    ['toTypeName([(1,2)::Point::Geometry, NULL])', 'String', 'Array(Geometry)'],
    ['[(1,2)::Point::Geometry, NULL]', 'Array(Geometry)', '[(1,2),NULL]'],
    ['arrayFold((acc,x) -> acc + x.1, [(3,2),(1,2)]::Ring, 0.)', 'Float64', '4'],
    ["CAST('[(1,2),(3,4)]', 'Geometry')", 'Geometry', '[(1,2),(3,4)]'],
    ["accurateCastOrDefault((1,2), 'Point')", 'Point', '(1,2)'],
    ['arrayShiftLeft(([(1,2),(3,4),(1,2)]::Ring),1)', 'Array(Point)', '[(3,4),(1,2),(0,0)]'],
    ['arrayPopBack(([(1,2),(3,4),(1,2)]::Ring))', 'Ring', '[(1,2),(3,4)]'],
    ['arrayReverseSort(([(1,2),(3,4),(1,2)]::Ring))', 'Array(Point)', '[(3,4),(1,2),(1,2)]'],
    ['arraySplit(x->x.1>1,([(1,2),(3,4),(1,2)]::Ring))', 'Array(Array(Point))', '[[(1,2)],[(3,4),(1,2)]]'],
    ['arrayIntersect(([(1,2),(3,4),(1,2)]::Ring),([(1,2),(3,4),(1,2)]::Ring))', 'Array(Point)', '[(1,2),(3,4)]'],
    ['has(([(1,2),(3,4),(1,2)]::Ring),(1.,2.))', 'UInt8', '1'],
    ['arrayWithConstant(2,(1.,2.)::Point)', 'Array(Point)', '[(1,2),(1,2)]'],
    ['([(1,2),(3,4),(1,2)]::Ring)[1]', 'Point', '(1,2)'],
    ['arrayFirstOrNull(x->x.1>1,([(1,2),(3,4),(1,2)]::Ring))', 'Nullable(Point)', '(3,4)'],
    ['([(1,2),(3,4),(1,2)]::Ring)=([(1,2),(3,4),(1,2)]::Ring)', 'UInt8', '1'],
    ['assumeNotNull((1.,2.)::Point)', 'Point', '(1,2)'],
    ['toNullable((1.,2.)::Point)', 'Nullable(Point)', '(1,2)'],
    ['(([(1,2),(3,4),(1,2)]::Ring),1)', 'Tuple(Ring, UInt8)', '([(1,2),(3,4),(1,2)],1)'],
    ['([[(1,2),(3,4)],[(5,6)]]::Polygon)::Array(Ring)', 'Array(Ring)', '[[(1,2),(3,4)],[(5,6)]]'],
    ['isNull((1,2)::Point)', 'UInt8', '0'],
    ['cityHash64(NULL::Geometry)', 'UInt64', '162700501631844390'],
    ['isNull((1,2)::Geometry)', 'UInt8', '0'],
    ['toJSONString((1,2)::Geometry)', 'Nullable(String)', '[1,2]'],
    ['(1,2)::Geometry = (1,2)::Point', 'Nullable(UInt8)', '1'],
    ['(1,2)::Point::Dynamic', 'Dynamic', '(1,2)'],
  ],
});
