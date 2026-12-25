import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../decimal.js';
import { add as addWide, divide, multiply, WIDE_ZERO, wideSum, type Wide } from '../double-double.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import {
  floatReader, illegalArgument, integerLayout, isFloatType, isNumberType, plainType, requireArguments, requireNoParameters, requirePlainCall,
  toNumber, wrongArgumentCount,
} from './support.js';
import { tupleDataType, type DataType } from '../types.js';

interface Extremes {
  empty: boolean;
  leftX: number;
  leftY: number;
  rightX: number;
  rightY: number;
}

const boundingRatio: AggregateDefinition = {
  name: 'boundingRatio',
  resolve: (call): AggregateImplementation<Extremes> => {
    requirePlainCall(call, 2);
    const readers = call.types.map((type) => {
      const plain = plainType(type);
      if (/^IPv4$/.test(plain)) {
        return (): number => { throw new ClickHouseError('NOT_IMPLEMENTED', 'Cannot get the value of IPv4 as Float64'); };
      }
      if (!isNumberType(plain) && !/^(?:Date|Time|Enum|Interval)/.test(plain)) {
        throw new ClickHouseError('BAD_ARGUMENTS',
          `Illegal types of arguments of aggregate function ${call.name}, must have number representation`);
      }
      return timeReader(plain);
    });
    const [readX, readY] = readers as [(value: unknown) => number, (value: unknown) => number];
    return {
      resultType: 'Float64',
      create: () => ({ empty: true, leftX: 0, leftY: 0, rightX: 0, rightY: 0 }),
      add: (state, values) => {
        const x = readX(values[0]);
        const y = readY(values[1]);
        if (state.empty || x < state.leftX) {
          state.leftX = x;
          state.leftY = y;
          if (!state.empty) return;
          state.empty = false;
        } else if (!(x > state.rightX)) return;
        state.rightX = x;
        state.rightY = y;
      },
      merge: (state, other) => {
        if (other.empty) return;
        if (state.empty || other.leftX < state.leftX) {
          state.leftX = other.leftX;
          state.leftY = other.leftY;
        }
        if (state.empty || other.rightX > state.rightX) {
          state.rightX = other.rightX;
          state.rightY = other.rightY;
        }
        state.empty = false;
      },
      write: ({ empty, leftX, leftY, rightX, rightY }, out) => {
        out.bool(empty);
        if (!empty) for (const value of [leftX, leftY, rightX, rightY]) out.f64(value);
      },
      read: (input) => {
        if (input.bool()) return { empty: true, leftX: 0, leftY: 0, rightX: 0, rightY: 0 };
        return { empty: false, leftX: input.f64(), leftY: input.f64(), rightX: input.f64(), rightY: input.f64() };
      },
      finalize: ({ empty, leftX, leftY, rightX, rightY }) => empty ? NaN : (rightY - leftY) / (rightX - leftX),
    };
  },
};

/** Reads numbers and dates; DateTime64 values become seconds. */
export function timeReader(type: DataType): (value: unknown) => number {
  const scale = /^(?:DateTime64|Time64)\((\d+)/.exec(type);
  if (scale === null) return floatReader(type);
  const divisor = 10 ** Number(scale[1]);
  return (value) => Number(value as bigint) / divisor;
}

const gini: AggregateDefinition = {
  name: 'gini',
  resolve: (call): AggregateImplementation<unknown[]> => {
    requirePlainCall(call, 1);
    const type = plainType(call.types[0]!);
    if (!isNumberType(type)) {
      throw illegalArgument(`Illegal type ${call.types[0]!} of argument of aggregate function ${call.name}, must be a number`);
    }
    const stored = type === 'Bool' ? 'UInt8' : type;
    const float = isFloatType(type);
    const signed = !float && (decimalTypeInfo(type) !== undefined || integerLayout(type)!.signed);
    const fail = (what: string): never => {
      throw new ClickHouseError('BAD_ARGUMENTS', `Aggregate function \`${call.name}\` does not support ${what} values`);
    };
    return {
      resultType: 'Float64',
      create: () => [],
      add: (state, values) => {
        const value = values[0] as number;
        if (float) {
          if (Number.isNaN(value)) return;
          if (value === Infinity || value === -Infinity) fail('infinite');
        }
        if ((float || signed) && value < 0) fail('negative');
        state.push(value);
      },
      merge: (state, other) => { for (const value of other) state.push(value); },
      write: (state, out) => {
        out.varuint(state.length);
        for (const value of state) out.value(stored, value);
      },
      read: (input) => Array.from({ length: input.size() }, () => input.value(stored)),
      finalize: (state) => giniCoefficient(state),
    };
  },
};

function wideValue(value: unknown): Wide {
  if (typeof value !== 'bigint') return [toNumber(value), 0];
  const high = Number(value);
  return [high, Number(value - BigInt(high))];
}

/** Σ i·(n − i)·(x[i+1] − x[i]) / (n · Σ x) over the sorted values, with enough precision for a correct last digit. */
function giniCoefficient(values: readonly unknown[]): number {
  const count = values.length;
  if (count < 2) return NaN;
  const sorted = values.map(wideValue).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let sum: Wide = WIDE_ZERO;
  let differences: Wide = WIDE_ZERO;
  for (let index = 0; index < count; index += 1) {
    const value = sorted[index]!;
    sum = addWide(sum, value);
    if (index === 0) continue;
    const previous = sorted[index - 1]!;
    const gap = addWide(value, [-previous[0], -previous[1]]);
    differences = addWide(differences, multiply(gap, wideSum(index * (count - index), 0)));
  }
  return sum[0] === 0 ? NaN : divide(differences, multiply(sum, [count, 0]))[0];
}

interface Points {
  x: number[];
  y: number[];
}

function pointType(type: DataType): DataType | undefined {
  const plain = plainType(type);
  if (isNumberType(plain)) return 'Float64';
  const time = /^(Date32|DateTime64\(\d+|DateTime|Date)/.exec(plain);
  return time === null ? undefined : (time[1]!.includes('(') ? `${time[1]!})` : time[1]!) as DataType;
}

/** Turns a stored coordinate back into a value of the result type. */
function pointValue(type: DataType): (value: number) => unknown {
  const scale = /^DateTime64\((\d+)/.exec(type);
  if (scale === null) return (value) => value;
  const factor = 10 ** Number(scale[1]);
  return (value) => BigInt(Math.trunc(value * factor));
}

const largestTriangleThreeBuckets: AggregateDefinition = {
  name: 'largestTriangleThreeBuckets',
  resolve: (call): AggregateImplementation<Points> => {
    requireArguments(call, 2);
    const [typeX, typeY] = call.types.map(pointType);
    if (typeX === undefined || typeY === undefined) {
      throw new ClickHouseError('NOT_IMPLEMENTED', `Aggregate function ${call.name} only supports Date, Date32, DateTime, DateTime64 ` +
        `and Number as the ${typeX === undefined ? 'first' : 'second'} argument`);
    }
    if (call.parameters.length !== 1) throw wrongArgumentCount(`Aggregate function ${call.name} require one parameter`);
    const parameter = call.parameters[0];
    if (typeof parameter !== 'boolean' && !(typeof parameter === 'bigint' && parameter >= 0n)) {
      throw illegalArgument(`Aggregate function ${call.name} require first parameter to be a UInt64`);
    }
    const buckets = Number(parameter);
    const readX = timeReader(plainType(call.types[0]!));
    const readY = timeReader(plainType(call.types[1]!));
    const outputX = pointValue(typeX);
    const outputY = pointValue(typeY);
    return {
      resultType: `Array(${tupleDataType([{ type: typeX }, { type: typeY }])})` as DataType,
      create: () => ({ x: [], y: [] }),
      add: (state, values) => {
        const x = readX(values[0]);
        const y = readY(values[1]);
        if (Number.isNaN(x) || Number.isNaN(y)) return;
        state.x.push(x);
        state.y.push(y);
      },
      merge: (state, other) => {
        for (const value of other.x) state.x.push(value);
        for (const value of other.y) state.y.push(value);
      },
      write: ({ x, y }, out) => {
        out.varuint(x.length);
        out.varuint(y.length);
        for (const value of x) out.f64(value);
        for (const value of y) out.f64(value);
      },
      read: (input) => {
        const sizeX = input.size();
        const sizeY = input.size();
        input.expect((sizeX + sizeY) * 8);
        return { x: Array.from({ length: sizeX }, () => input.f64()), y: Array.from({ length: sizeY }, () => input.f64()) };
      },
      finalize: ({ x, y }) => {
        const indexes = x.map((_, index) => index).sort((a, b) => x[a]! - x[b]!);
        return selectPoints(indexes.map((index) => x[index]!), indexes.map((index) => y[index]!), buckets)
          .map(([pointX, pointY]) => [outputX(pointX), outputY(pointY)]);
      },
    };
  },
};

/** Sveinn Steinarsson, "Downsampling Time Series for Visual Representation". */
function selectPoints(x: readonly number[], y: readonly number[], buckets: number): [number, number][] {
  const size = x.length;
  if (size <= buckets) return x.map((value, index) => [value, y[index]!]);
  if (buckets === 0) return [];
  const result: [number, number][] = [[x[0]!, y[0]!]];
  if (buckets === 1) return result;
  const width = (size - 2) / (buckets - 2);
  const edge = (bucket: number): number => Math.floor(bucket * width) + 1;
  for (let bucket = 0; bucket < buckets - 2; bucket += 1) {
    const start = edge(bucket);
    const end = edge(bucket + 1);
    let meanX = 0;
    let meanY = 0;
    const nextEnd = Math.min(edge(bucket + 2), size);
    for (let index = end; index < nextEnd; index += 1) {
      meanX += x[index]!;
      meanY += y[index]!;
    }
    meanX /= nextEnd - end;
    meanY /= nextEnd - end;
    const [lastX, lastY] = result.at(-1)!;
    let chosen = start;
    let largest = 0;
    for (let index = start; index < end; index += 1) {
      const area = Math.abs(0.5 * (lastX * (y[index]! - meanY) + x[index]! * (meanY - lastY) + meanX * (lastY - y[index]!)));
      if (area > largest) {
        largest = area;
        chosen = index;
      }
    }
    result.push([x[chosen]!, y[chosen]!]);
  }
  result.push([x[size - 1]!, y[size - 1]!]);
  return result;
}

interface PairSums {
  readonly sums: Float64Array;
  readonly row: Float64Array;
}

function matrix(name: string, width: 4 | 6, compute: (sums: Float64Array, offset: number) => number): AggregateDefinition {
  return {
    name,
    resolve: (call): AggregateImplementation<PairSums> => {
      requireNoParameters(call);
      const size = call.types.length;
      if (size === 0) throw wrongArgumentCount(`Aggregate function ${call.name} requires at least one argument`);
      if (!call.types.every((type) => isFloatType(type) || (integerLayout(type)?.bits ?? 128) <= 64)) {
        throw illegalArgument(`Aggregate function ${call.name} only supports numerical types`);
      }
      const length = width * size * (size + 1) / 2;
      return {
        resultType: 'Array(Array(Float64))',
        create: () => ({ sums: new Float64Array(length), row: new Float64Array(size) }),
        add: ({ sums, row }, values) => {
          for (let index = 0; index < size; index += 1) row[index] = toNumber(values[index]);
          let offset = 0;
          for (let i = 0; i < size; i += 1) {
            const x = row[i]!;
            for (let j = 0; j <= i; j += 1) {
              const y = row[j]!;
              sums[offset]! += 1;
              sums[offset + 1]! += x;
              sums[offset + 2]! += y;
              sums[offset + 3]! += x * y;
              if (width === 6) {
                sums[offset + 4]! += x * x;
                sums[offset + 5]! += y * y;
              }
              offset += width;
            }
          }
        },
        merge: ({ sums }, other) => { for (let index = 0; index < length; index += 1) sums[index]! += other.sums[index]!; },
        write: ({ sums }, out) => { for (const sum of sums) out.f64(sum); },
        read: (input) => {
          input.expect(length * 8);
          return { sums: Float64Array.from({ length }, () => input.f64()), row: new Float64Array(size) };
        },
        finalize: ({ sums }) => {
          const result = Array.from({ length: size }, () => new Array<number>(size).fill(0));
          let offset = 0;
          for (let i = 0; i < size; i += 1) {
            for (let j = 0; j <= i; j += 1) {
              result[i]![j] = result[j]![i] = compute(sums, offset);
              offset += width;
            }
          }
          return result;
        },
      };
    },
  };
}

function covariance(sums: Float64Array, offset: number, sample: boolean): number {
  const count = sums[offset]!;
  return (sums[offset + 3]! - sums[offset + 1]! * sums[offset + 2]! / count) / (sample ? count - 1 : count);
}

function correlation(sums: Float64Array, offset: number): number {
  const [count, x, y, product, squareX, squareY] = sums.subarray(offset, offset + 6) as unknown as
    [number, number, number, number, number, number];
  return (count * product - x * y) / Math.sqrt((count * squareX - x * x) * (count * squareY - y * y));
}

export const curveAggregates: readonly AggregateDefinition[] = [
  boundingRatio, gini, largestTriangleThreeBuckets, matrix('corrMatrix', 6, correlation),
  matrix('covarPopMatrix', 4, (sums, offset) => covariance(sums, offset, false)),
  matrix('covarSampMatrix', 4, (sums, offset) => covariance(sums, offset, true)),
];
