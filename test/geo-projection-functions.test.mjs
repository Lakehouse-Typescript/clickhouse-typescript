import { testFunctionCases, testFunctionErrors } from './helpers/function-cases.mjs';
import { testCoordinateDigests } from './helpers/geo-cases.mjs';

testFunctionCases({
  MGRSToGeo: [
    [
      "MGRSToGeo('31UDQ4825111935')", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(2.294495618908297,48.85822536113692)',
    ],
    [
      "MGRSToGeo('4QFJ12345678')", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(-157.91681890577445,21.309478091234947)',
    ],
    ["MGRSToGeo('31XGF')", 'Tuple(\n    longitude Float64,\n    latitude Float64)', '(12.880907472414167,76.84029779889677)'],
    ['MGRSToGeo(NULL)', 'Nullable(Nothing)', null],
    [
      "MGRSToGeo(toLowCardinality('31UDQ4825111935'))", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(2.294495618908297,48.85822536113692)',
    ],
    [
      "MGRSToGeo(toFixedString('31UDQ4825111935',15))", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(2.294495618908297,48.85822536113692)',
    ],
    [
      "MGRSToGeo(toFixedString('31UDQ4825111935',20))", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(2.294495618908297,48.85822536113692)',
    ],
    [
      "MGRSToGeo('31UAQ4825111935')", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(-1.7869413321476353,48.76087642731197)',
    ],
  ],
  UTMToGeo: [
    [
      'UTMToGeo(448251.6, 5411935.13, 31, 1)', 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(2.2944970289079203,48.85822204127082)',
    ],
    [
      "UTMToGeo(448251.6, 5411935.13, 31, 'C')", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(2.3805314681147784,-41.44249152074611)',
    ],
    [
      "UTMToGeo(448251.6, 5411935.13, 31, toFixedString('U',1))", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(2.2944970289079203,48.85822204127082)',
    ],
    [
      'UTMToGeo(448251.6, 1e9, 31, 1)', 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(2.534716739785817,9001.84111225429)',
    ],
    ['UTMToGeo(100000., 0., 1, 1)', 'Tuple(\n    longitude Float64,\n    latitude Float64)', '(-180.59232720524878,0)'],
    ['UTMToGeo(448251.6, 5411935.13, 31, NULL)', 'Nullable(Nothing)', null],
    [
      'UTMToGeo(448251.6, 5411935.13, 31, toNullable(1))', 'Nullable(Tuple(longitude Float64, latitude Float64))',
      '(2.2944970289079203,48.85822204127082)',
    ],
    [
      "UTMToGeo(448251.6, 5411935.13, 31, toLowCardinality('U'))", 'Tuple(\n    longitude Float64,\n    latitude Float64)',
      '(2.2944970289079203,48.85822204127082)',
    ],
  ],
  geoToMGRS: [
    ['geoToMGRS(2.294497, 48.858222)', 'String', '31UDQ4825111935'],
    ['geoToMGRS(2.294497, 48.858222, 5)', 'String', '31UDQ4825111935'],
    ['geoToMGRS(2.294497, 48.858222, NULL)', 'Nullable(Nothing)', null],
    ['geoToMGRS(0., 0.)', 'String', '31NAA6602100000'],
    ['geoToMGRS(0., 84.)', 'String', '31XDP6500529005'],
    ['geoToMGRS(-0.00001, -0.00001)', 'String', '30MZE3397799998'],
    ['geoToMGRS(toNullable(2.5), 48.5)', 'Nullable(String)', '31UDP6306471996'],
    ['geoToMGRS(toLowCardinality(2.5), 48.5)', 'LowCardinality(String)', '31UDP6306471996'],
  ],
  geoToUTM: [
    [
      'geoToUTM(2.294497, 48.858222)',
      'Tuple(\n    easting Float64,\n    northing Float64,\n    zone UInt8,\n    band FixedString(1))',
      "(448251.5978370684,5411935.125629659,31,'U')",
    ],
    ['geoToUTM(2.294497, 48.858222, NULL)', 'Nullable(Nothing)', null],
    [
      'geoToUTM(180., 0.)', 'Tuple(\n    easting Float64,\n    northing Float64,\n    zone UInt8,\n    band FixedString(1))',
      "(833978.5568206672,0,60,'N')",
    ],
    [
      'geoToUTM(5., 64.)', 'Tuple(\n    easting Float64,\n    northing Float64,\n    zone UInt8,\n    band FixedString(1))',
      "(597812.1100832178,7098548.749731926,31,'W')",
    ],
    [
      'geoToUTM(42., 78.)', 'Tuple(\n    easting Float64,\n    northing Float64,\n    zone UInt8,\n    band FixedString(1))',
      "(430399.6201168815,8660152.344898688,38,'X')",
    ],
    [
      'geoToUTM(toNullable(2.), 48.5)', 'Nullable(Tuple(easting Float64, northing Float64, zone UInt8, band FixedString(1)))',
      "(426128.6021191404,5372358.414271916,31,'U')",
    ],
    ['geoToUTM(NULL, 48.5)', 'Nullable(Nothing)', null],
    [
      'geoToUTM(toLowCardinality(2.), 48.5)',
      'Tuple(\n    easting Float64,\n    northing Float64,\n    zone UInt8,\n    band FixedString(1))',
      "(426128.6021191404,5372358.414271916,31,'U')",
    ],
  ],
});

testFunctionErrors('UTM and MGRS functions reject wrong arguments', [
  ["MGRSToGeo('31UDQ411')", 'BAD_ARGUMENTS'],
  ["MGRSToGeo('4QFI12345678')", 'BAD_ARGUMENTS'],
  ["MGRSToGeo('BAN0000000000')", 'BAD_ARGUMENTS'],
  ["MGRSToGeo('123')", 'BAD_ARGUMENTS'],
  ["MGRSToGeo('31.UDQ')", 'BAD_ARGUMENTS'],
  ["UTMToGeo(448251.6, 5411935.13, 31, 'I')", 'BAD_ARGUMENTS'],
  ['UTMToGeo(448251.6, 5411935.13, 31, 2)', 'BAD_ARGUMENTS'],
  ['UTMToGeo(448251.6, 5411935.13, 61, 1)', 'BAD_ARGUMENTS'],
  ['UTMToGeo(nan, 5411935., 31, 1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['UTMToGeo(448251.6, inf, 31, 1)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['geoToMGRS(2.294497, 48.858222, 6)', 'ARGUMENT_OUT_OF_BOUND'],
  ['geoToMGRS(2.294497, 85.)', 'ARGUMENT_OUT_OF_BOUND'],
  ['geoToMGRS(190., 0.)', 'ARGUMENT_OUT_OF_BOUND'],
  ['geoToMGRS(nan, 0.)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ["geoToMGRS('a', 5.)", 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['geoToUTM(2.294497, 48.858222, 0)', 'BAD_ARGUMENTS'],
  ['geoToUTM(0., 84.1)', 'ARGUMENT_OUT_OF_BOUND'],
  ['geoToUTM(nan, 1.)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['geoToUTM(inf, 1.)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
  ['geoToUTM(1., inf)', 'ILLEGAL_TYPE_OF_ARGUMENT'],
]);

testCoordinateDigests('UTM and MGRS functions match ClickHouse for many coordinates', [
  ['geoToUTM(a, b * 0.9)', '4793998086525510314'],
  ['geoToMGRS(a, b * 0.9, (n % 6)::UInt8)', '1880233902291621834'],
  ['MGRSToGeo(geoToMGRS(a, b * 0.9, (n % 6)::UInt8))', '3361385455952793224'],
]);
