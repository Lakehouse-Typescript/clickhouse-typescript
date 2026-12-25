import { ClickHouseError } from '../../error-definitions.js';
import { BitMover } from '../../storage/bit-mover.js';
import { isTupleDataType, tupleFields, type DataType } from '../../storage/types.js';
import { high, splitBigInt, wordsToBigInt } from '../../storage/word64.js';
import { isNativeUnsigned } from './argument-checks.js';
import type { FunctionArgument, FunctionContext, FunctionEvaluator, ScalarFunction } from './registry.js';
import { plainBigInt, plainNumber } from './support.js';

interface Curve {
  readonly name: string;
  readonly maximumDimensions: number;
  readonly minimumRatio: number;
  readonly maximumRatio: number;
  readonly tooMany: string;
  /** Prepares encoding. Simple mode uses the neutral ratio for each argument. */
  encoder(ratios: readonly number[]): (values: readonly unknown[]) => bigint;
  decoder(ratios: readonly number[]): (code: unknown) => bigint[];
  readonly neutralRatio: number;
}

let upperWord = 0;

/** Splits an unsigned value of up to 64 bits: returns the low word and leaves the other one in `upperWord`. */
function requireUnsigned(values: readonly FunctionArgument[], name: string): void {
  for (const { type, declaredType } of values) {
    if (!isNativeUnsigned(type)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${declaredType} of argument for function ${name}, should be a native UInt`);
    }
  }
}

function lowWord(value: unknown): number {
  if (typeof value === 'bigint' || value as number > 0xffff_ffff) {
    const low = splitBigInt(plainBigInt(value));
    upperWord = high;
    return low;
  }
  upperWord = 0;
  return plainNumber(value) | 0;
}

/** Morton (Z-order) codes interleave the bits of the coordinates. A ratio of r spreads a coordinate r times wider. */
function mortonPosition(bit: number, index: number, dimensions: number, ratio: number): number {
  const spread = bit * ratio + ratio - 1;
  return spread < Math.floor(64 / dimensions) ? spread * dimensions + index : -1;
}

const MORTON: Curve = {
  name: 'morton',
  maximumDimensions: 8,
  minimumRatio: 1,
  maximumRatio: 8,
  neutralRatio: 1,
  tooMany: ', max: 8',
  encoder(ratios) {
    const movers = ratios.map((ratio, index) => new BitMover((bit) => mortonPosition(bit, index, ratios.length, ratio)));
    const words = new Int32Array(2);
    return (values) => {
      words.fill(0);
      for (let index = 0; index < movers.length; index += 1) movers[index]!.move(lowWord(values[index]), upperWord, words);
      return wordsToBigInt(words[0]!, words[1]!);
    };
  },
  decoder(ratios) {
    const movers = ratios.map((ratio, index) => {
      const sources = new Map(Array.from({ length: 64 }, (_, bit) => [mortonPosition(bit, index, ratios.length, ratio), bit]));
      return new BitMover((bit) => sources.get(bit) ?? -1);
    });
    const words = new Int32Array(2);
    return (code) => {
      const low = lowWord(code);
      const upper = upperWord;
      return movers.map((mover) => {
        words.fill(0);
        mover.move(low, upper, words);
        return wordsToBigInt(words[0]!, words[1]!);
      });
    };
  },
};

/** Position on the Hilbert curve of order 32, from the iterative algorithm that rotates the quadrant at each level. */
function hilbertIndex(x: number, y: number): bigint {
  let upper = 0;
  let index = 0;
  for (let level = 31; level >= 0; level -= 1) {
    const right = x >>> level & 1;
    const top = y >>> level & 1;
    index = index << 2 | 3 * right ^ top;
    if (top === 0) {
      const previous = right === 1 ? ~x : x;
      x = right === 1 ? ~y : y;
      y = previous;
    }
    if (level === 16) {
      upper = index;
      index = 0;
    }
  }
  return wordsToBigInt(index, upper);
}

function hilbertPoint(low: number, upper: number): bigint[] {
  let x = 0;
  let y = 0;
  for (let level = 0; level < 32; level += 1) {
    const digit = (level < 16 ? low >>> level * 2 : upper >>> (level - 16) * 2) & 3;
    const right = digit >>> 1;
    const top = (digit ^ right) & 1;
    if (top === 0) {
      const mask = right === 1 ? (level === 0 ? 0 : -1 >>> 32 - level) : 0;
      const previous = x ^ mask;
      x = y ^ mask;
      y = previous;
    }
    x |= right << level;
    y |= top << level;
  }
  return [BigInt(y >>> 0), BigInt(x >>> 0)];
}

const HILBERT: Curve = {
  name: 'hilbert',
  maximumDimensions: 2,
  minimumRatio: 0,
  maximumRatio: 32,
  neutralRatio: 0,
  tooMany: ': should be not more than 2 dimensions',
  encoder(ratios) {
    const shifts = ratios.map(BigInt);
    if (ratios.length === 1) return ([value]) => BigInt.asUintN(64, plainBigInt(value) << shifts[0]!);
    if (ratios.some((ratio) => ratio !== 0)) {
      return ([first, second]) => {
        const x = BigInt.asUintN(64, plainBigInt(first) << shifts[0]!);
        const y = BigInt.asUintN(64, plainBigInt(second) << shifts[1]!);
        // The code of longer coordinates does not fit in 64 bits.
        return x > 0xffff_ffffn || y > 0xffff_ffffn ? 0n : hilbertIndex(Number(y), Number(x));
      };
    }
    return ([first, second]) => {
      const x = lowWord(first);
      if (upperWord !== 0) return 0n;
      const y = lowWord(second);
      return upperWord !== 0 ? 0n : hilbertIndex(y, x);
    };
  },
  decoder(ratios) {
    const shifts = ratios.map(BigInt);
    if (ratios.length === 1) return (code) => [plainBigInt(code) >> shifts[0]!];
    return (code) => {
      const low = lowWord(code);
      const point = hilbertPoint(low, upperWord);
      return ratios.some((ratio) => ratio !== 0) ? point.map((value, index) => value >> shifts[index]!) : point;
    };
  },
};

function checkMaskTypes(type: DataType, name: string): number {
  const fields = tupleFields(type) ?? [];
  for (const field of fields) {
    if (!isNativeUnsigned(field.type)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${field.type} of argument in tuple for function ${name}, should be a native UInt`);
    }
  }
  return fields.length;
}

function encodeFunction(curve: Curve): ScalarFunction {
  const readMask = (mask: unknown, type: DataType, name: string): number[] => {
    const ratios = (mask as unknown[]).map(plainNumber);
    if (ratios.some((ratio) => ratio < curve.minimumRatio || ratio > curve.maximumRatio)) {
      throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Illegal argument ${type} of function ${name}, ` +
        `should be a number in range ${curve.minimumRatio}-${curve.maximumRatio}`);
    }
    return ratios;
  };
  return {
    name: `${curve.name}Encode`,
    arguments: [0, Infinity],
    result(args, context) {
      const { name } = context;
      const expanded = args.length > 0 && isTupleDataType(args[0]!.type);
      const dimensions = expanded ? checkMaskTypes(args[0]!.type, name) : 0;
      const values = expanded ? args.slice(1) : args;
      if (args.length === 0) {
        throw new ClickHouseError('TOO_FEW_ARGUMENTS_FOR_FUNCTION', `At least one UInt argument is required for function ${name}`);
      }
      if (!expanded) requireUnsigned(values, name);
      if (Math.max(dimensions, expanded ? 0 : values.length) > curve.maximumDimensions) {
        throw new ClickHouseError('TOO_MANY_ARGUMENTS_FOR_FUNCTION',
          `Illegal number of UInt arguments of function ${name}${curve.tooMany}`);
      }
      if (expanded && dimensions !== values.length) {
        throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Illegal argument ${args[0]!.declaredType} for function ${name}, ` +
          'tuple size should be equal to number of UInt arguments');
      }
      requireUnsigned(values, name);
      return 'UInt64';
    },
    prepare(args, context): FunctionEvaluator {
      const [first] = args;
      if (!isTupleDataType(first!.type)) return curve.encoder(args.map(() => curve.neutralRatio));
      const encoders = new Map<string, (values: readonly unknown[]) => bigint>();
      const encoderFor = (mask: unknown): ((values: readonly unknown[]) => bigint) => {
        const key = (mask as unknown[]).join();
        let encode = encoders.get(key);
        if (encode === undefined) {
          encode = curve.encoder(readMask(mask, first!.type, context.name));
          encoders.set(key, encode);
        }
        return encode;
      };
      if (first!.constant) {
        const encode = encoderFor(first!.value);
        return ([, ...values]) => encode(values);
      }
      return ([mask, ...values]) => encoderFor(mask)(values);
    },
  };
}

function decodeFunction(curve: Curve): ScalarFunction {
  const readRatios = (argument: FunctionArgument, context: FunctionContext): number[] => {
    const { type, declaredType, constant, value } = argument;
    const illegal = (expected: string): ClickHouseError => new ClickHouseError('ILLEGAL_COLUMN',
      `Illegal column type ${declaredType} for function ${context.name}, should be ${expected}`);
    const expanded = isTupleDataType(type);
    if (!expanded && !isNativeUnsigned(type)) throw illegal('UInt or Tuple');
    if (!constant) throw illegal('a constant (UInt or Tuple)');
    const dimensions = expanded ? (value as unknown[]).length : plainNumber(value);
    if (dimensions < 1 || dimensions > curve.maximumDimensions) {
      // The real message prints the limits as control characters.
      throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Illegal first argument for function ${context.name}, should be a ` +
        `number in range 1-${String.fromCharCode(curve.maximumDimensions)} or a Tuple of such size`);
    }
    if (!expanded) return Array.from({ length: dimensions }, () => curve.neutralRatio);
    checkMaskTypes(type, context.name);
    const ratios = (value as unknown[]).map(plainNumber);
    const invalid = ratios.find((ratio) => ratio < curve.minimumRatio || ratio > curve.maximumRatio);
    if (invalid === undefined) return ratios;
    const separator = curve === HILBERT ? ' - ' : '-';
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Illegal argument ${invalid} in tuple for function ${context.name}, should ` +
      `be a number in range ${String.fromCharCode(curve.minimumRatio)}${separator}${String.fromCharCode(curve.maximumRatio)}`);
  };
  return {
    name: `${curve.name}Decode`,
    arguments: 2,
    result(args, context) {
      const ratios = readRatios(args[0]!, context);
      const { type, declaredType } = args[1]!;
      if (!isNativeUnsigned(type)) {
        throw new ClickHouseError('ILLEGAL_COLUMN',
          `Illegal column type ${declaredType} for function ${context.name}, should be a native UInt`);
      }
      return `Tuple(${ratios.map(() => 'UInt64').join(', ')})` as DataType;
    },
    prepare(args, context) {
      const decode = curve.decoder(readRatios(args[0]!, context));
      return ([, code]) => decode(code);
    },
  };
}

export const CURVE_FUNCTIONS: readonly ScalarFunction[] = [
  encodeFunction(MORTON), decodeFunction(MORTON), encodeFunction(HILBERT), decodeFunction(HILBERT),
];
