import { testFunctionCases, testFunctionErrors } from './helpers/function-cases.mjs';
import { testCoordinateDigests } from './helpers/geo-cases.mjs';

testFunctionCases({
  areaCartesian: [
    ['areaCartesian([(0.,0.),(10.,0.),(10.,10.),(0.,10.)])', 'Float64', '-100'],
    ['areaCartesian([[(0,0),(10,0),(10,10)]]::MultiLineString)', 'Float64', '0'],
    ['areaCartesian([]::Ring)', 'Float64', '0'],
    ['areaCartesian(NULL::Geometry)', 'Float64', '0'],
    ['areaCartesian([(inf,0.),(1.,1.),(1.,2.)])', 'Float64', '0'],
  ],
  areaSpherical: [
    ['areaSpherical([(0.,0.),(10.,0.),(10.,10.),(0.,10.)])', 'Float64', '-0.03038215667460244'],
    ['areaSpherical([(0,80),(90,80),(180,80),(-90,80)]::Ring)', 'Float64', '4.666464279772962'],
    ['areaSpherical((1.,2.)::Point)', 'Float64', '0'],
    ['areaSpherical([]::Ring)', 'Float64', '0'],
    ['areaSpherical([(inf,0.),(1.,1.),(1.,2.),(3.,3.)])', 'Float64', 'nan'],
  ],
  geometryIntersectCartesian: [
    ['geometryIntersectCartesian([(2,2),(2,3),(3,3),(3,2)]::Ring, [(3,3),(3,4),(4,4),(4,3)]::Ring)', 'UInt8', '1'],
    [
      'geometryIntersectCartesian([[(0,0),(0,10),(10,10),(10,0)],[(1,1),(9,1),(9,9),(1,9)]]::Polygon, [(4,4),(5,' +
      '5)]::LineString)', 'UInt8', '0',
    ],
    ['geometryIntersectCartesian(NULL::Geometry, (0.,0.)::Point::Geometry)', 'Nullable(UInt8)', null],
    ['geometryIntersectCartesian([]::LineString, [(3,3),(5,5)]::LineString)', 'UInt8', '0'],
    ['geometryIntersectCartesian([[(3,3),(4,4)],[]]::MultiLineString, (3.,3.)::Point)', 'UInt8', '1'],
  ],
  geometryIntersectSpherical: [
    ['geometryIntersectSpherical([(2,2),(2,3),(3,3),(3,2)]::Ring, [(3,3),(3,4),(4,4),(4,3)]::Ring)', 'UInt8', '1'],
    ['geometryIntersectSpherical((5,10.03)::Point, [(0,10),(10,10)]::LineString)', 'UInt8', '0'],
    ['geometryIntersectSpherical((361,1)::Point, [(0,0),(5,0),(5,5),(0,5)]::Ring)', 'UInt8', '1'],
    ['geometryIntersectSpherical([(170,-80),(80,-80),(0,-80),(-90,-80)]::Ring, (10,0)::Point)', 'UInt8', '0'],
    ['geometryIntersectSpherical([(0,80),(180,80)]::LineString, [(90,85),(-91,85)]::LineString)', 'UInt8', '1'],
  ],
  perimeterCartesian: [
    ['perimeterCartesian([(0.,0.),(10.,0.),(10.,10.),(0.,10.)])', 'Float64', '30'],
    ['perimeterCartesian([(0,0),(10,0),(10,10)]::Ring::Geometry)', 'Float64', '20'],
    ['perimeterCartesian([]::Ring)', 'Float64', '0'],
    ['perimeterCartesian(NULL::Geometry)', 'Float64', '0'],
    ['perimeterCartesian([(nan,0.),(1.,1.),(1.,2.),(3.,3.)])', 'Float64', 'nan'],
  ],
  perimeterSpherical: [
    ['perimeterSpherical([(0.,0.),(10.,0.),(10.,10.),(0.,10.)])', 'Float64', '0.5209406305887936'],
    ['perimeterSpherical([(0,0),(10,0),(10,10)]::LineString)', 'Float64', '0'],
    ['perimeterSpherical([(0,0),(10,0),(10,10)]::Ring::Geometry)', 'Float64', '0.3490658503988659'],
    ['perimeterSpherical([[(0,0),(10,0),(10,10)],[(1,1),(2,1),(2,2)]]::Polygon)', 'Float64', '0.3839697771502998'],
    ['perimeterSpherical([(1,1),(2,2)]::Ring)', 'Float64', '0.02467829729054668'],
  ],
  polygonAreaCartesian: [
    ['polygonAreaCartesian([(0.,0.),(10.,0.),(10.,10.),(0.,10.)])', 'Float64', '-100'],
    ['polygonAreaCartesian([(0,0),(10,0),(10,10)]::Ring::Geometry)', 'Nullable(Float64)', '0'],
    ['polygonAreaCartesian([(0,0),(10,0),(10,10)]::LineString::Geometry)', 'Nullable(Float64)', '0'],
    ['polygonAreaCartesian([(0,0),(10,0),(10,10)]::LineString)', 'Float64', '0'],
  ],
  polygonAreaSpherical: [
    ['polygonAreaSpherical([(0.,0.),(10.,0.),(10.,10.),(0.,10.)])', 'Float64', '-0.03038215667460244'],
    ['polygonAreaSpherical([(0,0),(10,0),(10,10)]::Ring::Geometry)', 'Nullable(Float64)', '0'],
  ],
  polygonConvexHullCartesian: [
    [
      'polygonConvexHullCartesian([(0.,0.),(10.,0.),(5.,5.),(10.,10.),(0.,10.)])', 'Polygon',
      '[[(0,0),(0,10),(10,10),(10,0),(0,0)]]',
    ],
    [
      'polygonConvexHullCartesian([(0,0),(10,0),(5,5),(10,10),(0,10)]::LineString::Geometry)', 'Polygon',
      '[[(0,0),(0,10),(10,10),(10,0),(0,0)]]',
    ],
    ['polygonConvexHullCartesian([]::Ring)', 'Polygon', '[[]]'],
    ['polygonConvexHullCartesian(NULL::Geometry)', 'Polygon', '[]'],
    ['polygonConvexHullCartesian([[[]]]::MultiPolygon)', 'Polygon', '[[]]'],
  ],
  polygonPerimeterCartesian: [
    ['polygonPerimeterCartesian([(0.,0.),(10.,0.),(10.,10.),(0.,10.)])', 'Float64', '30'],
    ['polygonPerimeterCartesian([(0,0),(10,0),(10,10)]::LineString)', 'Float64', '0'],
    ['polygonPerimeterCartesian([(0,0),(10,0),(10,10)]::LineString::Geometry)', 'Nullable(Float64)', '0'],
  ],
  polygonPerimeterSpherical: [
    ['polygonPerimeterSpherical([(0.,0.),(10.,0.),(10.,10.),(0.,10.)])', 'Float64', '0.5209406305887936'],
    ['polygonPerimeterSpherical([(0,0),(10,0),(10,10)]::Ring::Geometry)', 'Nullable(Float64)', '0.3490658503988659'],
  ],
  polygonsDistanceCartesian: [
    [
      'polygonsDistanceCartesian([[[(0, 0), (0, 0.1), (0.1, 0.1), (0.1, 0)]]], [[[(10., 10.), (10., 40.), (40., 40.),' +
      ' (40., 10.), (10., 10.)]]])', 'Float64', '14.000714267493642',
    ],
    ['polygonsDistanceCartesian([(0,0),(0,1),(1,1)]::Ring, NULL::Geometry)', 'Nullable(Float64)', null],
    ['polygonsDistanceCartesian([(0,0),(0,1),(1,1)]::Ring, NULL)', 'Nullable(Nothing)', null],
    ['polygonsDistanceCartesian([(0,0),(0,10),(10,10),(10,0)]::LineString, [(3,3),(3,4),(4,4)]::Ring)', 'Float64', '3'],
    ['polygonsDistanceCartesian([[],[(0,0),(1,1),(1,2)]]::Polygon, [(3,3),(4,4),(4,5)]::Ring)', 'Float64', '2.23606797749979'],
  ],
  polygonsDistanceSpherical: [
    [
      'polygonsDistanceSpherical([[[(0, 0), (0, 0.1), (0.1, 0.1), (0.1, 0)]]], [[[(10., 10.), (10., 40.), (40., 40.),' +
      ' (40., 10.), (10., 10.)]]])', 'Float64', '0.24372872211133823',
    ],
    [
      'polygonsDistanceSpherical([(0,0),(0,1),(1,1)]::Ring::Geometry, [(3,3),(3,4),(4,4)]::Ring::Geometry)',
      'Nullable(Float64)', '0.049349074089409035',
    ],
    ['polygonsDistanceSpherical([(3.2,3.5)]::Ring, [(3,3),(4,4)]::Ring)', 'Float64', '0.003694666571654564'],
    ['polygonsDistanceSpherical([(170,0),(170,10),(-170,10),(-170,0)]::Ring, [(180,3),(180,4),(179,4)]::Ring)', 'Float64', '0'],
    ['polygonsDistanceSpherical([(170,80),(80,80),(0,80),(-90,80)]::Ring, [(40,89),(80,89),(120,88)]::Ring)', 'Float64', '0'],
  ],
  polygonsEqualsCartesian: [
    [
      'polygonsEqualsCartesian([[[(1., 1.), (1., 4.), (4., 4.), (4., 1.)]]], [[[(1., 1.), (1., 4.), (4., 4.), (4., 1.),' +
      ' (1., 1.)]]])', 'UInt8', '1',
    ],
    ['polygonsEqualsCartesian([]::Ring, []::Ring)', 'UInt8', '1'],
    ['polygonsEqualsCartesian([]::Ring, [(1,1),(1,4),(4,4),(4,2)]::Ring)', 'UInt8', '0'],
    ['polygonsEqualsCartesian([(1,1),(2,2),(3,3)]::LineString, [(1,1),(3,3)]::LineString)', 'UInt8', '1'],
    ['polygonsEqualsCartesian([]::MultiPoint, []::MultiPoint)', 'UInt8', '0'],
  ],
  polygonsIntersectCartesian: [
    [
      'polygonsIntersectCartesian([[[(2., 2.), (2., 3.), (3., 3.), (3., 2.)]]], [[[(1., 1.), (1., 4.), (4., 4.), (4.,' +
      ' 1.), (1., 1.)]]])', 'UInt8', '1',
    ],
    ['polygonsIntersectCartesian([]::Ring, [(3,3),(3,4),(4,4),(4,3)]::Ring)', 'UInt8', '0'],
    ['polygonsIntersectCartesian([(0,0),(0,10),(10,10),(10,0)]::Ring, [(3,3),(3,4),(4,4)]::Ring)', 'UInt8', '1'],
    [
      'polygonsIntersectCartesian([[]]::Polygon, [[(0,0),(0,10),(10,10),(10,0)],[(1,1),(9,1),(9,9),(1,9)]]::Polygon)', 'UInt8',
      '0',
    ],
    ['polygonsIntersectCartesian([]::Ring, []::Ring)', 'UInt8', '0'],
  ],
  polygonsIntersectSpherical: [
    ['polygonsIntersectSpherical([(2,2),(2,3),(3,3),(3,2)]::Ring, [(3,3),(3,4),(4,4),(4,3)]::Ring)', 'UInt8', '1'],
    ['polygonsIntersectSpherical([]::Ring, [(0,0),(2,2),(1,0)]::Ring)', 'UInt8', '0'],
    ['polygonsIntersectSpherical([(0,0),(0,10),(10,10),(10,0)]::Ring, [(5,10),(5,20),(8,20)]::Ring)', 'UInt8', '1'],
    [
      'polygonsIntersectSpherical([(170,-80),(80,-80),(0,-80),(-90,-80)]::Ring, [(40,-89),(80,-89),(120,-88)]::Ring)', 'UInt8',
      '1',
    ],
    ['polygonsIntersectSpherical([(170,80),(80,80),(0,80),(-90,80)]::Ring, [(40,-70),(80,-70),(120,-60)]::Ring)', 'UInt8', '0'],
  ],
  polygonsIntersectionCartesian: [
    [
      'polygonsIntersectionCartesian([(0,0),(0,3),(1,2.9),(2,2.6),(2.6,2),(2.9,1),(3,0)]::Ring,[(1,1),(1,4),(4,4),(4,' +
      '1)]::Ring)', 'MultiPolygon', '[[[(1,2.9),(2,2.6),(2.6,2),(2.9,1),(1,1),(1,2.9)]]]',
    ],
    ['polygonsIntersectionCartesian([(0,0),(0,10),(10,10),(10,0)]::Ring,[]::Ring)', 'MultiPolygon', '[]'],
    ['polygonsIntersectionCartesian([]::Ring,[(0,0),(0,10),(10,10),(10,0)]::Ring)', 'MultiPolygon', '[]'],
    [
      'polygonsIntersectionCartesian([[(-5,-5),(-5,15),(15,15),(15,-5)],[(1,1),(9,1),(9,9),(1,9)]]::Polygon,[(0,0),(0,' +
      '10),(10,10),(10,0)]::Ring)', 'MultiPolygon', '[[[(0,0),(0,10),(10,10),(10,0),(0,0)],[(1,1),(9,1),(9,9),(1,9),(1,1)]]]',
    ],
    [
      'polygonsIntersectionCartesian([(0,0),(0,10),(10,10),(10,0)]::Ring,[[[(1,1),(1,2),(2,2),(2,1)]],[[(8,3),(8,4),(14,' +
      '4),(14,3)],[(8.2,3.2),(12.4,3.2),(12.4,3.4)]]]::MultiPolygon)', 'MultiPolygon',
      '[[[(1,1),(1,2),(2,2),(2,1),(1,1)]],[[(10,4),(10,3.2857142857142865),(8.2,3.2),(10,3.2),(10,3),(8,3),(8,4),(10,4)]]]',
    ],
  ],
  polygonsIntersectionSpherical: [
    [
      'polygonsIntersectionSpherical([(0,0),(0,3),(1,2.9),(2,2.6),(2.6,2),(2.9,1),(3,0)]::Ring,[(1,1),(1,4),(4,4),(4,' +
      '1)]::Ring)', 'MultiPolygon', '[[[(1,2.9),(2,2.6),(2.6,2),(2.8999045319934122,1.0003183617852005),(1,1),(1,2.9)]]]',
    ],
    ['polygonsIntersectionSpherical([(0,0),(0,10),(10,10),(10,0)]::Ring,[]::Ring)', 'MultiPolygon', '[]'],
    ['polygonsIntersectionSpherical([]::Ring,[(0,0),(0,10),(10,10),(10,0)]::Ring)', 'MultiPolygon', '[]'],
    [
      'polygonsIntersectionSpherical([[(-5,-5),(-5,15),(15,15),(15,-5)],[(1,1),(9,1),(9,9),(1,9)]]::Polygon,[(0,0),(0,' +
      '10),(10,10),(10,0)]::Ring)', 'MultiPolygon', '[[[(0,0),(0,10),(10,10),(10,0),(0,0)],[(1,1),(9,1),(9,9),(1,9),(1,1)]]]',
    ],
    [
      'polygonsIntersectionSpherical([(0,0),(0,10),(10,10),(10,0)]::Ring,[[[(1,1),(1,2),(2,2),(2,1)]],[[(8,3),(8,4),(14,' +
      '4),(14,3)],[(8.2,3.2),(12.4,3.2),(12.4,3.4)]]]::MultiPolygon)', 'MultiPolygon',
      '[[[(1,1),(1,2),(2,2),(2,1),(1,1)]],[[(10,4.004863460954626),(10.000000000000002,3.287888782714741),(8.2,3.2),(10,' +
      '3.2021023074774884),(10,3.0036527993967574),(8,3),(8,4),(10,4.004863460954626)]]]',
    ],
  ],
  polygonsSymDifferenceCartesian: [
    [
      'polygonsSymDifferenceCartesian([(0,0),(0,3),(1,2.9),(2,2.6),(2.6,2),(2.9,1),(3,0)]::Ring,[(1,1),(1,4),(4,4),(4,' +
      '1)]::Ring)', 'MultiPolygon',
      '[[[(1,2.9),(1,1),(2.9,1),(3,0),(0,0),(0,3),(1,2.9)]],[[(1,2.9),(1,4),(4,4),(4,1),(2.9,1),(2.6,2),(2,2.6),(1,2.9)]]]',
    ],
    [
      'polygonsSymDifferenceCartesian([(0,0),(0,10),(10,10),(10,0)]::Ring,[]::Ring)', 'MultiPolygon',
      '[[[(0,0),(0,10),(10,10),(10,0),(0,0)]]]',
    ],
    [
      'polygonsSymDifferenceCartesian([]::Ring,[(0,0),(0,10),(10,10),(10,0)]::Ring)', 'MultiPolygon',
      '[[[(0,0),(0,10),(10,10),(10,0),(0,0)]]]',
    ],
    [
      'polygonsSymDifferenceCartesian([[(-5,-5),(-5,15),(15,15),(15,-5)],[(1,1),(9,1),(9,9),(1,9)]]::Polygon,[(0,0),(0,' +
      '10),(10,10),(10,0)]::Ring)', 'MultiPolygon',
      '[[[(-5,-5),(-5,15),(15,15),(15,-5),(-5,-5)],[(0,0),(10,0),(10,10),(0,10),(0,0)]],[[(1,1),(1,9),(9,9),(9,1),(1,1)]]]',
    ],
    [
      'polygonsSymDifferenceCartesian([[[(1,1),(1,2),(2,2),(2,1)]],[[(3,3),(3,4),(4,4),(4,3)],[(3.2,3.2),(3.4,3.2),(3.4,' +
      '3.4)]]]::MultiPolygon,[(0,0),(0,10),(10,10),(10,0)]::Ring)', 'MultiPolygon',
      '[[[(0,0),(0,10),(10,10),(10,0),(0,0)],[(1,1),(2,1),(2,2),(1,2),(1,1)],[(3,3),(4,3),(4,4),(3,4),(3,3)]],[[(3.2,' +
      '3.2),(3.4,3.4),(3.4,3.2),(3.2,3.2)]]]',
    ],
  ],
  polygonsSymDifferenceSpherical: [
    [
      'polygonsSymDifferenceSpherical([(0,0),(0,3),(1,2.9),(2,2.6),(2.6,2),(2.9,1),(3,0)]::Ring,[(1,1),(1,4),(4,4),(4,' +
      '1)]::Ring)', 'MultiPolygon',
      '[[[(1,2.9),(1,1),(2.8999045319934122,1.0003183617852005),(2.9,1),(3,0),(0,0),(0,3),(1,2.9)]],[[(1,2.9),(1,4),(4,' +
      '4),(4,1),(2.8999045319934122,1.0003183617852005),(2.6,2),(2,2.6),(1,2.9)]]]',
    ],
    [
      'polygonsSymDifferenceSpherical([(0,0),(0,10),(10,10),(10,0)]::Ring,[]::Ring)', 'MultiPolygon',
      '[[[(0,0),(0,10),(10,10),(10,0),(0,0)]]]',
    ],
    [
      'polygonsSymDifferenceSpherical([]::Ring,[(0,0),(0,10),(10,10),(10,0)]::Ring)', 'MultiPolygon',
      '[[[(0,0),(0,10),(10,10),(10,0),(0,0)]]]',
    ],
    [
      'polygonsSymDifferenceSpherical([(0,0),(0,10),(10,10),(10,0)]::Ring,[[(-5,-5),(-5,15),(15,15),(15,-5)],[(1,1),(9,' +
      '1),(9,9),(1,9)]]::Polygon)', 'MultiPolygon',
      '[[[(1,1),(1,9),(9,9),(9,1),(1,1)]],[[(-5,-5),(-5,15),(15,15),(15,-5),(-5,-5)],[(0,0),(10,0),(10,10),(0,10),(0,0)]]]',
    ],
    [
      'polygonsSymDifferenceSpherical([(0,0),(0,10),(10,10),(10,0)]::Ring,[[[(1,1),(1,2),(2,2),(2,1)]],[[(3,3),(3,4),(4,' +
      '4),(4,3)],[(3.2,3.2),(3.4,3.2),(3.4,3.4)]]]::MultiPolygon)', 'MultiPolygon',
      '[[[(0,0),(0,10),(10,10),(10,0),(0,0)],[(1,1),(2,1),(2,2),(1,2),(1,1)],[(3,3),(4,3),(4,4),(3,4),(3,3)]],[[(3.2,' +
      '3.2),(3.4,3.4),(3.4,3.2),(3.2,3.2)]]]',
    ],
  ],
  polygonsUnionCartesian: [
    [
      'polygonsUnionCartesian([(0,0),(0,3),(1,2.9),(2,2.6),(2.6,2),(2.9,1),(3,0)]::Ring,[(1,1),(1,4),(4,4),(4,1)]::Ring)',
      'MultiPolygon', '[[[(1,2.9),(1,4),(4,4),(4,1),(2.9,1),(3,0),(0,0),(0,3),(1,2.9)]]]',
    ],
    [
      'polygonsUnionCartesian([(0,0),(0,10),(10,10),(10,0)]::Ring,[]::Ring)', 'MultiPolygon',
      '[[[(0,0),(0,10),(10,10),(10,0),(0,0)]]]',
    ],
    [
      'polygonsUnionCartesian([(10,3),(10,20),(20,20),(20,3)]::Ring,[(0,0),(0,10),(10,10),(10,0)]::Ring)', 'MultiPolygon',
      '[[[(10,10),(10,20),(20,20),(20,3),(10,3),(10,0),(0,0),(0,10),(10,10)]]]',
    ],
    ['polygonsUnionCartesian(NULL::Geometry,[(0,0),(0,10),(10,10),(10,0)]::Ring)', 'MultiPolygon', '[]'],
    ['polygonsUnionCartesian(NULL,[(0,0),(0,10),(10,10),(10,0)]::Ring)', 'Nullable(Nothing)', null],
  ],
  polygonsUnionSpherical: [
    [
      'polygonsUnionSpherical([(0,0),(0,3),(1,2.9),(2,2.6),(2.6,2),(2.9,1),(3,0)]::Ring,[(1,1),(1,4),(4,4),(4,1)]::Ring)',
      'MultiPolygon',
      '[[[(1,2.9),(1,4),(4,4),(4,1),(2.8999045319934122,1.0003183617852005),(2.9,1),(3,0),(0,0),(0,3),(1,2.9)]]]',
    ],
    [
      'polygonsUnionSpherical([(0,0),(0,10),(10,10),(10,0)]::Ring,[]::Ring)', 'MultiPolygon',
      '[[[(0,0),(0,10),(10,10),(10,0),(0,0)]]]',
    ],
    [
      'polygonsUnionSpherical([]::Ring,[(0,0),(0,10),(10,10),(10,0)]::Ring)', 'MultiPolygon',
      '[[[(0,0),(0,10),(10,10),(10,0),(0,0)]]]',
    ],
    [
      'polygonsUnionSpherical([[(-5,-5),(-5,15),(15,15),(15,-5)],[(1,1),(9,1),(9,9),(1,9)]]::Polygon,[(0,0),(0,10),(10,' +
      '10),(10,0)]::Ring)', 'MultiPolygon', '[[[(-5,-5),(-5,15),(15,15),(15,-5),(-5,-5)]]]',
    ],
    [
      'polygonsUnionSpherical([(0,0),(0,10),(10,10),(10,0)]::Ring,[[[(1,1),(1,2),(2,2),(2,1)]],[[(8,3),(8,4),(14,4),(14,' +
      '3)],[(8.2,3.2),(12.4,3.2),(12.4,3.4)]]]::MultiPolygon)', 'MultiPolygon',
      '[[[(10,4.004863460954626),(14,4),(14,3),(10,3.0036527993967574),(10,0),(0,0),(0,10),(10,10),(10,' +
      '4.004863460954626)],[(10,3.2021023074774884),(12.4,3.2),(12.4,3.4),(10.000000000000002,3.287888782714741),(10,' +
      '3.2021023074774884)]]]',
    ],
  ],
  polygonsWithinCartesian: [
    [
      'polygonsWithinCartesian([[[(2., 2.), (2., 3.), (3., 3.), (3., 2.)]]], [[[(1., 1.), (1., 4.), (4., 4.), (4., 1.),' +
      ' (1., 1.)]]])', 'UInt8', '1',
    ],
    ['polygonsWithinCartesian([]::Ring, [(1,1),(1,4),(4,4),(4,1)]::Ring)', 'UInt8', '0'],
    ['polygonsWithinCartesian([(1,1),(1,4),(4,4),(4,1)]::Ring, []::Ring)', 'UInt8', '0'],
    ['polygonsWithinCartesian([(2,2)]::Ring, [(1,1),(1,4),(4,4),(4,1)]::Ring)', 'UInt8', '1'],
    [
      'polygonsWithinCartesian([[(0,0),(0,10),(10,10),(10,0)],[(1,1),(9,1),(9,9),(1,9)]]::Polygon, [(0,0),(0,10),(10,' +
      '10),(10,0)]::Ring)', 'UInt8', '1',
    ],
  ],
  polygonsWithinSpherical: [
    ['polygonsWithinSpherical([(2,2),(2,3),(3,3),(3,2)]::Ring, [(1,1),(1,4),(4,4),(4,1)]::Ring)', 'UInt8', '1'],
    [
      'polygonsWithinSpherical([(175,1),(175,9),(-175,9),(-175,1)]::Ring, [(160,-10),(160,20),(-160,20),(-160,-10)]::Ring)',
      'UInt8', '1',
    ],
    ['polygonsWithinSpherical([(10,10),(20,10),(20,20)]::Ring, [(10,10),(20,10),(20,20)]::Ring)', 'UInt8', '1'],
    ['polygonsWithinSpherical([(10,0),(15,0),(20,20)]::Ring, [(10,0),(20,0),(20,20)]::Ring)', 'UInt8', '1'],
    ['polygonsWithinSpherical([(12,2)]::Ring, [(10,0),(20,0),(20,20)]::Ring)', 'UInt8', '1'],
  ],
});

testFunctionErrors('functions of polygons reject wrong arguments', [
  ['areaCartesian([(0,0),(10,0),(10,10),(0,10)])', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['areaCartesian()', 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH'],
  ['geometryIntersectCartesian(1, (0.,0.)::Point)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['geometryIntersectCartesian((0.,0.)::Point)', 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH'],
  ['polygonAreaCartesian((1.,2.)::Point)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonAreaCartesian([(nan,0.),(1.,1.),(1.,2.),(3.,3.)])', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonConvexHullCartesian((1.,2.)::Point)', 'BAD_ARGUMENTS'],
  ['polygonConvexHullCartesian([(nan,0.),(1.,1.),(1.,2.),(3.,3.)])', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonsDistanceCartesian([(0.,0.),(0.,1.),(1.,1.)], (3.,3.))', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonsDistanceCartesian([(0.,0.)])', 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH'],
  ['polygonsEqualsCartesian((1.,1.), (1.,1.))', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonsEqualsCartesian([(1,1)]::Ring, [])', 'BAD_ARGUMENTS'],
  ['polygonsIntersectCartesian([(3.5,3.5),(6,6)]::LineString, [(3,3),(3,4),(4,4),(4,3)]::Ring)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonsIntersectCartesian([(2,2),(3,3)]::MultiPoint, [(1,1),(1,4),(4,4),(4,1)]::Ring)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonsUnionCartesian([(0,0),(0,10),(10,10),(10,0)]::Ring,[(1,1),(2,2)]::LineString)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonsUnionCartesian([(nan,1)]::Ring,[(0,0),(0,10),(10,10),(10,0)]::Ring)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonsWithinCartesian((2.,2.), [(1,1),(1,4),(4,4),(4,1)]::Ring)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonsWithinCartesian([(nan,2),(3,3)]::Ring, [(1,1),(1,4),(4,4),(4,1)]::Ring)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['polygonsWithinSpherical([[(12,2),(14,2)]]::MultiLineString, [(10,0),(20,0),(20,20)]::Ring)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
]);

testCoordinateDigests('functions of polygons match ClickHouse for many coordinates', [
  ['(areaCartesian([(a, b), (c, d), (a, d)]::Ring), perimeterCartesian([(a, b), (c, d), (a, d)]::Ring))', '12495006019803957977'],
  ['polygonConvexHullCartesian([(a, b), (c, d), (a, d), (b, a / 2), (0., 0.)]::Ring)', '2353405277780343469'],
  ['polygonsDistanceCartesian([(a, b), (c, b), (c, d)]::Ring, [(d, a / 2), (b, c / 2), (0., 0.)]::Ring)', '7127309438796804746'],
  ['polygonsIntersectCartesian([(a, b), (c, b), (c, d)]::Ring, [(d, a / 2), (b, c / 2), (0., 0.)]::Ring)', '1740444778664005634'],
  [
    'polygonsWithinCartesian([(a / 4, b / 4), (c / 4, b / 4), (c / 4, d / 4)]::Ring, [(-60., -60.), (-60., 60.), (60.,' +
    ' 60.), (60., -20.)]::Ring)', '18178552718404372627',
  ],
  [
    'polygonsIntersectSpherical([(a, b), (c, b), (c, d)]::Ring, [(-60., -60.), (-60., 60.), (60., 60.), (60.,' +
    ' -20.)]::Ring)', '7733764405417598315',
  ],
  [
    'polygonsIntersectionCartesian([(a, b), (c, b), (c, d)]::Ring, [(-60., -60.), (-60., 60.), (60., 60.), (60.,' +
    ' -20.)]::Ring)', '12385203478259452013',
  ],
  [
    'polygonsUnionCartesian([(a, b), (c, b), (c, d)]::Ring, [(-60., -60.), (-60., 60.), (60., 60.), (60., -20.)]::Ring)',
    '6192450579634182351',
  ],
]);
