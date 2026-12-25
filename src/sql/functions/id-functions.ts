import { randomBytes, randomInt } from 'node:crypto';
import { ClickHouseError } from '../../error-definitions.js';
import { isClickHouseTimeZone, type DataType } from '../../storage/types.js';
import { checkArguments, isNativeUnsigned, type ArgumentRule } from './argument-checks.js';
import type { FunctionArgument, FunctionContext, FunctionEvaluator, ScalarFunction } from './registry.js';
import { bytesOf, integerType, isStringLike, plainBigInt, plainNumber, stringFromBytes, textOf } from './support.js';

const LOW_64_BITS = (1n << 64n) - 1n;

// UUID text and bytes

const UUID_TEXT_LENGTH = 36;
const MICROSOFT_VARIANT = 2;
/** The Microsoft variant has the first three fields in little-endian order. */
const MICROSOFT_ORDER = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
const BYTE_OFFSETS = [0, 2, 4, 6, 9, 11, 14, 16, 19, 21, 24, 26, 28, 30, 32, 34];

/** ClickHouse reads a character that is not a digit as 0xFF. */
const HEX_VALUES = (() => {
  const values = new Uint8Array(256).fill(0xff);
  [...'0123456789abcdef'].forEach((digit, value) => {
    values[digit.charCodeAt(0)] = value;
    values[digit.toUpperCase().charCodeAt(0)] = value;
  });
  return values;
})();

function uuidFunction(
  name: string, expected: string, position: string, accepts: (type: string) => boolean, resultType: DataType,
  convert: (value: unknown, microsoft: boolean) => unknown,
): ScalarFunction {
  return {
    name,
    arguments: [1, 2],
    result(args, context) {
      const [value, variant] = args;
      const illegal = (argument: FunctionArgument, label: string, types: string): ClickHouseError =>
        new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${argument.declaredType} of ${label}argument of function ` +
          `${context.name}, expected ${types}`);
      if (!accepts(value!.type)) throw illegal(value!, position, expected);
      if (variant !== undefined && integerType(variant.type)?.bits !== 8) throw illegal(variant, 'second ', 'Int8 or UInt8 type');
      return resultType;
    },
    prepare(args, context) {
      let variant = 1;
      if (args[1] !== undefined) {
        if (!args[1].constant) {
          throw new ClickHouseError('ILLEGAL_COLUMN', `Argument at index 1 for function ${context.name} must be constant`);
        }
        variant = plainNumber(args[1].value) & 0xff;
        if (variant !== 1 && variant !== MICROSOFT_VARIANT) {
          throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Expected UUID variant, got ${variant}`);
        }
      }
      return ([value]) => convert(value, variant === MICROSOFT_VARIANT);
    },
  };
}

const reorder = (bytes: Uint8Array): Buffer => Buffer.from(MICROSOFT_ORDER.map((index) => bytes[index] ?? 0));

function uuidBytesToText(value: unknown, microsoft: boolean): string {
  const bytes = bytesOf(value);
  const hex = (microsoft ? reorder(bytes) : Buffer.from(bytes)).toString('hex').padEnd(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function uuidTextToBytes(value: unknown, microsoft: boolean): unknown {
  const text = bytesOf(value);
  if (text.length !== UUID_TEXT_LENGTH) return '\0'.repeat(16);
  const bytes = Buffer.allocUnsafe(16);
  BYTE_OFFSETS.forEach((offset, index) => {
    bytes[index] = HEX_VALUES[text[offset]!]! << 4 | HEX_VALUES[text[offset + 1]!]!;
  });
  return stringFromBytes(microsoft ? reorder(bytes) : bytes);
}

/** A UUID value has its first half in the low 64 bits. */
function uuidToBytes(value: unknown, microsoft: boolean): unknown {
  const bytes = Buffer.allocUnsafe(16);
  bytes.writeBigUInt64BE((value as bigint) & LOW_64_BITS, 0);
  bytes.writeBigUInt64BE((value as bigint) >> 64n, 8);
  return stringFromBytes(microsoft ? reorder(bytes) : bytes);
}

// Time zones

function requireTimeZone(value: unknown): string {
  const zone = textOf(value);
  if (isClickHouseTimeZone(zone)) return zone;
  throw new ClickHouseError('BAD_ARGUMENTS', `Time zone ${zone} is not supported. Use a name from \`system.time_zones\`, or a fixed ` +
    'UTC offset spelled `Fixed/UTC±HH:MM:SS`, which has to be a whole number of quarters of an hour, no further from UTC than ' +
    '14 hours');
}

function timeZoneArgument(argument: FunctionArgument): string {
  if (argument.constant && isStringLike(argument.type)) return textOf(argument.value);
  throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal column ${argument.constant ? String(argument.value) : argument.declaredType} ` +
    'of time zone argument of function, must be a constant string');
}

const withZone = (type: string, zone: string): DataType => {
  if (zone === '') return type as DataType;
  const name = `'${requireTimeZone(zone)}'`;
  return (type.endsWith(')') ? `${type.slice(0, -1)}, ${name})` : `${type}(${name})`) as DataType;
};

/** A function that reads the milliseconds since 1970 from an ID, with an optional time zone for the result. */
function timestampReader(
  name: string, check: (argument: FunctionArgument, context: FunctionContext) => void,
  read: (value: unknown, context: FunctionContext) => bigint,
): ScalarFunction {
  return {
    name,
    arguments: [0, Infinity],
    result(args, context) {
      if (args.length < 1 || args.length > 2) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
          `Wrong number of arguments for function ${context.name}: should be 1 or 2`);
      }
      check(args[0]!, context);
      if (args[1] === undefined) return 'DateTime64(3)';
      const zone = timeZoneArgument(args[1]);
      if (zone === '') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Function ${context.name} supports a 2nd argument (optional) that must be a valid time zone`);
      }
      return withZone('DateTime64(3)', zone);
    },
    prepare: (_args, context) => ([value]) => read(value, context),
  };
}

const uuidToDateTime = timestampReader('UUIDv7ToDateTime', ({ type, declaredType }, context) => {
  if (type === 'UUID') return;
  throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Illegal type ${declaredType} of first argument of function ${context.name}, expected UUID`);
}, (value) => {
  const half = (value as bigint) & LOW_64_BITS;
  return (half >> 12n & 0xfn) === 7n ? half >> 16n : 0n;
});

// ULID (https://github.com/ulid/spec): 48 bits of time and 80 random bits, in Crockford's Base32

const ULID_LENGTH = 26;
const ULID_TIME_LENGTH = 10;
const ULID_RANDOM_BITS = 80n;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const CROCKFORD_VALUES: ReadonlyMap<string, number> = new Map([
  ...Array.from(CROCKFORD, (digit, value) => [digit, value] as const),
  ...Array.from(CROCKFORD.toLowerCase(), (digit, value) => [digit, value] as const),
  ['I', 1], ['i', 1], ['L', 1], ['l', 1], ['O', 0], ['o', 0],
]);

const ulidToDateTime = timestampReader('ULIDStringToDateTime', ({ type, declaredType }, context) => {
  if (type === 'String' || type === `FixedString(${ULID_LENGTH})`) return;
  throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${declaredType} of argument of function ${context.name}. ` +
    `Must be String or FixedString(${ULID_LENGTH})`);
}, (value, context) => {
  const bytes = bytesOf(value);
  if (bytes.length !== ULID_LENGTH) {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal value '${textOf(value)}' of argument of function ${context.name}, ` +
      `ULID must be ${ULID_LENGTH} characters long`);
  }
  const digits = Array.from(bytes, (byte) => CROCKFORD_VALUES.get(String.fromCharCode(byte)) ?? -1);
  // The first digit has only three bits.
  if (digits.includes(-1) || digits[0]! > 7) throw new ClickHouseError('BAD_ARGUMENTS', `Cannot parse ULID ${textOf(value)}`);
  return BigInt(digits.slice(0, ULID_TIME_LENGTH).reduce((sum, digit) => sum * 32 + digit, 0));
});

function encodeUlid(milliseconds: number, random: bigint): string {
  let rest = BigInt(milliseconds) << ULID_RANDOM_BITS | random;
  let text = '';
  for (let index = 0; index < ULID_LENGTH; index += 1) {
    text = CROCKFORD[Number(rest & 31n)]! + text;
    rest >>= 5n;
  }
  return text;
}

const randomBits = (bytes: number): bigint => BigInt(`0x${randomBytes(bytes).toString('hex')}`);

const generateUlid: ScalarFunction = {
  name: 'generateULID',
  arguments: [0, Infinity],
  nulls: 'custom',
  volatile: true,
  result(args, context) {
    if (args.length > 1) {
      throw new ClickHouseError('TOO_MANY_ARGUMENTS_FOR_FUNCTION',
        `Number of arguments for function ${context.name} doesn't match: passed ${args.length}, should be 0 or 1`);
    }
    return `FixedString(${ULID_LENGTH})`;
  },
  prepare() {
    let last = -1;
    let random = 0n;
    return () => {
      const now = Date.now();
      // The values of one millisecond count up from a random start.
      if (now > last) {
        last = now;
        random = randomBits(10);
      } else random = BigInt.asUintN(Number(ULID_RANDOM_BITS), random + 1n);
      return encodeUlid(last, random);
    };
  },
};

// UUID version 7 (RFC 9562): 48 bits of time, a counter of 42 bits and 32 random bits

const COUNTER_LIMIT = 1n << 42n;
/** A step back of the clock by this much starts a new series. */
const CLOCK_TOLERANCE = 10_000;

/** The IDs of one series increase, also when the clock stands still or goes back a little. */
function uuidSeries(): (milliseconds: number) => bigint {
  let last = -1;
  let counter = 0n;
  return (milliseconds) => {
    if (milliseconds > last || milliseconds <= last - CLOCK_TOLERANCE) {
      last = milliseconds;
      counter = randomBits(6) % COUNTER_LIMIT;
    } else {
      counter += 1n;
      if (counter === COUNTER_LIMIT) {
        last += 1;
        counter = randomBits(6) % COUNTER_LIMIT;
      }
    }
    const first = BigInt(last) << 16n | 0x7000n | counter >> 30n;
    const second = 2n << 62n | (counter & 0x3fff_ffffn) << 32n | randomBits(4);
    return second << 64n | first;
  };
}

const nextUuid = uuidSeries();
const nextUuidForDateTime = uuidSeries();

const ANY: ArgumentRule = { name: 'expr', description: 'any type', accepts: () => true };

const generateUuid: ScalarFunction = {
  name: 'generateUUIDv7',
  arguments: [0, Infinity],
  nulls: 'custom',
  volatile: true,
  result(args, context) {
    checkArguments(args, [ANY], 0, context);
    return 'UUID';
  },
  prepare: () => () => nextUuid(Date.now()),
};

const isDateTime = (type: string): boolean => type === 'DateTime' || type.startsWith('DateTime(');
const DATE_TIME: ArgumentRule = { name: 'value', description: 'DateTime', accepts: isDateTime };

const dateTimeToUuid: ScalarFunction = {
  name: 'dateTimeToUUIDv7',
  arguments: 1,
  nulls: 'custom',
  volatile: true,
  result(args, context) {
    checkArguments(args, [DATE_TIME], 1, context);
    return 'UUID';
  },
  prepare: () => ([value]) => nextUuidForDateTime(plainNumber(value) * 1000),
};

// Snowflake IDs: 41 bits of time, 10 bits for the machine and a sequence number of 12 bits

const SNOWFLAKE_TIME_SHIFT = 22n;
const SEQUENCE_LIMIT = 4096;
const MACHINE_MASK = 1023n;

const constantUnsigned = (name: string): ArgumentRule =>
  ({ name, description: 'const UInt*', accepts: isNativeUnsigned, constant: true });

const machine = BigInt(randomInt(1024));
let snowflakeTime = -1;
let sequence = 0;

const generateSnowflake: ScalarFunction = {
  name: 'generateSnowflakeID',
  arguments: [0, Infinity],
  nulls: 'custom',
  volatile: true,
  result(args, context) {
    checkArguments(args, [ANY, constantUnsigned('machine_id')], 0, context);
    return 'UInt64';
  },
  prepare(args): FunctionEvaluator {
    const machineId = args[1] === undefined ? machine : plainBigInt(args[1].value) & MACHINE_MASK;
    return () => {
      const now = Date.now();
      sequence += 1;
      if (now > snowflakeTime) {
        snowflakeTime = now;
        sequence = 0;
      } else if (sequence === SEQUENCE_LIMIT) {
        snowflakeTime += 1;
        sequence = 0;
      }
      return BigInt(snowflakeTime) << SNOWFLAKE_TIME_SHIFT | machineId << 12n | BigInt(sequence);
    };
  },
};

const SNOWFLAKE_RULES: readonly ArgumentRule[] = [
  { name: 'value', description: 'UInt64', accepts: (type) => type === 'UInt64' },
  constantUnsigned('epoch'),
  { name: 'time_zone', description: 'String', accepts: (type) => type === 'String' },
];

const epochOf = (args: readonly FunctionArgument[]): bigint => args[1] === undefined ? 0n : plainBigInt(args[1].value);

function snowflakeToTime(name: string, type: string, convert: (milliseconds: bigint) => unknown): ScalarFunction {
  return {
    name,
    arguments: [0, Infinity],
    result(args, context) {
      checkArguments(args, SNOWFLAKE_RULES, 1, context);
      return args[2] === undefined ? type as DataType : withZone(type, timeZoneArgument(args[2]));
    },
    prepare(args) {
      const epoch = epochOf(args);
      return ([value]) => convert((plainBigInt(value) >> SNOWFLAKE_TIME_SHIFT) + epoch & LOW_64_BITS);
    },
  };
}

function timeToSnowflake(name: string, rule: ArgumentRule, reader: (type: string) => (value: unknown) => bigint): ScalarFunction {
  return {
    name,
    arguments: [0, Infinity],
    result(args, context) {
      checkArguments(args, [rule, constantUnsigned('epoch')], 1, context);
      return 'UInt64';
    },
    prepare(args) {
      const epoch = epochOf(args);
      const read = reader(args[0]!.type);
      return ([value]) => read(value) - epoch << SNOWFLAKE_TIME_SHIFT & LOW_64_BITS;
    },
  };
}

function millisecondReader(type: string): (value: unknown) => bigint {
  const scale = Number(/^DateTime64\((\d)/.exec(type)![1]);
  const factor = 10n ** BigInt(Math.abs(scale - 3));
  if (scale <= 3) return (value) => (value as bigint) * factor;
  // Rounds half away from zero.
  const half = factor / 2n;
  return (value) => ((value as bigint) + ((value as bigint) < 0n ? -half : half)) / factor;
}

/** Counts in Keeper, which this server does not have. */
const generateSerial: ScalarFunction = {
  name: 'generateSerialID',
  arguments: [0, Infinity],
  nulls: 'custom',
  volatile: true,
  result(args, context) {
    const series = { name: 'series_identifier', description: 'String', accepts: (type: string) => type === 'String' };
    checkArguments(args, [series, constantUnsigned('start_value')], 1, context);
    return 'UInt64';
  },
  prepare() {
    throw new ClickHouseError('NO_ELEMENTS_IN_CONFIG', 'There is no Zookeeper configuration in server config');
  },
};

export const ID_FUNCTIONS: readonly ScalarFunction[] = [
  uuidFunction('UUIDNumToString', 'FixedString(16)', '', (type) => type === 'FixedString(16)', 'String', uuidBytesToText),
  uuidFunction('UUIDStringToNum', `FixedString(${UUID_TEXT_LENGTH})`, 'first ',
    (type) => type === 'String' || type === `FixedString(${UUID_TEXT_LENGTH})`, 'FixedString(16)', uuidTextToBytes),
  uuidFunction('UUIDToNum', 'UUID', 'first ', (type) => type === 'UUID', 'FixedString(16)', uuidToBytes),
  uuidToDateTime,
  ulidToDateTime,
  generateUlid,
  generateUuid,
  dateTimeToUuid,
  generateSnowflake,
  snowflakeToTime('snowflakeIDToDateTime', 'DateTime', (milliseconds) => Number(milliseconds / 1000n & 0xffff_ffffn)),
  snowflakeToTime('snowflakeIDToDateTime64', 'DateTime64(3)', (milliseconds) => BigInt.asIntN(64, milliseconds)),
  timeToSnowflake('dateTimeToSnowflakeID', DATE_TIME, () => (value) => BigInt(plainNumber(value)) * 1000n),
  timeToSnowflake('dateTime64ToSnowflakeID',
    { name: 'value', description: 'DateTime64', accepts: (type) => type.startsWith('DateTime64(') }, millisecondReader),
  generateSerial,
];
