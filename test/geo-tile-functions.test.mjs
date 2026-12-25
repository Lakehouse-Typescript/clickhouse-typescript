import { testFunctionCases, testFunctionErrors } from './helpers/function-cases.mjs';
import { testCoordinateDigests } from './helpers/geo-cases.mjs';

testFunctionCases({
  MVTBoundingBox: [
    [
      'MVTBoundingBox(0, 0, 0)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(-180,-85.05112877980659,180,85.05112877980659)',
    ],
    [
      'MVTBoundingBox(10, 550, 335)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(13.359375,52.48278022207825,13.7109375,52.69636107827449)',
    ],
    [
      'MVTBoundingBox(10, 550, 335, 0.1)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(13.32421875,52.46136486121836,13.74609375,52.71766193497493)',
    ],
    [
      'MVTBoundingBox(10, 550, 335, 0)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(13.359375,52.48278022207825,13.7109375,52.69636107827449)',
    ],
    [
      'MVTBoundingBox(10, 550, 335, 1)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(13.0078125,52.26815737376819,14.0625,52.90890204777028)',
    ],
    [
      'MVTBoundingBox(10, 550, 335, toFloat32(0.1))',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(13.324218749476131,52.46136486089918,13.746093750523869,52.717661935292284)',
    ],
    [
      'MVTBoundingBox(10, 550, 335, toDecimal32(0.1,2))',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(13.32421875,52.46136486121836,13.74609375,52.71766193497493)',
    ],
    [
      'MVTBoundingBox(32, 5, 5)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(-179.99999958090484,85.05112873642184,-179.9999994970858,85.05112874365264)',
    ],
    [
      'MVTBoundingBox(31, 2147483647, 2147483647)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(179.99999983236194,-85.05112877980659,180,-85.051128765345)',
    ],
    [
      'MVTBoundingBox(30, 5, 5)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(-179.99999832361937,85.05112860626755,-179.99999798834324,85.05112863519071)',
    ],
    [
      'MVTBoundingBox(24, 16777215, 0)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(179.99997854232788,85.05112692872288,180,85.05112877980659)',
    ],
    [
      'MVTBoundingBox(toLowCardinality(1), 0, 0)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(-180,0,0,85.05112877980659)',
    ],
    [
      'MVTBoundingBox(0, 0, 0, 1.)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(-180,-85.05112877980659,180,85.05112877980659)',
    ],
    [
      'MVTBoundingBox(1, 1, 1, 1.)',
      'Tuple(\n    min_lon Float64,\n    min_lat Float64,\n    max_lon Float64,\n    max_lat Float64)',
      '(-180,-85.05112877980659,180,85.05112877980659)',
    ],
  ],
  MVTBoundingBoxMercator: [
    [
      'MVTBoundingBoxMercator(0, 0, 0)',
      'Tuple(\n    min_x Float64,\n    min_y Float64,\n    max_x Float64,\n    max_y Float64)', '(0,0,4294967296,4294967296)',
    ],
    [
      'MVTBoundingBoxMercator(1, 0, 0)',
      'Tuple(\n    min_x Float64,\n    min_y Float64,\n    max_x Float64,\n    max_y Float64)', '(0,0,2147483648,2147483648)',
    ],
    [
      'MVTBoundingBoxMercator(10, 550, 335)',
      'Tuple(\n    min_x Float64,\n    min_y Float64,\n    max_x Float64,\n    max_y Float64)',
      '(2306867200,1405091840,2311061504,1409286144)',
    ],
    [
      'MVTBoundingBoxMercator(10, 550, 335, 0.1)',
      'Tuple(\n    min_x Float64,\n    min_y Float64,\n    max_x Float64,\n    max_y Float64)',
      '(2306447769.6,1404672409.6,2311480934.4,1409705574.4)',
    ],
    [
      'MVTBoundingBoxMercator(31, 550, 335)',
      'Tuple(\n    min_x Float64,\n    min_y Float64,\n    max_x Float64,\n    max_y Float64)', '(1100,670,1102,672)',
    ],
    [
      'MVTBoundingBoxMercator(32, 550, 335)',
      'Tuple(\n    min_x Float64,\n    min_y Float64,\n    max_x Float64,\n    max_y Float64)', '(550,335,551,336)',
    ],
    [
      'MVTBoundingBoxMercator(32, 550, 335, 0.25)',
      'Tuple(\n    min_x Float64,\n    min_y Float64,\n    max_x Float64,\n    max_y Float64)',
      '(549.75,334.75,551.25,336.25)',
    ],
    [
      'MVTBoundingBoxMercator(0, 0, 0, 1.)',
      'Tuple(\n    min_x Float64,\n    min_y Float64,\n    max_x Float64,\n    max_y Float64)', '(0,0,4294967296,4294967296)',
    ],
  ],
  MVTEncodeGeom: [
    ['MVTEncodeGeom((13.37, 52.52)::Point, 10, 550, 335)', 'Geometry', '(124,3384)'],
    ['MVTEncodeGeom((13.37, 90.)::Point, 0, 0, 0, 4096, 256, 0)', 'Geometry', '(2200,0)'],
    ['MVTEncodeGeom(NULL::Geometry, 0, 0, 0)', 'Geometry', ''],
    ['MVTEncodeGeom((1, 5.)::Point::Geometry, 0, 0, 0)', 'Geometry', '(2059,1991)'],
    ['MVTEncodeGeom([]::MultiPoint, 1, 0, 0, 4096, 0)', 'Geometry', ''],
    ['MVTEncodeGeom([(-100, 5.)]::LineString, 1, 0, 0)', 'Geometry', ''],
    ['MVTEncodeGeom([(-100,5),(-100,5.00001),(-100.0001,5)]::Ring, 1, 0, 0)', 'Geometry', ''],
    ['MVTEncodeGeom([]::MultiPolygon, 1, 0, 0)', 'Geometry', ''],
    ['MVTEncodeGeom([]::Ring, 1, 0, 0)', 'Geometry', ''],
    ['MVTEncodeGeom((1.,2.),toNullable(2),1,2,4096)', 'Geometry', ''],
    ['MVTEncodeGeom((1.,2.),materialize(0),0,0,4096)', 'Geometry', '(2059,2025)'],
    ['MVTEncodeGeom((1.,2.),toBool(0),0,0,4096)', 'Geometry', '(2059,2025)'],
    ['MVTEncodeGeom([[(1,1)],[]]::MultiLineString,0,0,0,4096,1,0)', 'Geometry', '[[(2059,2037)],[]]'],
    [
      'MVTEncodeGeom([[(0,0),(0,50),(50,50),(50,0)],[(0,20),(0,40),(20,40),(20,20)]]::Polygon,0,0,0,360,0)', 'Geometry',
      '[[[(180,136),(200,136),(200,160),(180,160),(180,180),(230,180),(230,122),(180,122),(180,136)]]]',
    ],
  ],
});

testFunctionErrors('tile functions reject wrong arguments', [
  ['MVTBoundingBox(10, 550, 335, -0.1)', 'ARGUMENT_OUT_OF_BOUND'],
  ['MVTBoundingBox(10, 550, 335, nan)', 'ARGUMENT_OUT_OF_BOUND'],
  ['MVTBoundingBox(-1, 0, 0)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['MVTBoundingBox(1, 0., 0)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['MVTBoundingBox(toNullable(1), 0, 0)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['MVTBoundingBox(1, 0, 0, NULL)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['MVTBoundingBoxMercator(10, 550, 335, -0.6)', 'ARGUMENT_OUT_OF_BOUND'],
  ['MVTBoundingBoxMercator(33, 550, 335)', 'ARGUMENT_OUT_OF_BOUND'],
  ['MVTBoundingBoxMercator(10, 550, 1024)', 'ARGUMENT_OUT_OF_BOUND'],
  ['MVTBoundingBoxMercator(10, 550, 335, nan)', 'ARGUMENT_OUT_OF_BOUND'],
  ['MVTEncodeGeom((nan, 5.)::Point, 0, 0, 0)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['MVTEncodeGeom((1, 5.)::Point, 0, 0, 0, 0)', 'ARGUMENT_OUT_OF_BOUND'],
  ['MVTEncodeGeom((1, 5.)::Point, 0, 0, 0, 1, 1, 1, 1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['MVTEncodeGeom(NULL, 0, 0, 0)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['MVTEncodeGeom((1.,2.),0,0,0,4096,18446744073709551615)', 'ARGUMENT_OUT_OF_BOUND'],
  ['MVTEncodeGeom((1.,2.),NULL,40,0,2147483647,18)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
]);

testCoordinateDigests('tile functions match ClickHouse for many coordinates', [
  ['MVTBoundingBox((n % 20)::UInt8, n % pow(2, n % 20)::UInt32, (n * 7) % pow(2, n % 20)::UInt32)', '2143277994415018606'],
  ['MVTEncodeGeom((a, b)::Point, 0, 0, 0)', '9646575257756659966'],
  ['MVTEncodeGeom([(a, b), (c, d), (a, d)]::LineString, 1, 1, 0, 4096, 64)', '8985081892832010017'],
  [
    'MVTEncodeGeom([[(a, b), (c, d), (b, b), (d, d), (a, d)], [(c, b), (a, d), (a, a)]]::Polygon, 0, 0, 0, 200)',
    '120520775830985175',
  ],
  [
    'MVTEncodeGeom([[[(a, b), (c, d), (b, b)]], [[(d, d), (a, d), (c, b)], [(a, d), (a, a), (d, c)]]]::MultiPolygon,' +
    ' 1, 1, 1, 256, 8)', '8552455843328892430',
  ],
]);
