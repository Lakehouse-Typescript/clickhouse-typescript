import { testFunctionCases, testFunctionErrors } from './helpers/function-cases.mjs';
import { testCoordinateDigests } from './helpers/geo-cases.mjs';

testFunctionCases({
  flipCoordinates: [
    ['flipCoordinates((1.,2.))', 'Tuple(Float64, Float64)', '(2,1)'],
    ['flipCoordinates([[[(1.,2.),(3.,4.)]]]::MultiPolygon)', 'MultiPolygon', '[[[(2,1),(4,3)]]]'],
    ['flipCoordinates(NULL)', 'Nullable(Nothing)', null],
    ['flipCoordinates([]::Ring)', 'Ring', '[]'],
    ['flipCoordinates(materialize([(1.,2.),(3.,4.)]))', 'Array(Tuple(Float64, Float64))', '[(2,1),(4,3)]'],
  ],
  readWKB: [
    ['readWKB(wkb((1.,2.)::Point))', 'Geometry', '(1,2)'],
    [
      'readWKB(wkb([[(0,0),(10,0),(10,10)],[(4,4),(5,4),(5,5)]]::Polygon))', 'Geometry',
      '[[(0,0),(10,0),(10,10)],[(4,4),(5,4),(5,5)]]',
    ],
    [
      'variantType(readWKB(wkb([(1.,2.),(3.,4.)]::MultiPoint)))',
      "Enum8('None' = -1, 'LineString' = 0, 'MultiLineString' = 1, 'MultiPolygon' = 2, 'Point' = 3, 'Polygon' = 4," +
      " 'Ring' = 5, 'MultiPoint' = 6)", 'MultiPoint',
    ],
    ['readWKB(NULL)', 'Nullable(Nothing)', null],
    ["readWKB(toNullable(unhex('0101000000000000000000F03F0000000000000040')))", 'Geometry', '(1,2)'],
  ],
  readWKBLineString: [
    ['readWKBLineString(wkb([(1.,2.),(3.,4.)]::LineString))', 'LineString', '[(1,2),(3,4)]'],
    ["readWKBLineString(unhex('010200000000000000'))", 'LineString', '[]'],
  ],
  readWKBMultiLineString: [
    [
      'readWKBMultiLineString(wkb([[(0,0),(10,0)],[(4,4),(5,4),(5,5)]]::MultiLineString))', 'MultiLineString',
      '[[(0,0),(10,0)],[(4,4),(5,4),(5,5)]]',
    ],
    ["readWKBMultiLineString(unhex('010500000000000000'))", 'MultiLineString', '[]'],
  ],
  readWKBMultiPoint: [
    ['readWKBMultiPoint(wkb([(1.,2.),(3.,4.)]::MultiPoint))', 'MultiPoint', '[(1,2),(3,4)]'],
    ["readWKBMultiPoint(unhex('010400000000000000'))", 'MultiPoint', '[]'],
    [
      "readWKBMultiPoint(unhex('0104000000020000000101000000000000000000F03F0000000000000040000000000140080000000000004" +
      "010000000000000'))", 'MultiPoint', '[(1,2),(3,4)]',
    ],
  ],
  readWKBMultiPolygon: [
    [
      'readWKBMultiPolygon(wkb([[[(0,0),(10,0),(10,10)]],[[(-10,-10),(-10,-9),(-9,10)]]]::MultiPolygon))', 'MultiPolygon',
      '[[[(0,0),(10,0),(10,10)]],[[(-10,-10),(-10,-9),(-9,10)]]]',
    ],
    ["readWKBMultiPolygon(unhex('010600000000000000'))", 'MultiPolygon', '[]'],
  ],
  readWKBPoint: [
    ['readWKBPoint(wkb((1.,2.)::Point))', 'Point', '(1,2)'],
    ["readWKBPoint(unhex('0101000000000000000000F03F0000000000000040FF'))", 'Point', '(1,2)'],
    ["readWKBPoint(unhex('0101000000000000000000F87F000000000000F87F'))", 'Point', '(nan,nan)'],
    ["readWKBPoint(toNullable(unhex('0101000000000000000000F03F0000000000000040')))", 'Nullable(Point)', '(1,2)'],
    ["readWKBPoint(toFixedString(unhex('0101000000000000000000F03F0000000000000040'),21))", 'Point', '(1,2)'],
  ],
  readWKBPolygon: [
    [
      'readWKBPolygon(wkb([[(0,0),(10,0),(10,10)],[(4,4),(5,4),(5,5)]]::Polygon))', 'Polygon',
      '[[(0,0),(10,0),(10,10)],[(4,4),(5,4),(5,5)]]',
    ],
    ["readWKBPolygon(unhex('010300000000000000'))", 'Polygon', '[[]]'],
    ["readWKBPolygon(unhex('01030000000100000000000000'))", 'Polygon', '[[]]'],
  ],
  readWKT: [
    ["readWKT('POINT (1 2)')", 'Geometry', '(1,2)'],
    ['readWKT(NULL)', 'Nullable(Nothing)', null],
    ["readWKT('POINT (1 2)'::Nullable(String))", 'Geometry', '(1,2)'],
    ["readWKT('POINT (1 2)'::LowCardinality(String))", 'Geometry', '(1,2)'],
    ["readWKT('POLYGON((2 0,10 0,10 10,0 10))')", 'Geometry', '[[(2,0),(10,0),(10,10),(0,10)]]'],
  ],
  readWKTLineString: [
    ["readWKTLineString('LINESTRING (1 1, 2 2, 3 3, 1 1)')", 'LineString', '[(1,1),(2,2),(3,3),(1,1)]'],
    ["readWKTLineString('LINESTRING ()')", 'LineString', '[]'],
    ["readWKTLineString('LINESTRING (1 1, )')", 'LineString', '[(1,1)]'],
    ["readWKTLineString('LINESTRING (1 1 2 2)')", 'LineString', '[(1,1),(2,2)]'],
    ["readWKTLineString('LINESTRING(1 1,,2 2)')", 'LineString', '[(1,1),(0,0),(2,2)]'],
  ],
  readWKTMultiLineString: [
    [
      "readWKTMultiLineString('MULTILINESTRING ((1 1, 2 2, 3 3), (4 4, 5 5, 6 6))')", 'MultiLineString',
      '[[(1,1),(2,2),(3,3)],[(4,4),(5,5),(6,6)]]',
    ],
    ["readWKTMultiLineString('MULTILINESTRING ((1 1))')", 'MultiLineString', '[[(1,1)]]'],
    ["readWKTMultiLineString('MULTILINESTRING EMPTY')", 'MultiLineString', '[]'],
    ["readWKTMultiLineString('MULTILINESTRING ()')", 'MultiLineString', '[]'],
    ["readWKTMultiLineString('MULTILINESTRING ((1 1),())')", 'MultiLineString', '[[(1,1)],[]]'],
  ],
  readWKTMultiPoint: [
    ["readWKTMultiPoint('MULTIPOINT ((1 1),(2 2))')", 'MultiPoint', '[(1,1),(2,2)]'],
    ["readWKTMultiPoint('MULTIPOINT (1 1,2 2)')", 'MultiPoint', '[(1,1),(2,2)]'],
    ["readWKTMultiPoint('MULTIPOINT EMPTY')", 'MultiPoint', '[]'],
    ["readWKTMultiPoint('MULTIPOINT ()')", 'MultiPoint', '[]'],
  ],
  readWKTMultiPolygon: [
    [
      "readWKTMultiPolygon('MULTIPOLYGON(((2 0,10 0,10 10,0 10,2 0),(4 4,5 4,5 5,4 5,4 4)),((-10 -10,-10 -9,-9 10," +
      "-10 -10)))')", 'MultiPolygon',
      '[[[(2,0),(10,0),(10,10),(0,10),(2,0)],[(4,4),(5,4),(5,5),(4,5),(4,4)]],[[(-10,-10),(-10,-9),(-9,10),(-10,-10)]]]',
    ],
    ["readWKTMultiPolygon('MULTIPOLYGON EMPTY')", 'MultiPolygon', '[]'],
    ["readWKTMultiPolygon('MULTIPOLYGON()')", 'MultiPolygon', '[]'],
    ["readWKTMultiPolygon('MULTIPOLYGON(())')", 'MultiPolygon', '[[[]]]'],
    ["readWKTMultiPolygon('MULTIPOLYGON((()))')", 'MultiPolygon', '[[[]]]'],
  ],
  readWKTPoint: [
    ["readWKTPoint('POINT (1.2 3.4)')", 'Point', '(1.2,3.4)'],
    ["readWKTPoint('POINT(nan inf)')", 'Point', '(nan,inf)'],
    ["readWKTPoint('POINT(0x10 1)')", 'Point', '(16,1)'],
    ['readWKTPoint(NULL)', 'Nullable(Nothing)', null],
    ["readWKTPoint(toLowCardinality('POINT (1.2 3.4)'))", 'Point', '(1.2,3.4)'],
  ],
  readWKTPolygon: [
    ["readWKTPolygon('POLYGON((2 0,10 0,10 10,0 10,2 0))')", 'Polygon', '[[(2,0),(10,0),(10,10),(0,10),(2,0)]]'],
    ["readWKTPolygon('POLYGON((2 0,10 0))')", 'Polygon', '[[(2,0),(10,0)]]'],
    ["readWKTPolygon('POLYGON()')", 'Polygon', '[[]]'],
    ["readWKTPolygon('POLYGON((0 0,10 0,10 10,0 10,0 0),())')", 'Polygon', '[[(0,0),(10,0),(10,10),(0,10),(0,0)],[]]'],
    [
      "readWKTPolygon('POLYGON((0 0,0 0,10 0,10 0,10 10,0 10,0 0,0 0))')", 'Polygon',
      '[[(0,0),(0,0),(10,0),(10,0),(10,10),(0,10),(0,0),(0,0)]]',
    ],
  ],
  readWKTRing: [
    ["readWKTRing('POLYGON((1 1, 2 2, 3 3, 1 1))')", 'Ring', '[(1,1),(2,2),(3,3),(1,1)]'],
    ["readWKTRing('POLYGON EMPTY')", 'Ring', '[]'],
    ["readWKTRing('POLYGON(())')", 'Ring', '[]'],
    ["readWKTRing('POLYGON((0 0,10 0,10 10,0 10,0 0))')", 'Ring', '[(0,0),(10,0),(10,10),(0,10),(0,0)]'],
    ["readWKTRing('POLYGON((0 0,10 0,10 10,0 10))')", 'Ring', '[(0,0),(10,0),(10,10),(0,10)]'],
  ],
  svg: [
    ['svg((1.,2.))', 'String', '<circle cx="1" cy="2" r="5" style=""/>'],
    [
      "svg([[(0,0),(10,0),(10,10),(0,10)],[(4,4),(5,4),(5,5),(4,5)]]::Polygon,'x')", 'String',
      '<g fill-rule="evenodd"><path d="M 0,0 L 0,10 L 10,10 L 10,0 L 0,0M 4,4 L 5,4 L 5,5 L 4,5 L 4,4 z " style="x"/></g>',
    ],
    ["svg([]::Ring,'x')", 'String', '<polygon points="" style="x"/>'],
    ["svg([[]]::Polygon,'x')", 'String', '<g fill-rule="evenodd"><path d=" z " style="x"/></g>'],
    ["svg(NULL,'x')", 'Nullable(Nothing)', null],
  ],
  wkb: [
    [
      'hex(wkb([(1.,2.),(3.,4.)]::LineString))', 'String',
      '010200000002000000000000000000F03F000000000000004000000000000008400000000000001040',
    ],
    [
      'hex(wkb([[[(0,0),(10,0),(10,10)]],[[(-10,-10),(-10,-9),(-9,10)]]]::MultiPolygon))', 'String',
      '0106000000020000000103000000010000000300000000000000000000000000000000000000000000000000244000000000000000000000' +
      '00000000244000000000000024400103000000010000000300000000000000000024C000000000000024C000000000000024C00000000000' +
      '0022C000000000000022C00000000000002440',
    ],
    ['hex(wkb([]::LineString))', 'String', '010200000000000000'],
    ['hex(wkb([]::MultiLineString))', 'String', '010500000000000000'],
    [
      'hex(wkb([[],[(1,1),(2,2)]]::MultiLineString))', 'String',
      '010500000002000000010200000000000000010200000002000000000000000000F03F000000000000F03F00000000000000400000000000' +
      '000040',
    ],
  ],
  wkt: [
    ['wkt((1.,2.))', 'String', 'POINT(1 2)'],
    ['wkt([]::Ring)', 'String', 'POLYGON()'],
    ['wkt([]::MultiPolygon)', 'String', 'MULTIPOLYGON()'],
    ['wkt([(1,2),(3,4),(5,6)]::Ring)', 'String', 'POLYGON((1 2,3 4,5 6))'],
    ['wkt([[],[(4,4),(5,4),(5,5),(4,5)]]::Polygon)', 'String', 'POLYGON((),(4 4,5 4,5 5,4 5,4 4))'],
  ],
});

testFunctionErrors('WKT, WKB and SVG functions reject wrong arguments', [
  ['flipCoordinates((1,2))', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['flipCoordinates([])', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ["readWKB('')", 'BAD_ARGUMENTS'],
  ["readWKB('a')", 'BAD_ARGUMENTS'],
  ["readWKBLineString(unhex('0102000000FFFFFFFF000000000000F03F0000000000000040'))", 'TOO_LARGE_ARRAY_SIZE'],
  ["readWKBMultiLineString(unhex('010500000001000000010100000000000000000000000000000000000000'))", 'BAD_ARGUMENTS'],
  ["readWKBMultiLineString(unhex('01050000000100000005'))", 'BAD_ARGUMENTS'],
  ["readWKBMultiPoint(unhex('0104000000010000000102000000'))", 'CANNOT_READ_ALL_DATA'],
  ["readWKBMultiPoint(unhex('01040000000100000001090000000100000000000000000000000000000000000000'))", 'BAD_ARGUMENTS'],
  ["readWKBMultiPolygon(unhex('0106000000FFFFFFFF'))", 'TOO_LARGE_ARRAY_SIZE'],
  ["readWKBMultiPolygon(unhex('01060000000100000001020000000100000000000000000000000000000000000000'))", 'BAD_ARGUMENTS'],
  ['readWKBPoint(wkb([(1.,2.),(3.,4.)]::LineString))', 'BAD_ARGUMENTS'],
  ["readWKBPoint('a')", 'BAD_ARGUMENTS'],
  ["readWKT('GEOMETRYCOLLECTION(POINT(1 1))')", 'BAD_ARGUMENTS'],
  ["readWKT('POINT (1 2)'::FixedString(11))", 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ["readWKTLineString('LINESTRING ((1 1),(2 2))')", 'CANNOT_PARSE_TEXT'],
  ["readWKTLineString('LINESTRING(1 1')", 'CANNOT_PARSE_TEXT'],
  ["readWKTMultiLineString('MULTILINESTRING (EMPTY)')", 'CANNOT_PARSE_TEXT'],
  ["readWKTMultiLineString('LINESTRING (1 1)')", 'CANNOT_PARSE_TEXT'],
  ["readWKTMultiPoint('MULTIPOINT ((1 1),2 2)')", 'CANNOT_PARSE_TEXT'],
  ["readWKTMultiPolygon('MULTIPOLYGON(EMPTY)')", 'CANNOT_PARSE_TEXT'],
  ["readWKTMultiPolygon('POLYGON((2 0,10 0,10 10,0 10,2 0))')", 'CANNOT_PARSE_TEXT'],
  ["readWKTPoint('POINT(1 2 3)')", 'CANNOT_PARSE_TEXT'],
  ["readWKTPoint('POINT(nan(1) 1)')", 'CANNOT_PARSE_TEXT'],
  ["readWKTPolygon('BOX(0 0,3 3)')", 'CANNOT_PARSE_TEXT'],
  ["readWKTPolygon('POLYGON((1 1),,(1 1))')", 'CANNOT_PARSE_TEXT'],
  ["readWKTRing('LINESTRING (1 1, 2 2, 3 3, 1 1)')", 'CANNOT_PARSE_TEXT'],
  ["readWKTRing('POLYGON()')", 'CANNOT_PARSE_TEXT'],
  ["svg((1,2),'b')", 'BAD_ARGUMENTS'],
  ["svg((1.,2.),'x'::FixedString(3))", 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['hex(wkb((1.,2.)))', 'BAD_ARGUMENTS'],
  ['hex(wkb([]::Ring))', 'BAD_ARGUMENTS'],
  ['wkt((1,2))', 'BAD_ARGUMENTS'],
  ['wkt((-0., nan))', 'ILLEGAL_TYPE_OF_ARGUMENT'],
]);

testCoordinateDigests('WKT, WKB and SVG functions match ClickHouse for many coordinates', [
  ['wkt((a, b)::Point)', '12431896757306044725'],
  ['hex(wkb([(a, b), (c, d)]::LineString))', '3195923457857445412'],
  ["readWKTPoint(concat('POINT(', toString(a), ' ', toString(b), ')'))", '7993673570450433402'],
  ['readWKBLineString(wkb([(a, b), (c, d)]::LineString))', '14906864816083079083'],
  ['svg([[(a, b), (c, d), (a, d)]]::Polygon)', '3658696666166084603'],
]);
