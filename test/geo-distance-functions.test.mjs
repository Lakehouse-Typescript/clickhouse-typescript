import { testFunctionCases, testFunctionErrors } from './helpers/function-cases.mjs';
import { testCoordinateDigests } from './helpers/geo-cases.mjs';

testFunctionCases({
  geoDistance: [
    ['geoDistance(38.8976, -77.0366, 39.9496, -75.1503)', 'Float64', '212458.82819586992'],
    ['geoDistance(1, 2, 3, 4)', 'Float32', '313588.1'],
    ['geoDistance(1::Float32, 2::Float32, 3::Float32, 4::Float32)', 'Float32', '313588.1'],
    ['geoDistance(0., 90., 0., -90.)', 'Float64', '19902103.199999996'],
    ['geoDistance(0., 90., 0., 90.)', 'Float64', '0'],
  ],
  geohashDecode: [
    ["geohashDecode('ezs42')", 'Tuple(\n    longitude Float64,\n    latitude Float64)', '(-5.60302734375,42.60498046875)'],
    [
      "geohashDecode('ezs42ezs42ez')", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(-5.59262590482831,42.60429776273668)',
    ],
    [
      "geohashDecode('ezs42'::FixedString(5))", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(-5.60302734375,42.60498046875)',
    ],
    ['geohashDecode(NULL)', 'Nullable(Nothing)', null],
    [
      "geohashDecode(toLowCardinality('ezs42'))", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(-5.60302734375,42.60498046875)',
    ],
  ],
  geohashEncode: [
    ['geohashEncode(-5.60302734375, 42.593994140625)', 'String', 'ezs42d000000'],
    ['geohashEncode(-5.60302734375, 42.593994140625, materialize(5))', 'String', 'ezs42'],
    ['geohashEncode(-5.60302734375::Float32, 42.593994140625::Float32, 12)', 'String', 'ezs42d000000'],
    ['geohashEncode(-5.,1.,NULL)', 'Nullable(Nothing)', null],
    ['geohashEncode(inf, 1.)', 'String', 'xbpvxypcrvxb'],
  ],
  geohashesInBox: [
    ['geohashesInBox(24.48, 40.56, 24.785, 40.81, 4)', 'Array(String)', "['sx1q','sx1r','sx32','sx1w','sx1x','sx38']"],
    [
      'geohashesInBox(-200., -100., 200., 100., 1)', 'Array(String)',
      "['0','2','8','b','1','3','9','c','4','6','d','f','5','7','e','g','h','k','s','u','j','m','t','v','n','q','w','y'," +
      "'p','r','x','z']",
    ],
    ['geohashesInBox(1.,1.,nan,2.,2)', 'Array(String)', '[]'],
    ['geohashesInBox(1.,1.,2.,2.,NULL)', 'Nullable(Nothing)', null],
    ['geohashesInBox(1.::Nullable(Float64),1.,2.,2.,1)', 'Array(String)', "['s']"],
  ],
  greatCircleAngle: [
    ['greatCircleAngle(0, 0, 45, 0)', 'Float32', '44.99998'],
    ['greatCircleAngle(1, 2, 3, 4)', 'Float32', '2.8264892'],
    ['greatCircleAngle(1., 2, 3, 4)', 'Float64', '2.8264892466398885'],
    ['greatCircleAngle(1., 2, 100, 4)', 'Float64', '98.83024219440458'],
    ['greatCircleAngle(0., 90., 0., -90.)', 'Float64', '180'],
  ],
  greatCircleDistance: [
    ['greatCircleDistance(55.755831, 37.617673, -55.755831, -37.617673)', 'Float64', '14128352.575065022'],
    ['greatCircleDistance(1, NULL, 3, 4)', 'Nullable(Nothing)', null],
    ['greatCircleDistance(1, toLowCardinality(2), 3, 4)', 'LowCardinality(Float32)', '314291.62'],
    ['greatCircleDistance(1, 2, 3, inf)', 'Float64', 'inf'],
    ['greatCircleDistance(1000, 2, 3, 4.)', 'Float64', '70734505.29150343'],
  ],
  pointInEllipses: [
    ['pointInEllipses(10., 10., 10., 9.1, 1., 0.9999)', 'UInt8', '1'],
    ['pointInEllipses(10., 10., 10., 9., 1., 1.)', 'UInt8', '1'],
    ['pointInEllipses(NULL, 10., 10., 9., 1., 1.)', 'Nullable(Nothing)', null],
    ['pointInEllipses(9::Nullable(Float64), 10., 10., 9., 1., 1.)', 'Nullable(UInt8)', '0'],
  ],
  pointInPolygon: [
    ['pointInPolygon((3., 3.), [(6, 0), (8, 4), (5, 8), (0, 2)])', 'UInt8', '1'],
    ['pointInPolygon((0., 0.), [(0, 0), (10, 0), (10, 10), (0, 10)])', 'UInt8', '1'],
    [
      'arrayMap(i -> pointInPolygon((i % 11, intDiv(i, 11)), materialize([(0, 0), (10, 0), (10, 10), (0, 10)])),' +
      ' range(121))', 'Array(UInt8)',
      '[1,1,1,1,1,1,1,1,1,1,0,1,1,1,1,1,1,1,1,1,1,0,1,1,1,1,1,1,1,1,1,1,0,1,1,1,1,1,1,1,1,1,1,0,1,1,1,1,1,1,1,1,1,1,0,1,' +
      '1,1,1,1,1,1,1,1,1,0,1,1,1,1,1,1,1,1,1,1,0,1,1,1,1,1,1,1,1,1,1,0,1,1,1,1,1,1,1,1,1,1,0,1,1,1,1,1,1,1,1,1,1,0,0,0,' +
      '0,0,0,0,0,0,0,0,0]',
    ],
    ['pointInPolygon((1., 1.), materialize([]::Polygon))', 'UInt8', '1'],
    ['pointInPolygon((1., 1.), materialize([[(0, 0), (10, 0), (10, 10), (0, 10)]]::Polygon::Geometry))', 'Nullable(UInt8)', '1'],
  ],
});

testFunctionErrors('distance and geohash functions reject wrong arguments', [
  ['geohashDecode(1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ["geohashDecode('ezs42','a')", 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH'],
  ['geohashEncode(-5.60302734375, 42.593994140625, 5.)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ["geohashEncode('-5', 42)", 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['geohashesInBox(24.48, 40.56, 24.785, 40.81, 0)', 'TOO_LARGE_ARRAY_SIZE'],
  ['geohashesInBox(24.48, 40.56, 24.785, 40.81, 4::Int8)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ["greatCircleDistance('1', 2, 3, 4)", 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['greatCircleDistance(1, 2, 3, 4, 5)', 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH'],
  ['pointInEllipses(10, 10, 10, 9, 1, 1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['pointInEllipses(materialize(10.), materialize(10.), 10, 9., 1., 1.)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['pointInPolygon((3., 3.), (3.,3.)::Point::Geometry)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['pointInPolygon((1., 1.), [(0, 0), (10, 0), (10, nan), (0, 10)])', 'BAD_ARGUMENTS'],
]);

testCoordinateDigests('distance and geohash functions match ClickHouse for many coordinates', [
  ['greatCircleDistance(a, b, c, d)', '10784852710491422553'],
  ['geoDistance(a, b, c, d)', '7369924275098785645'],
  ['greatCircleAngle(a, b, c, d)', '14732257429310857381'],
  ['greatCircleDistance(toFloat32(a), toFloat32(b), toFloat32(c), toFloat32(d))', '14362708995888008206'],
  ['geohashEncode(a, b, 1 + n % 12)', '5044056725927127282'],
  ['geohashDecode(geohashEncode(a, b, 1 + n % 12))', '12467449486032690982'],
  [
    'pointInPolygon((a, b), [(-100., -60.), (120., -50.), (30., 5.), (90., 70.), (-140., 40.)], [(-20., -10.), (20.,' +
    ' -10.), (0., 20.)])', '12500900367437329332',
  ],
  ['pointInPolygon((a, b), [(c, d), (d, b / 2), (-150., 80.)])', '3836465328927699353'],
  ['pointInEllipses(a, b, 10., 10., 120., 50., -90., 0., 40., 80.)', '15448192475777974245'],
]);
