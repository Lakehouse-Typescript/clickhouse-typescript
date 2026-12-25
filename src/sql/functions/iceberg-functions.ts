import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { isEnumDataType, enumCodeForValue } from '../../storage/enums.js';
import { murmurHash3x32 } from '../../storage/murmurhash.js';
import type { DataType } from '../../storage/types.js';
import { illegalType, type FunctionArgument, type FunctionContext, type ScalarFunction } from './registry.js';
import { bytesOf, integerType, isFloat, isStringLike, plainBigInt, plainNumber, stringFromBytes } from './support.js';

const SPECIFICATION = 'https://iceberg.apache.org/spec/#appendix-b-32-bit-hash-requirements';

/** Checks the argument against the types that the Iceberg specification can hash. */
function requireHashable(argument: FunctionArgument): void {
  const type = argument.type;
  const layout = integerType(type);
  const decimal = decimalTypeInfo(type);
  if (layout !== undefined && layout.bits > 64 || decimal !== undefined && decimal.width > 128) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Type \`${type}\` is not supported by icebergHash: the Iceberg ` +
      'specification only defines hashing for `int` (32-bit), `long` (64-bit), and `decimal(P,S)` with P <= 38 ' +
      `(see ${SPECIFICATION}). Cast the value to a supported type (e.g. Int64 or Decimal128) if it fits`);
  }
  const scale = /^DateTime64\((\d)/.exec(type)?.[1];
  if (scale !== undefined && scale !== '6' && scale !== '9') {
    throw new ClickHouseError('BAD_ARGUMENTS',
      'Unsupported scale for DateTime64 in IcebergHash function. Supports only microseconds and nanoseconds');
  }
  if (layout === undefined && decimal === undefined && scale === undefined && !isFloat(type) && !isStringLike(type) &&
      type !== 'UUID' && type !== 'Date' && type !== 'Date32') {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Unsupported data type \`${type}\` for icebergHash`);
  }
}

/** The shortest big-endian two's complement form of an integer. */
function minimalBytes(value: bigint): Buffer {
  let width = 1;
  while (BigInt.asIntN(width * 8, value) !== value) width += 1;
  const bytes = Buffer.allocUnsafe(width);
  for (let index = width - 1; index >= 0; index -= 1) {
    bytes[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return bytes;
}

function hashReader(type: DataType): (value: unknown) => number {
  if (isStringLike(type)) return (value) => murmurHash3x32(bytesOf(value));
  if (decimalTypeInfo(type) !== undefined) return (value) => murmurHash3x32(minimalBytes(value as bigint));
  const bytes = Buffer.alloc(type === 'UUID' ? 16 : 8);
  if (type === 'UUID') {
    return (value) => {
      // The engine keeps the first half of a UUID in the low bits.
      bytes.writeBigUInt64BE(BigInt.asUintN(64, value as bigint), 0);
      bytes.writeBigUInt64BE((value as bigint) >> 64n, 8);
      return murmurHash3x32(bytes);
    };
  }
  if (isFloat(type)) {
    return (value) => {
      bytes.writeDoubleLE((value as number) + 0);
      return murmurHash3x32(bytes);
    };
  }
  const divisor = type.startsWith('DateTime64(9') ? 1000n : 1n;
  const wide = type.startsWith('DateTime64') || integerType(type)?.bits === 64;
  return (value) => {
    if (wide) bytes.writeBigInt64LE(BigInt.asIntN(64, divisor === 1n ? plainBigInt(value) : (value as bigint) / divisor));
    else {
      const number = plainNumber(value);
      bytes.writeInt32LE(number | 0, 0);
      bytes.writeInt32LE(number < 0 ? -1 : 0, 4);
    }
    return murmurHash3x32(bytes);
  };
}

const icebergHash: ScalarFunction = {
  name: 'icebergHash',
  arguments: 1,
  result(args) {
    requireHashable(args[0]!);
    return 'Int32';
  },
  prepare(args) {
    const hash = hashReader(args[0]!.type);
    return ([value]) => hash(value) | 0;
  },
};

function bucketCount({ type, value }: FunctionArgument): number {
  const layout = integerType(type);
  if (layout === undefined ? !/^(?:Date|Date32|DateTime|Time|Enum(?:8|16))(?:\(|$)/.test(type) : layout.bits > 64) {
    const family = isStringLike(type) ? 'String' : /^\w+/.exec(type)![0];
    throw new ClickHouseError('BAD_GET', `Bad get: has ${family}, requested Int64`);
  }
  const buckets = isEnumDataType(type) ? BigInt(enumCodeForValue(type, value)) : plainBigInt(value);
  if (buckets <= 0n || buckets > 0x7fff_ffffn) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      'Function IcebergBucket accepts only positive bucket size which is suitable to Int32');
  }
  return Number(buckets);
}

const icebergBucket: ScalarFunction = {
  name: 'icebergBucket',
  arguments: 2,
  constants: [0],
  result(args) {
    bucketCount(args[0]!);
    requireHashable(args[1]!);
    return 'UInt32';
  },
  prepare(args) {
    const count = bucketCount(args[0]!);
    const hash = hashReader(args[1]!.type);
    return ([, value]) => (hash(value) & 0x7fff_ffff) % count;
  },
};

/** Cuts a string after a number of code points. */
function truncateText(value: unknown, width: number): unknown {
  if (typeof value === 'string' && value.length <= width) return value;
  const bytes = bytesOf(value);
  let offset = 0;
  for (let count = 0; count < width && offset < bytes.length; count += 1) {
    const byte = bytes[offset]!;
    offset += byte < 0xc0 || byte >= 0xf8 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
  }
  return stringFromBytes(bytes.subarray(0, offset));
}

const icebergTruncate: ScalarFunction = {
  name: 'icebergTruncate',
  arguments: 2,
  constants: [0],
  result(args) {
    const width = integerType(args[0]!.type);
    if (width === undefined || width.signed || width.bits > 64) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'First argument should be UInt data type');
    }
    const { type } = args[1]!;
    if (isStringLike(type)) return 'String';
    const decimal = decimalTypeInfo(type);
    if (decimal !== undefined && decimal.width <= 64) return type;
    const layout = integerType(type);
    if (layout === undefined || layout.bits > 64) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        'Second argument must be of native integer type, String/FixedString, Decimal');
    }
    return `Int${Math.min(64, Math.max(width.bits, layout.bits) * 2)}` as DataType;
  },
  prepare(args, _context, result) {
    const width = BigInt.asIntN(64, plainBigInt(args[0]!.value));
    if (width <= 0n) throw new ClickHouseError('BAD_ARGUMENTS', 'Function icebergTruncate accepts only positive width');
    if (result === 'String') {
      const limit = Number(width);
      return ([, value]) => truncateText(value, limit);
    }
    const decimal = decimalTypeInfo(args[1]!.type);
    const bits = decimal?.width ?? integerType(result)!.bits;
    if (decimal === undefined && bits < 64 && width < 0x8000_0000n) {
      const step = Number(width);
      return ([, value]) => {
        const number = plainNumber(value);
        return number - (number % step + step) % step;
      };
    }
    const converted = BigInt.asIntN(bits, width);
    const step = converted < 0n ? -converted : converted;
    return ([, value]) => {
      const number = plainBigInt(value);
      const rest = step === 0n ? 0n : (number % step + step) % step;
      const truncated = BigInt.asIntN(bits, number - rest);
      return decimal === undefined && bits < 64 ? Number(truncated) : truncated;
    };
  },
};

/** Years and months since 1970 of a day number, with the proleptic Gregorian calendar. */
function civilMonths(days: number): number {
  const shifted = days + 719_468;
  const era = Math.floor(shifted / 146_097);
  const day = shifted - era * 146_097;
  const year = Math.floor((day - Math.floor(day / 1460) + Math.floor(day / 36_524) - Math.floor(day / 146_096)) / 365);
  const dayOfYear = day - (365 * year + Math.floor(year / 4) - Math.floor(year / 100));
  // March is month 0 of the shifted year.
  const month = Math.floor((5 * dayOfYear + 2) / 153);
  return (era * 400 + year - 1970) * 12 + month + 2;
}

/** Reads a date or time as a number of units of `seconds` since the epoch, always in UTC. */
function unitReader(type: DataType, seconds: number): (value: unknown) => number {
  if (type === 'Date' || type === 'Date32') return (value) => value as number;
  const scale = /^DateTime64\((\d)/.exec(type)?.[1];
  if (scale === undefined) return (value) => Math.floor((value as number) / seconds);
  const divisor = BigInt(seconds) * 10n ** BigInt(scale);
  return (value) => {
    const ticks = value as bigint;
    return Number((ticks - ((ticks % divisor) + divisor) % divisor) / divisor);
  };
}

function timeTransform(name: string, seconds: number, convert: (units: number) => number): ScalarFunction {
  const expected = seconds === 3600 ? 'DateTime or DateTime64' : 'Date, Date32, DateTime or DateTime64';
  const accepted = seconds === 3600 ? /^DateTime(?:64)?\b/ : /^(?:Date|Date32|DateTime\b.*|DateTime64\b.*)$/;
  return {
    name,
    arguments: 1,
    result(args: readonly FunctionArgument[], context: FunctionContext) {
      if (!accepted.test(args[0]!.type)) throw illegalType(context, args[0]!.declaredType, 0, expected);
      return 'Int32';
    },
    prepare(args) {
      const read = unitReader(args[0]!.type, seconds);
      return ([value]) => convert(read(value)) | 0;
    },
  };
}

export const ICEBERG_FUNCTIONS: readonly ScalarFunction[] = [
  icebergHash,
  icebergBucket,
  icebergTruncate,
  timeTransform('icebergYear', 86_400, (days) => Math.floor(civilMonths(days) / 12)),
  timeTransform('icebergMonth', 86_400, civilMonths),
  timeTransform('icebergDay', 86_400, (days) => days),
  timeTransform('icebergHour', 3600, (hours) => hours),
];
