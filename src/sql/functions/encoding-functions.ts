import { ClickHouseError } from '../../error-definitions.js';
import { decodeBase32, decodeBase58, decodeBech32, encodeBase32, encodeBase58, encodeBech32 } from '../../storage/base-encodings.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import type { DataType } from '../../storage/types.js';
import { evaluateEncodingFunction } from '../encoding-functions.js';
import { checkArguments, illegalArgument, isNativeUnsigned, type ArgumentRule } from './argument-checks.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import {
  bytesOf, integerType, isFloat, isNativeNumber, isStringLike, plainBigInt, plainNumber, stringFromBytes, textOf,
} from './support.js';

const TEXT_ARGUMENT: ArgumentRule = { name: 'arg', description: 'String or FixedString', accepts: isStringLike };

/** Applies `function_base58_max_input_size`, because the time for base58 grows with the square of the length. */
function isTooLongForBase58(size: number, context: FunctionContext): boolean {
  const maximum = Number(context.setting('function_base58_max_input_size') ?? 10_000);
  return maximum > 0 && size > maximum;
}

function checkBase58Size(size: number, context: FunctionContext): void {
  if (isTooLongForBase58(size, context)) {
    throw new ClickHouseError('TOO_LARGE_STRING_SIZE', `Too large input for function ${context.name}: ${size} bytes, ` +
      `maximum is ${String(context.setting('function_base58_max_input_size') ?? 10_000)} bytes`);
  }
}

function baseEncoder(name: string, encode: (data: Uint8Array) => string): ScalarFunction {
  return {
    name,
    arguments: 1,
    result(args, context) {
      checkArguments(args, [TEXT_ARGUMENT], 1, context);
      return 'String';
    },
    prepare: (_args, context) => ([value]) => {
      const data = bytesOf(value);
      if (name === 'base58Encode') checkBase58Size(data.length, context);
      return encode(data);
    },
  };
}

/** The `try` form returns an empty string for text that cannot be decoded. */
function baseDecoder(name: string, decode: (text: Uint8Array) => Buffer | undefined, sized: boolean): ScalarFunction {
  const rules: ArgumentRule[] = [TEXT_ARGUMENT];
  if (sized) rules.push({ name: 'expected_size', description: 'Native unsigned integer', accepts: isNativeUnsigned });
  return {
    name,
    arguments: sized ? [0, Infinity] : 1,
    result(args, context) {
      checkArguments(args, rules, 1, context);
      if (args[1]?.constant === false) {
        throw new ClickHouseError('ILLEGAL_COLUMN', `Argument at index 1 for function ${context.name} must be constant`);
      }
      return 'String';
    },
    prepare(args, context) {
      const size = args.length > 1 ? plainNumber(args[1]!.value) : 0;
      return ([value]) => {
        const text = bytesOf(value);
        if (name === 'base58Decode') checkBase58Size(text.length, context);
        else if (name === 'tryBase58Decode' && isTooLongForBase58(text.length, context)) return '';
        const data = decode(text);
        if (data !== undefined && (size === 0 || data.length === size)) return stringFromBytes(data);
        if (name.startsWith('try')) return '';
        throw new ClickHouseError('INCORRECT_DATA', `Invalid ${context.name} value (${textOf(value)}), cannot be decoded`);
      };
    },
  };
}

function illegalPosition(argument: FunctionArgument, position: number, context: FunctionContext, expected: string): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Illegal type ${argument.declaredType} of argument ${position} of function ${context.name}, expected ${expected}`);
}

const MAXIMUM_WITNESS_VERSION = 16;

const bech32Encode: ScalarFunction = {
  name: 'bech32Encode',
  arguments: [0, Infinity],
  result(args, context) {
    if (args.length < 2) {
      throw new ClickHouseError('TOO_FEW_ARGUMENTS_FOR_FUNCTION',
        `At least two string arguments (human_readable_part, data) are required for function ${context.name}`);
    }
    if (args.length > 3) {
      throw new ClickHouseError('TOO_MANY_ARGUMENTS_FOR_FUNCTION', 'A maximum of 3 arguments (human_readable_part, data, ' +
        `witness_version | 'bech32' | 'bech32m') are allowed for function ${context.name}`);
    }
    for (let index = 0; index < 2; index += 1) {
      if (!isStringLike(args[index]!.type)) throw illegalPosition(args[index]!, index + 1, context, 'String or FixedString');
    }
    const variant = args[2];
    if (variant !== undefined && variant.type !== 'String' && !isNativeUnsigned(variant.type)) {
      throw illegalPosition(variant, 3, context, "unsigned integer (witness version) or String ('bech32'/'bech32m')");
    }
    return 'String';
  },
  prepare(args, context) {
    const padded = args[0]!.type !== 'String';
    const named = args[2]?.type === 'String';
    return ([prefixValue, data, option]) => {
      let prefix = bytesOf(prefixValue);
      if (padded && prefix.includes(0)) prefix = prefix.subarray(0, prefix.indexOf(0));
      let address: Buffer | undefined;
      if (named) {
        const variant = textOf(option);
        if (variant !== 'bech32' && variant !== 'bech32m') {
          throw new ClickHouseError('BAD_ARGUMENTS',
            `Invalid encoding variant '${variant}' for function ${context.name}, expected 'bech32' or 'bech32m'`);
        }
        address = encodeBech32(prefix, bytesOf(data), variant, undefined);
      } else {
        const version = option === undefined ? 1 : plainNumber(option);
        if (version > MAXIMUM_WITNESS_VERSION) {
          throw new ClickHouseError('BAD_ARGUMENTS', `Invalid witness version ${String(option)} for function ${context.name}, ` +
            `expected value in range [0, ${MAXIMUM_WITNESS_VERSION}]`);
        }
        address = encodeBech32(prefix, bytesOf(data), version === 0 ? 'bech32' : 'bech32m', version);
      }
      return address === undefined ? '' : stringFromBytes(address);
    };
  },
};

const bech32Decode: ScalarFunction = {
  name: 'bech32Decode',
  arguments: [0, Infinity],
  result(args, context) {
    if (args.length === 0) {
      throw new ClickHouseError('TOO_FEW_ARGUMENTS_FOR_FUNCTION',
        `At least one string argument (address) is required for function ${context.name}`);
    }
    if (args.length > 2) {
      throw new ClickHouseError('TOO_MANY_ARGUMENTS_FOR_FUNCTION',
        `A maximum of 2 arguments (address[, 'raw']) are allowed for function ${context.name}`);
    }
    if (!isStringLike(args[0]!.type)) throw illegalArgument(args[0]!, context);
    if (args.length > 1 && args[1]!.type !== 'String') throw illegalPosition(args[1]!, 2, context, "String ('raw')");
    return 'Tuple(String, String)' as DataType;
  },
  prepare(args, context) {
    const padded = args[0]!.type !== 'String';
    return ([value, mode]) => {
      if (mode !== undefined && mode !== 'raw') {
        throw new ClickHouseError('BAD_ARGUMENTS',
          `Invalid mode '${textOf(mode)}' for function ${context.name}, expected 'raw'`);
      }
      let address = bytesOf(value);
      if (padded && address.includes(0)) address = address.subarray(0, address.indexOf(0));
      const decoded = decodeBech32(address, mode === 'raw');
      return decoded === undefined ? ['', ''] : [stringFromBytes(decoded.prefix), stringFromBytes(decoded.data)];
    };
  },
};

const BYTE_BITS = Array.from({ length: 256 }, (_, byte) => byte.toString(2).padStart(8, '0'));
const BINARY_TYPES = /^(?:Date|DateTime(?:\(.*\))?|UUID|IPv4|IPv6)$/;

function bitText(data: Uint8Array): string {
  let text = '';
  for (const byte of data) text += BYTE_BITS[byte]!;
  return text;
}

const bin: ScalarFunction = {
  name: 'bin',
  arguments: 1,
  result(args, context) {
    const { type } = args[0]!;
    if (type.startsWith('DateTime64')) {
      throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal column DateTime64 of argument of function ${context.name}`);
    }
    if (!isStringLike(type) && integerType(type) === undefined && !isFloat(type) && decimalTypeInfo(type) === undefined &&
        !BINARY_TYPES.test(type)) throw illegalArgument(args[0]!, context);
    return 'String';
  },
  prepare(args) {
    const { type } = args[0]!;
    if (isStringLike(type)) return ([value]) => bitText(bytesOf(value));
    const bits = integerType(type)?.bits;
    if (bits !== undefined || type === 'Date' || type.startsWith('DateTime')) {
      // Numbers print from the most significant byte, without leading zero bytes.
      return ([value]) => {
        const unsigned = bits !== undefined && bits > 32 ? BigInt.asUintN(bits, plainBigInt(value)) :
          bits === undefined || bits === 32 ? plainNumber(value) >>> 0 : plainNumber(value) & (1 << bits) - 1;
        const text = unsigned.toString(2);
        return text.padStart(Math.ceil(text.length / 8) * 8, '0');
      };
    }
    return ([value]) => bitText(Buffer.from(evaluateEncodingFunction('hex', value, type) as string, 'hex'));
  },
};

const unbin: ScalarFunction = {
  name: 'unbin',
  arguments: 1,
  result(args, context) {
    if (!isStringLike(args[0]!.type)) throw illegalArgument(args[0]!, context);
    return 'String';
  },
  // Every character other than `0` counts as a one, like in ClickHouse.
  prepare: () => ([value]) => {
    const text = bytesOf(value);
    const data = Buffer.allocUnsafe(Math.ceil(text.length / 8));
    let byte = 0;
    for (let index = 0; index < text.length; index += 1) {
      byte = byte << 1 & 0xff | (text[index] === 0x30 ? 0 : 1);
      const rest = text.length - index - 1;
      if (rest % 8 !== 0) continue;
      data[data.length - 1 - rest / 8] = byte;
      byte = 0;
    }
    return stringFromBytes(data);
  },
};

const MAXIMUM_UINT64 = (1n << 64n) - 1n;

/** Reads digits like strtoull: stops at the first other character and saturates at the largest UInt64. */
function parseInBase(text: Uint8Array, base: number): bigint {
  let index = 0;
  while (index < text.length && (text[index] === 0x20 || text[index]! >= 9 && text[index]! <= 13)) index += 1;
  const negative = text[index] === 0x2d;
  if (negative || text[index] === 0x2b) index += 1;
  let small = 0;
  let value: bigint | undefined;
  for (; index < text.length; index += 1) {
    const byte = text[index]!;
    const letter = byte | 0x20;
    const digit = byte >= 0x30 && byte <= 0x39 ? byte - 0x30 : letter >= 0x61 && letter <= 0x7a ? letter - 0x57 : 36;
    if (digit >= base) break;
    if (value !== undefined) {
      value = value * BigInt(base) + BigInt(digit);
      if (value > MAXIMUM_UINT64) {
        value = MAXIMUM_UINT64;
        break;
      }
    } else if (small > 2 ** 46) value = BigInt(small) * BigInt(base) + BigInt(digit);
    else small = small * base + digit;
  }
  value ??= BigInt(small);
  return negative ? BigInt.asUintN(64, -value) : value;
}

const isBase = (type: DataType): boolean => (integerType(type)?.bits ?? 256) <= 64;

const CONV_RULES: readonly ArgumentRule[] = [
  { name: 'number', description: 'String, FixedString or Number', accepts: (type) => isStringLike(type) || isNativeNumber(type) },
  { name: 'from_base', description: 'Integer', accepts: isBase },
  { name: 'to_base', description: 'Integer', accepts: isBase },
];

const conv: ScalarFunction = {
  name: 'conv',
  arguments: 3,
  result(args, context) {
    checkArguments(args, CONV_RULES, 3, context);
    return 'String';
  },
  prepare(args, context) {
    const { type } = args[0]!;
    const fixed = type !== 'String' && isStringLike(type);
    return ([number, from, to]) => {
      const source = Number(from);
      const target = Number(to);
      if (source < 2 || source > 36 || target < 2 || target > 36) {
        throw new ClickHouseError('BAD_ARGUMENTS', 'Base is less than 2 or greater than 36 which is not supported');
      }
      const text = isStringLike(type) ? bytesOf(number) : bytesOf(context.text(number, type));
      if (text.length === 0 || fixed && text.every((byte) => byte === 0)) {
        throw new ClickHouseError('BAD_ARGUMENTS', 'Number for conversion is empty');
      }
      return parseInBase(text, source).toString(target).toUpperCase();
    };
  },
};

function requireInteger(argument: FunctionArgument, context: FunctionContext): number {
  const layout = integerType(argument.type);
  if (layout === undefined) throw illegalArgument(argument, context);
  return layout.bits;
}

const byteSwap: ScalarFunction = {
  name: 'byteSwap',
  arguments: 1,
  result(args, context) {
    const { type } = args[0]!;
    if (type === 'Float32' || type === 'Float64') {
      throw new ClickHouseError('NOT_IMPLEMENTED',
        `byteSwap is not implemented for ${type === 'Float32' ? 'float' : 'double'} datatype`);
    }
    requireInteger(args[0]!, context);
    return type === 'Bool' ? 'UInt8' : type;
  },
  prepare(args) {
    const { bits, signed } = integerType(args[0]!.type)!;
    if (bits === 8) return ([value]) => plainNumber(value);
    const data = Buffer.alloc(bits / 8);
    if (bits <= 32) {
      return ([value]) => {
        data.writeUIntLE(bits === 32 ? plainNumber(value) >>> 0 : plainNumber(value) & 0xffff, 0, bits / 8);
        return signed ? data.readIntBE(0, bits / 8) : data.readUIntBE(0, bits / 8);
      };
    }
    return ([value]) => {
      let rest = BigInt.asUintN(bits, plainBigInt(value));
      let swapped = 0n;
      for (let word = 0; word < bits / 64; word += 1) {
        data.writeBigUInt64LE(BigInt.asUintN(64, rest), 0);
        swapped = swapped << 64n | data.readBigUInt64BE(0);
        rest >>= 64n;
      }
      return signed ? BigInt.asIntN(bits, swapped) : swapped;
    };
  },
};

/** The powers of two that add up to a number. The highest one is negative for signed types. */
function powersOfTwo(type: DataType): (value: unknown) => (number | bigint)[] {
  const { bits, signed } = integerType(type)!;
  if (bits <= 32) {
    const powers = Array.from({ length: bits }, (_, bit) => signed && bit === bits - 1 ? -(2 ** bit) : 2 ** bit);
    return (value) => {
      const number = plainNumber(value);
      return powers.filter((_, bit) => number >>> bit & 1);
    };
  }
  const powers = Array.from({ length: bits }, (_, bit) => signed && bit === bits - 1 ? -(1n << BigInt(bit)) : 1n << BigInt(bit));
  return (value) => {
    const digits = BigInt.asUintN(bits, plainBigInt(value)).toString(2);
    const result: bigint[] = [];
    for (let bit = 0; bit < digits.length; bit += 1) {
      if (digits.charCodeAt(digits.length - 1 - bit) === 0x31) result.push(powers[bit]!);
    }
    return result;
  };
}

const bitmaskToArray: ScalarFunction = {
  name: 'bitmaskToArray',
  arguments: 1,
  result(args, context) {
    requireInteger(args[0]!, context);
    return `Array(${args[0]!.type})` as DataType;
  },
  prepare(args) {
    const split = powersOfTwo(args[0]!.type);
    if (args[0]!.type === 'Bool') return ([value]) => plainNumber(value) === 0 ? [] : [true];
    return ([value]) => split(value);
  },
};

const bitmaskToList: ScalarFunction = {
  name: 'bitmaskToList',
  arguments: 1,
  result(args) {
    if (integerType(args[0]!.type) === undefined) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Cannot format ${args[0]!.declaredType.replace(/\(.*/, '')} as bitmask string`);
    }
    return 'String';
  },
  prepare(args) {
    const split = powersOfTwo(args[0]!.type);
    return ([value]) => split(value).join(',');
  },
};

const toStringCutToZero: ScalarFunction = {
  name: 'toStringCutToZero',
  arguments: 1,
  result(args, context) {
    if (!isStringLike(args[0]!.type)) throw illegalArgument(args[0]!, context);
    return 'String';
  },
  prepare: () => ([value]) => {
    if (typeof value === 'string') {
      const end = value.indexOf('\0');
      return end < 0 ? value : value.slice(0, end);
    }
    const bytes = bytesOf(value);
    const end = bytes.indexOf(0);
    return stringFromBytes(end < 0 ? bytes : bytes.subarray(0, end));
  },
};

/** Flips each bit with the given probability. */
const fuzzBits: ScalarFunction = {
  name: 'fuzzBits',
  arguments: 2,
  volatile: true,
  result(args) {
    const [text, probability] = args as [FunctionArgument, FunctionArgument];
    if (!isStringLike(text.type)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'First argument of function fuzzBits must be String or FixedString');
    }
    if (!isFloat(probability.type) || !probability.constant) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'Second argument of function fuzzBits must be constant float');
    }
    return text.type;
  },
  prepare(args) {
    const probability = plainNumber(args[1]!.value);
    if (probability < 0 || probability > 1) {
      throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', 'Second argument of function fuzzBits must be from `0.0` to `1.0`');
    }
    return ([value]) => {
      const data = Buffer.from(bytesOf(value));
      for (let index = 0; index < data.length; index += 1) {
        let mask = 0;
        for (let bit = 0; bit < 8; bit += 1) if (Math.random() < probability) mask |= 1 << bit;
        data[index]! ^= mask;
      }
      return stringFromBytes(data);
    };
  },
};

// Three-valued logic for index conditions: bit 0 means "can be true", bit 1 means "can be false".

const swapBits = (mask: number): number => (mask & 1) << 1 | mask >>> 1 & 1;
const maskAnd = (left: number, right: number): number => left & right & 1 | (left | right) & 2;
const maskOr = (left: number, right: number): number => (left | right) & 1 | left & right & 2;

function maskFunction(name: string, count: number, evaluate: (left: number, right: number) => number): ScalarFunction {
  const wrapper = name === '__bitWrapperFunc';
  return {
    name,
    arguments: count,
    result(args, context) {
      if (!args.every(({ type }) => integerType(type) !== undefined || isFloat(type))) {
        if (count === 1) throw illegalArgument(args[0]!, context);
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal types ${args[0]!.declaredType} and ` +
          `${args[1]!.declaredType} of arguments of function ${context.name}`);
      }
      const accepted = args.every(({ type }) => wrapper ? !isFloat(type) : type === 'UInt8' || type === 'Bool');
      if (accepted) return 'UInt8';
      const expected = wrapper ? 'integer types are' : 'UInt8 type is';
      throw new ClickHouseError('BAD_ARGUMENTS', `It's a bug! Only ${expected} supported by ${context.name}`);
    },
    prepare(args) {
      if (wrapper && integerType(args[0]!.type)!.bits > 32) return ([value]) => plainBigInt(value) === 0n ? 2 : 1;
      return ([left, right]) => evaluate(plainNumber(left), right === undefined ? 0 : plainNumber(right));
    },
  };
}

export const ENCODING_FUNCTIONS: readonly ScalarFunction[] = [
  baseEncoder('base32Encode', encodeBase32),
  baseDecoder('base32Decode', decodeBase32, false),
  baseDecoder('tryBase32Decode', decodeBase32, false),
  baseEncoder('base58Encode', encodeBase58),
  baseDecoder('base58Decode', decodeBase58, true),
  baseDecoder('tryBase58Decode', decodeBase58, true),
  bech32Encode,
  bech32Decode,
  bin,
  unbin,
  conv,
  byteSwap,
  bitmaskToArray,
  bitmaskToList,
  toStringCutToZero,
  fuzzBits,
  maskFunction('__bitSwapLastTwo', 1, swapBits),
  maskFunction('__bitWrapperFunc', 1, (value) => value === 0 ? 2 : 1),
  maskFunction('__bitBoolMaskAnd', 2, maskAnd),
  maskFunction('__bitBoolMaskOr', 2, maskOr),
];
