import type { AggregateCall, AggregateDefinition, AggregateImplementation } from './registry.js';
import {
  defaultValueOf, illegalArgument, integerLayout, isFloatType, isNativeNumberType, plainType, requireArguments, requireNoParameters,
  wrongArgumentCount,
} from './support.js';
import type { DataType } from '../types.js';

type Point = number | bigint;

const order = (left: Point, right: Point): number => left < right ? -1 : left > right ? 1 : 0;

/** Intervals as a flat list of begins and ends. */
interface Intervals {
  sorted: boolean;
  bounds: Point[];
}

function sortIntervals(state: Intervals): void {
  if (state.sorted) return;
  state.sorted = true;
  const { bounds } = state;
  const indexes = Array.from({ length: bounds.length / 2 }, (_, index) => index * 2)
    .sort((a, b) => order(bounds[a]!, bounds[b]!) || order(bounds[a + 1]!, bounds[b + 1]!));
  state.bounds = indexes.flatMap((index) => [bounds[index]!, bounds[index + 1]!]);
}

const intervalLengthSum: AggregateDefinition = {
  name: 'intervalLengthSum',
  resolve: (call): AggregateImplementation<Intervals> => {
    if (call.types.length !== 2) throw wrongArgumentCount(`Aggregate function ${call.name} requires two timestamps argument`);
    const [first, second] = call.types as [DataType, DataType];
    if (first !== second) {
      throw illegalArgument(`Illegal types ${first} and ${second} of arguments of aggregate function ${call.name}, ` +
        'both arguments should have same data type');
    }
    const type = plainType(first);
    if (!isNativeNumberType(type) && !/^Date(?:Time(?:\(.*\))?)?$/.test(type)) {
      throw illegalArgument(`Illegal type ${first} of argument of aggregate function ${call.name}, ` +
        'must be native integral type, Date/DateTime or Float');
    }
    const float = isFloatType(type);
    const plain = type === 'Bool' ? 'UInt8' : type;
    return {
      resultType: float ? 'Float64' : 'UInt64',
      create: () => ({ sorted: false, bounds: [] }),
      add: ({ bounds }, values) => {
        const begin = values[0] as Point;
        const end = values[1] as Point;
        if (begin === end) return;
        if (begin > end) bounds.push(end, begin);
        else bounds.push(begin, end);
      },
      merge: (state, other) => {
        if (other.bounds.length === 0) return;
        for (const bound of other.bounds) state.bounds.push(bound);
        state.sorted = false;
        sortIntervals(state);
      },
      write: ({ sorted, bounds }, out) => {
        out.bool(sorted);
        out.u64(bounds.length / 2);
        for (const bound of bounds) out.value(plain, bound);
      },
      read: (input) => {
        const sorted = input.bool();
        const size = input.size64();
        return { sorted, bounds: Array.from({ length: size * 2 }, () => input.value(plain) as Point) };
      },
      finalize: (state) => {
        sortIntervals(state);
        const { bounds } = state;
        if (bounds.length === 0) return float ? 0 : 0n;
        let total = 0;
        let exact = 0n;
        const close = (begin: Point, end: Point): void => {
          if (float) total += (end as number) - (begin as number);
          else exact += BigInt(end) - BigInt(begin);
        };
        let begin = bounds[0]!;
        let end = bounds[1]!;
        for (let index = 2; index < bounds.length; index += 2) {
          if (end < bounds[index]!) {
            close(begin, end);
            begin = bounds[index]!;
            end = bounds[index + 1]!;
          } else if (bounds[index + 1]! > end) end = bounds[index + 1]!;
        }
        close(begin, end);
        return float ? total : BigInt.asUintN(64, exact);
      },
    };
  },
};

/** The points where intervals begin and end, with their weights. */
interface Boundaries {
  points: Point[];
  weights: number[];
}

function checkIntersections(call: AggregateCall): DataType {
  requireNoParameters(call);
  requireArguments(call, 2);
  const [first, second] = call.types.map(plainType) as [DataType, DataType];
  const representable = (type: DataType): boolean => integerLayout(type) !== undefined || isFloatType(type);
  if (!representable(first)) {
    throw illegalArgument(`Illegal types ${call.types.join(' and ')} of argument for aggregate function ${call.name}`);
  }
  if (!isNativeNumberType(first)) throw illegalArgument(`${call.name}: first argument must be represented by integer`);
  if (!isNativeNumberType(second)) throw illegalArgument(`${call.name}: second argument must be represented by integer`);
  if (first !== second) throw illegalArgument(`${call.name}: arguments must have the same type`);
  return first === 'Bool' ? 'UInt8' : first;
}

function intersections(name: string, position: boolean): AggregateDefinition {
  return {
    name,
    resolve: (call): AggregateImplementation<Boundaries> => {
      const type = checkIntersections(call);
      const zero = defaultValueOf(type) as Point;
      const float = isFloatType(type);
      const padding = Buffer.alloc(8 - (type === 'BFloat16' ? 2 : Number(/\d+$/.exec(type)![0]) / 8));
      const isPoint = (value: Point): boolean => !float || !Number.isNaN(value as number);
      return {
        resultType: position ? type : 'UInt64',
        create: () => ({ points: [], weights: [] }),
        add: ({ points, weights }, values) => {
          const begin = values[0] as Point;
          const end = values[1] as Point;
          if (isPoint(begin)) {
            points.push(begin);
            weights.push(1);
          }
          if (isPoint(end)) {
            points.push(end);
            weights.push(-1);
          }
        },
        merge: (state, other) => {
          for (const point of other.points) state.points.push(point);
          for (const weight of other.weights) state.weights.push(weight);
        },
        write: ({ points, weights }, out) => {
          out.varuint(points.length);
          points.forEach((point, index) => {
            // ClickHouse writes pairs with the padding between both parts.
            out.value(type, point);
            out.raw(padding);
            out.u64(BigInt.asUintN(64, BigInt(weights[index]!)));
          });
        },
        read: (input) => {
          const state: Boundaries = { points: [], weights: [] };
          for (let left = input.size(); left > 0; left -= 1) {
            state.points.push(input.value(type) as Point);
            input.raw(padding.length);
            state.weights.push(Number(input.i64()));
          }
          return state;
        },
        finalize: ({ points, weights }) => {
          const indexes = points.map((_, index) => index)
            .sort((a, b) => order(points[a]!, points[b]!) || weights[a]! - weights[b]!);
          let current = 0;
          let most = 0;
          let where: Point = zero;
          for (const index of indexes) {
            current += weights[index]!;
            if (current > most) {
              most = current;
              where = points[index]!;
            }
          }
          return position ? where : BigInt(most);
        },
      };
    },
  };
}

export const intervalAggregates: readonly AggregateDefinition[] = [
  intervalLengthSum, intersections('maxIntersections', false), intersections('maxIntersectionsPosition', true),
];
