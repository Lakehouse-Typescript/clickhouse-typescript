import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import {
  capContains, capRadius, capUnion, cellOfPoint, cellsIntersect, centerOfCell, createCap, createRect, edgeNeighbors, highCorner,
  isValidRect, isValidS2Cell, latLngOf, latLngOfCell, lowCorner, pointAt, rectContains, rectIntersection, rectUnion, rectWithPoint,
  type LatLng, type Rect,
} from './geo-s2-cells.js';
import { checkArguments, expectType } from './geo-support.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';

const RADIANS = Math.PI / 180, DEGREES = 180 / Math.PI;

/** Most of these functions count the arguments from 0 in this message. */
function checkTypes(args: readonly FunctionArgument[], context: FunctionContext, types: readonly DataType[], firstNumber = 0): void {
  types.forEach((type, index) => {
    if (args[index]!.type === type) return;
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${args[index]!.declaredType} of argument ` +
      `${index + firstNumber} of function ${context.name}. Must be ${type}`);
  });
}

function s2Function(
  name: string, types: readonly DataType[], result: DataType, evaluate: (values: readonly never[], context: FunctionContext) => unknown,
  firstNumber = 0,
): ScalarFunction {
  return {
    name,
    arguments: types.length,
    result: (args, context) => {
      checkTypes(args, context, types, firstNumber);
      return result;
    },
    prepare: (_args, context) => (values) => evaluate(values as readonly never[], context),
  };
}

const badArguments = (message: string): ClickHouseError => new ClickHouseError('BAD_ARGUMENTS', message);
const COORDINATE_RANGE = 'For valid point the latitude is between -90 and 90 degrees inclusive and the longitude is between ' +
  '-180 and 180 degrees inclusive';

function requireCell(cell: bigint, role: string, name: string): bigint {
  if (isValidS2Cell(cell)) return cell;
  throw badArguments(`${role} (id ${cell}) is not valid in function ${name}`);
}

function requireRect(rect: Rect, end = ' '): Rect {
  if (isValidRect(rect)) return rect;
  throw badArguments('Rectangle is invalid. For valid rectangles the latitude bounds do not exceed Pi/2 in absolute value and ' +
    'the longitude bounds do not exceed Pi in absolute value. Also, if either the latitude or longitude bound is empty then both must be.' + end);
}

/** Reads a rectangle and a point. ClickHouse checks the point first. */
function rectAndPoint([low, high, point]: readonly bigint[]): readonly [Rect, LatLng] {
  const place = latLngOfCell(requirePoint(point!));
  return [rectBetween(low!, high!), place];
}

const rectBetween = (low: bigint, high: bigint, messageEnd?: string): Rect =>
  requireRect(createRect(latLngOfCell(low), latLngOfCell(high)), messageEnd);
const cornerCells = (rect: Rect): readonly [bigint, bigint] =>
  [cellOfPoint(pointAt(lowCorner(rect))), cellOfPoint(pointAt(highCorner(rect)))];

function requirePoint(cell: bigint): bigint {
  if (isValidS2Cell(cell)) return cell;
  throw badArguments(`Point is invalid. ${COORDINATE_RANGE}`);
}

const geoToS2 = s2Function('geoToS2', ['Float64', 'Float64'], 'UInt64', ([lon, lat]: readonly number[], { name, text }) => {
  for (const [value, part] of [[lon!, 'longitude'], [lat!, 'latitude']] as const) {
    if (Number.isFinite(value)) continue;
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `Illegal argument for ${part} in function ${name}. It must not be ${Number.isNaN(value) ? 'NaN' : 'infinite'}`);
  }
  if (Math.abs(RADIANS * lat!) > Math.PI / 2 || Math.abs(RADIANS * lon!) > Math.PI) {
    const [shownLon, shownLat] = [lon!, lat!].map((value) => String(text(value, 'Float64')).replace(/e(?=\d)/, 'e+'));
    throw badArguments(`Point (${shownLon!}, ${shownLat!}) is invalid in function ${name}. ${COORDINATE_RANGE}`);
  }
  return cellOfPoint(pointAt({ lat: RADIANS * lat!, lng: RADIANS * lon! }));
});

const s2ToGeo = s2Function('s2ToGeo', ['UInt64'], 'Tuple(Float64, Float64)', ([cell]: readonly bigint[]) => {
  if (!isValidS2Cell(cell!)) throw badArguments('CellId is invalid');
  const { lat, lng } = latLngOf(centerOfCell(cell!));
  return [DEGREES * lng, DEGREES * lat];
}, 1);

const s2GetNeighbors = s2Function('s2GetNeighbors', ['UInt64'], 'Array(UInt64)',
  ([cell]: readonly bigint[], { name }) => edgeNeighbors(requireCell(cell!, 'Cell', name)), 1);

const s2CellsIntersect = s2Function('s2CellsIntersect', ['UInt64', 'UInt64'], 'UInt8', ([first, second]: readonly bigint[], { name }) =>
  Number(cellsIntersect(requireCell(first!, 'First cell', name), requireCell(second!, 'Second cell', name))));

function requireRadius(degrees: number, place: string): number {
  if (Number.isFinite(degrees)) return RADIANS * degrees;
  throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Radius of the cap must not be ${Number.isNaN(degrees) ? 'nan' : 'infinite'}${place}`);
}

const s2CapContains: ScalarFunction = {
  ...s2Function('s2CapContains', ['UInt64', 'Float64', 'UInt64'], 'UInt8', (values, { name }) => {
    const [center, degrees, point] = values as readonly unknown[] as readonly [bigint, number, bigint];
    const radius = requireRadius(degrees, ` in function ${name}`);
    const cap = createCap(centerOfCell(requireCell(center, 'Center', name)), radius);
    return Number(capContains(cap, centerOfCell(requireCell(point, 'Point', name))));
  }),
  result: (args, context) => {
    args.forEach(({ type, declaredType }, index) => {
      const expected = index === 1 ? 'Float64' : 'UInt64';
      if (type === expected) return;
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${declaredType} of argument ${index + 1} of function ${context.name}. Must be ${expected}`);
    });
    return 'UInt8';
  },
};

const s2CapUnion: ScalarFunction = {
  name: 's2CapUnion',
  arguments: 4,
  result: (args, context) => {
    checkArguments(args, context, [
      expectType('center1', 'UInt64'), expectType('radius1', 'Float64'), expectType('center2', 'UInt64'), expectType('radius2', 'Float64'),
    ]);
    return 'Tuple(UInt64, Float64)';
  },
  prepare: () => (values) => {
    const [center1, degrees1, center2, degrees2] = values as readonly [bigint, number, bigint, number];
    const radius1 = requireRadius(degrees1, ''), radius2 = requireRadius(degrees2, '');
    if (!isValidS2Cell(center1) || !isValidS2Cell(center2)) throw badArguments('Center of the cap is not valid');
    const cap = capUnion(createCap(centerOfCell(center1), radius1), createCap(centerOfCell(center2), radius2));
    return [cellOfPoint(cap.center), DEGREES * capRadius(cap)];
  },
};

const RECT_AND_POINT: readonly DataType[] = ['UInt64', 'UInt64', 'UInt64'];
const TWO_RECTS: readonly DataType[] = ['UInt64', 'UInt64', 'UInt64', 'UInt64'];

export const GEO_S2_FUNCTIONS: readonly ScalarFunction[] = [
  geoToS2,
  s2ToGeo,
  s2GetNeighbors,
  s2CellsIntersect,
  s2CapContains,
  s2CapUnion,
  s2Function('s2RectAdd', RECT_AND_POINT, 'Tuple(UInt64, UInt64)', (values: readonly bigint[]) =>
    cornerCells(requireRect(rectWithPoint(...rectAndPoint(values))))),
  s2Function('s2RectContains', RECT_AND_POINT, 'UInt8', (values: readonly bigint[]) => Number(rectContains(...rectAndPoint(values)))),
  s2Function('s2RectUnion', TWO_RECTS, 'Tuple(UInt64, UInt64)', ([low1, high1, low2, high2]: readonly bigint[]) =>
    cornerCells(rectUnion(rectBetween(low1!, high1!), rectBetween(low2!, high2!)))),
  s2Function('s2RectIntersection', TWO_RECTS, 'Tuple(UInt64, UInt64)', ([low1, high1, low2, high2]: readonly bigint[]) =>
    cornerCells(rectIntersection(rectBetween(low1!, high1!, ''), rectBetween(low2!, high2!, '')))),
];
