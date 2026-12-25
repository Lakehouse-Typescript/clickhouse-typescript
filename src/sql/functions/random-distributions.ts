import { randomBytes, randomFillSync } from 'node:crypto';
import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import type { DataType } from '../../storage/types.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { integerType, isDecimal, isFloat, plainBigInt, plainNumber, stringFromBytes } from './support.js';
import { checkArguments, type ArgumentRule } from './typed-arguments.js';

const pool = Buffer.allocUnsafe(16_384);
let poolOffset = pool.length;

/** A uniform number in [0, 1) with 53 random bits. */
function uniform(): number {
  if (poolOffset === pool.length) {
    randomFillSync(pool);
    poolOffset = 0;
  }
  const high = pool.readUInt32LE(poolOffset) >>> 5;
  const low = pool.readUInt32LE(poolOffset + 4) >>> 6;
  poolOffset += 8;
  return (high * 67_108_864 + low) / 9_007_199_254_740_992;
}

/** Marsaglia's polar method. */
function normal(): number {
  for (;;) {
    const x = 2 * uniform() - 1;
    const y = 2 * uniform() - 1;
    const square = x * x + y * y;
    if (square > 0 && square < 1) return x * Math.sqrt(-2 * Math.log(square) / square);
  }
}

function exponential(): number {
  return -Math.log(1 - uniform());
}

/** The gamma distribution with scale 1, by Marsaglia and Tsang (2000). */
function gamma(shape: number): number {
  if (shape < 1) return gamma(shape + 1) * (1 - uniform()) ** (1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = normal();
    const v = (1 + c * x) ** 3;
    if (v > 0 && Math.log(1 - uniform()) < x * x / 2 + d - d * v + d * Math.log(v)) return d * v;
  }
}

/** Halves the number of trials with the median of the trials' uniform numbers (Knuth, TAOCP volume 2, 3.4.1). */
function binomial(trials: number, probability: number): number {
  let count = 0;
  let rest = trials;
  let chance = probability;
  while (rest > 16) {
    const lower = 1 + Math.floor(rest / 2);
    const upper = rest + 1 - lower;
    const x = gamma(lower);
    const median = x / (x + gamma(upper));
    if (median >= chance) {
      rest = lower - 1;
      chance /= median;
    } else {
      count += lower;
      rest = upper - 1;
      chance = (chance - median) / (1 - median);
    }
  }
  for (; rest > 0; rest -= 1) if (uniform() < chance) count += 1;
  return count;
}

/** Skips most events with a gamma distributed waiting time (Knuth, TAOCP volume 2, 3.4.1). */
function poisson(mean: number): number {
  let count = 0;
  let rest = mean;
  while (rest > 16) {
    const events = Math.floor(rest * 7 / 8);
    const time = gamma(events);
    if (time > rest) return count + binomial(events - 1, rest / time);
    count += events;
    rest -= time;
  }
  const limit = Math.exp(-rest);
  for (let product = 1 - uniform(); product > limit; product *= 1 - uniform()) count += 1;
  return count;
}

const chiSquared = (degrees: number) => 2 * gamma(degrees / 2);

const MAX_COUNT = 1_000_000_000n;
const TWO_64 = 18_446_744_073_709_551_616;

interface Distribution {
  readonly name: string;
  readonly parameters: 1 | 2;
  readonly type: DataType;
  /** Reads the first parameter as an integer and limits it. The value is its name in the error message. */
  readonly count?: string;
  /** Checks the parameters and returns the generator. */
  readonly prepare: (parameters: readonly number[], fail: (message: string) => ClickHouseError) => () => number | bigint;
}

function requireDeviation(deviation: number, fail: (message: string) => ClickHouseError): void {
  if (deviation < 0) throw fail('Argument stddev of function % should be non-negative');
}

function requirePositive(values: readonly number[], fail: (message: string) => ClickHouseError): void {
  if (values.some((value) => value <= 0)) throw fail('Argument (degrees of freedom) of function % should be greater than zero');
}

function requireProbability(value: number, fail: (message: string) => ClickHouseError): void {
  if (value < 0 || value > 1) throw fail('Argument of function % should be inside [0, 1] because it is a probability');
}

const DISTRIBUTIONS: readonly Distribution[] = [
  { name: 'randUniform', parameters: 2, type: 'Float64', prepare: ([minimum, maximum], fail) => {
    if (minimum! > maximum!) {
      throw fail(`Argument min (${minimum}) of function % should not be greater than max (${maximum})`);
    }
    return () => minimum! + (maximum! - minimum!) * uniform();
  } },
  { name: 'randNormal', parameters: 2, type: 'Float64', prepare: ([mean, deviation], fail) => {
    requireDeviation(deviation!, fail);
    return () => mean! + deviation! * normal();
  } },
  { name: 'randLogNormal', parameters: 2, type: 'Float64', prepare: ([mean, deviation], fail) => {
    requireDeviation(deviation!, fail);
    return () => Math.exp(mean! + deviation! * normal());
  } },
  { name: 'randExponential', parameters: 1, type: 'Float64', prepare: ([lambda], fail) => {
    if (lambda! <= 0) throw fail('Argument (lambda) of function % should be greater than zero');
    return () => exponential() / lambda!;
  } },
  { name: 'randChiSquared', parameters: 1, type: 'Float64', prepare: ([degrees], fail) => {
    requirePositive([degrees!], fail);
    return () => chiSquared(degrees!);
  } },
  { name: 'randStudentT', parameters: 1, type: 'Float64', prepare: ([degrees], fail) => {
    requirePositive([degrees!], fail);
    return () => normal() / Math.sqrt(chiSquared(degrees!) / degrees!);
  } },
  { name: 'randFisherF', parameters: 2, type: 'Float64', prepare: ([first, second], fail) => {
    requirePositive([first!, second!], fail);
    return () => (chiSquared(first!) / first!) / (chiSquared(second!) / second!);
  } },
  { name: 'randBernoulli', parameters: 1, type: 'UInt8', prepare: ([probability], fail) => {
    requireProbability(probability!, fail);
    return () => uniform() < probability! ? 1 : 0;
  } },
  { name: 'randBinomial', parameters: 2, type: 'UInt64', count: 'number of experiments', prepare: ([trials, probability], fail) => {
    requireProbability(probability!, fail);
    return () => BigInt(binomial(trials!, probability!));
  } },
  { name: 'randNegativeBinomial', parameters: 2, type: 'UInt64', count: 'number of experiments',
    prepare: ([successes, probability], fail) => {
      requireProbability(probability!, fail);
      if (successes === 0 || probability === 1) return () => 0n;
      // Without a success the count never ends. ClickHouse then shows the largest UInt64.
      if (probability === 0) return () => 18_446_744_073_709_551_615n;
      const scale = (1 - probability!) / probability!;
      return () => BigInt(poisson(gamma(successes!) * scale));
    } },
  { name: 'randPoisson', parameters: 1, type: 'UInt64', count: 'mean', prepare: ([mean]) => () => BigInt(poisson(mean!)) },
];

function unsignedCount(value: unknown): bigint {
  if (typeof value !== 'number') return plainBigInt(value);
  if (!Number.isFinite(value)) throw new ClickHouseError('CANNOT_CONVERT_TYPE', 'Cannot convert infinite value to integer type');
  if (value < 0 || value >= TWO_64) {
    throw new ClickHouseError('CANNOT_CONVERT_TYPE', 'Cannot convert out of range floating point value to integer type');
  }
  return BigInt(Math.trunc(value));
}

function distributionParameters(
  definition: Distribution, args: readonly FunctionArgument[], context: FunctionContext, fail: (message: string) => ClickHouseError,
): number[] {
  return args.slice(0, definition.parameters).map((argument, index) => {
    if (!argument.constant) {
      throw new ClickHouseError('ILLEGAL_COLUMN', `Parameter number ${index} of function ${context.name} must be constant`);
    }
    if (index === 0 && definition.count !== undefined) {
      const count = unsignedCount(argument.value);
      if (count > MAX_COUNT) throw fail(`Argument (${definition.count}) of function % is too large: ${count}`);
      return Number(count);
    }
    const value = plainNumber(argument.value);
    if (!Number.isFinite(value)) throw fail(`Parameter number ${index} of function % cannot be NaN of infinite`);
    return value;
  });
}

function distribution(definition: Distribution): ScalarFunction {
  const { name, parameters, type } = definition;
  return {
    name, arguments: [0, Infinity], volatile: true,
    result: (args, context) => {
      if (args.length < parameters || args.length > parameters + 1) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
          `Wrong number of arguments for function ${context.name}. Should be ${parameters} or ${parameters + 1}`);
      }
      for (const argument of args.slice(0, parameters)) {
        const integer = integerType(argument.type);
        if (isFloat(argument.type) || integer !== undefined && !integer.signed && integer.bits <= 64) continue;
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Illegal type ${argument.declaredType} of argument of function ${context.name}, expected Float64 or integer`);
      }
      return type;
    },
    prepare: (args, context) => {
      // The real server checks the parameters when it runs the function, so `toTypeName` accepts any constant or column.
      let generate: (() => number | bigint) | undefined;
      return () => {
        if (generate === undefined) {
          const fail = (message: string) => new ClickHouseError('BAD_ARGUMENTS', message.replace('%', context.name));
          generate = definition.prepare(distributionParameters(definition, args, context, fail), fail);
        }
        return generate();
      };
    },
  };
}

const LENGTH_RULE: ArgumentRule = {
  name: 'length', expected: '(U)Int*', accepts: (type) => integerType(type) !== undefined || isFloat(type) || isDecimal(type),
};
const IGNORED_RULE: ArgumentRule = { name: 'x', expected: 'Any', accepts: () => true };
const MAX_LENGTH = 1_073_741_824;
const MAX_FIXED_LENGTH = 16_777_216n;

function randomText(name: string, extraArgument: boolean, generate: (length: number) => Uint8Array): ScalarFunction {
  return {
    name, arguments: extraArgument ? [0, Infinity] : 1, volatile: true,
    result: (args, context) => {
      checkArguments(args, context, [LENGTH_RULE], extraArgument ? [IGNORED_RULE] : []);
      return 'String';
    },
    prepare: ([length], context) => ([value]) => {
      const decimal = decimalTypeInfo(length!.type);
      if (decimal !== undefined) {
        const bits = [9, 18, 38, 76].findIndex((precision) => decimal.precision <= precision);
        throw new ClickHouseError('NOT_IMPLEMENTED', `Method getUInt is not supported for Decimal${32 << bits}`);
      }
      const size = Math.trunc(plainNumber(value));
      if (!(size >= 0 && size <= MAX_LENGTH)) {
        throw new ClickHouseError('TOO_LARGE_STRING_SIZE', `Too large string size in function ${context.name}`);
      }
      return stringFromBytes(generate(size));
    },
  };
}

function printableAscii(length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) bytes[index] = 32 + Math.floor(uniform() * 95);
  return bytes;
}

/** Random code points of planes 0 to 3 and 14 to 16. The others have no assigned characters. Surrogates become 0. */
function randomCodePoints(length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length * 4);
  let end = 0;
  for (let index = 0; index < length; index += 1) {
    let point = Math.floor(uniform() * 0x70000);
    if (point >= 0x40000) point += 0xA0000;
    if (point >= 0xD800 && point <= 0xDFFF) point = 0;
    if (point < 0x80) bytes[end++] = point;
    else {
      if (point < 0x800) bytes[end++] = 0xC0 | point >> 6;
      else {
        if (point < 0x10000) bytes[end++] = 0xE0 | point >> 12;
        else {
          bytes[end++] = 0xF0 | point >> 18;
          bytes[end++] = 0x80 | point >> 12 & 63;
        }
        bytes[end++] = 0x80 | point >> 6 & 63;
      }
      bytes[end++] = 0x80 | point & 63;
    }
  }
  return bytes.subarray(0, end);
}

export const RANDOM_DISTRIBUTIONS: readonly ScalarFunction[] = [
  ...DISTRIBUTIONS.map(distribution),
  randomText('randomString', true, randomBytes),
  randomText('randomPrintableASCII', true, printableAscii),
  randomText('randomStringUTF8', false, randomCodePoints),
  {
    name: 'randomFixedString', arguments: 1, volatile: true,
    result: ([length], context) => {
      const integer = integerType(length!.type);
      if (integer === undefined || integer.signed || integer.bits > 64) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `First argument for function ${context.name} must be unsigned integer`);
      }
      if (!length!.constant) {
        throw new ClickHouseError('ILLEGAL_COLUMN', `First argument for function ${context.name} must be constant`);
      }
      const size = plainBigInt(length!.value);
      if (size === 0n) throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', 'FixedString size must be positive');
      if (size > MAX_FIXED_LENGTH) throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', 'FixedString size is too large');
      return `FixedString(${size})` as DataType;
    },
    prepare: ([length]) => {
      const size = Number(length!.value);
      return () => randomBytes(size);
    },
  },
];
