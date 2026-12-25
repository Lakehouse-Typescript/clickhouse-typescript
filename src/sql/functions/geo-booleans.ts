import type { DataType } from '../../storage/types.js';
import { overlay, type OverlayOperation } from './geo-overlay.js';
import { requirePolygons } from './geo-shapes.js';
import { withVariants } from './geo-support.js';
import { PLANE, SPHERE, type Surface } from './geo-surfaces.js';
import { geometryKind, geometryReader, type GeometryKind, type GeometryValue, type GeoMultiPolygon } from './geo-values.js';
import type { ScalarFunction } from './registry.js';

type Combine = (first: GeoMultiPolygon, second: GeoMultiPolygon) => GeoMultiPolygon;

function polygonsOf({ kind, value }: GeometryValue): GeoMultiPolygon {
  switch (kind) {
    case 'Ring': return [[value]];
    case 'Polygon': return [value];
    case 'MultiPolygon': return value;
    default: return [];
  }
}

/** Boost swaps the arguments when their kinds are in another order. */
const ORDER_OF_KINDS: readonly GeometryKind[] = ['Polygon', 'MultiPolygon', 'Ring'];

function booleanOperation(name: string, combine: Combine, canSwap = true): ScalarFunction {
  return withVariants({
    name,
    arguments: 2,
    result: (args, context) => {
      requirePolygons(args, context, ['Point', 'MultiPoint', 'LineString', 'MultiLineString']);
      return 'MultiPolygon' as DataType;
    },
    prepare: (args) => {
      const [readFirst, readSecond] = [geometryReader(args[0]!.type), geometryReader(args[1]!.type)];
      const [firstRank, secondRank] = args.map(({ type }) => ORDER_OF_KINDS.indexOf(geometryKind(type)!)) as [number, number];
      const isSwapped = canSwap && firstRank > secondRank;
      return ([first, second]) => {
        const left = polygonsOf(readFirst(first)), right = polygonsOf(readSecond(second));
        return isSwapped ? combine(right, left) : combine(left, right);
      };
    },
  });
}

const operationOn = <V>(surface: Surface<V>, operation: OverlayOperation): Combine =>
  (first, second) => overlay(surface, first, second, operation);

const symmetricDifferenceOn = <V>(surface: Surface<V>): Combine => (first, second) =>
  overlay(surface, overlay(surface, first, second, 'difference'), overlay(surface, second, first, 'difference'), 'union');

export const GEO_BOOLEAN_FUNCTIONS: readonly ScalarFunction[] = [
  booleanOperation('polygonsIntersectionCartesian', operationOn(PLANE, 'intersection')),
  booleanOperation('polygonsIntersectionSpherical', operationOn(SPHERE, 'intersection')),
  booleanOperation('polygonsUnionCartesian', operationOn(PLANE, 'union')),
  booleanOperation('polygonsUnionSpherical', operationOn(SPHERE, 'union')),
  booleanOperation('polygonsSymDifferenceCartesian', symmetricDifferenceOn(PLANE), false),
  booleanOperation('polygonsSymDifferenceSpherical', symmetricDifferenceOn(SPHERE), false),
];
