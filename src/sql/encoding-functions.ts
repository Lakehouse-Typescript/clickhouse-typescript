import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { ClickHouseError } from '../error-definitions.js';
import { bfloat16Bits } from '../storage/bfloat16.js';
import { encodeAddressValue, formatAddressValue } from '../storage/address-types.js';
import { decodeByteString } from '../storage/byte-string.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import { nfkcCasefold } from '../storage/unicode-casefold.js';
import { removeUnicodeDiacritics, unicodeCaseFold } from '../storage/unicode-folding.js';
import { normalizeUnicode } from '../storage/unicode-normalization.js';
import {
  baseDataType, isDataType, isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType,
  type DataType,
} from '../storage/types.js';

const digests: Readonly<Record<string, readonly [string, number]>> = {
  md5: ['md5', 16], ripemd160: ['ripemd160', 20], sha1: ['sha1', 20], sha224: ['sha224', 28],
  sha256: ['sha256', 32], sha384: ['sha384', 48], sha512: ['sha512', 64],
};
const hexFunctions = new Set(['hex', 'to_hex', 'unhex', 'from_hex']);
const base64Functions = new Set(['base64encode', 'base64urlencode', 'base64decode', 'base64urldecode',
  'trybase64decode', 'trybase64urldecode']);
const normalizationForms: Readonly<Record<string, 'NFC' | 'NFD' | 'NFKC' | 'NFKD'>> = {
  normalizeutf8nfc: 'NFC', normalizeutf8nfd: 'NFD', normalizeutf8nfkc: 'NFKC', normalizeutf8nfkd: 'NFKD',
};
const foldingFunctions = new Set(['casefoldutf8', 'removediacriticsutf8', 'removeaccentsutf8']);

export function isEncodingFunction(name: string): boolean {
  return hexFunctions.has(name) || base64Functions.has(name) || foldingFunctions.has(name) || name === 'normalizeutf8nfkccasefold' ||
    Object.hasOwn(normalizationForms, name) ||
    Object.prototype.hasOwnProperty.call(digests, name);
}

export function encodingFunctionType(
  name: string, type: DataType | undefined, isNullLiteral: boolean, argumentCount: number, hasParameters: boolean,
): DataType | undefined {
  if (!isEncodingFunction(name)) return undefined;
  if (argumentCount !== 1 || hasParameters) throw new Error(`${name} expects one argument`);
  if (isNullLiteral) return 'Nullable(Nothing)';
  if (type === undefined) return undefined;
  const lowCardinality = isLowCardinalityDataType(type);
  const element = lowCardinality ? lowCardinalityElementDataType(type) : type;
  const nullable = isNullableDataType(element);
  const base = baseDataType(element);
  if (base === 'Nothing') return 'Nullable(Nothing)';
  const digest = Object.prototype.hasOwnProperty.call(digests, name) ? digests[name] : undefined;
  const unhex = name === 'unhex' || name === 'from_hex';
  const string = base === 'String' || isFixedStringDataType(base);
  const numeric = /^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64)|BFloat16|Bool|Date|DateTime|UUID|IPv4|IPv6)$/.test(base) ||
    decimalTypeInfo(element) !== undefined;
  const normalize = Object.hasOwn(normalizationForms, name) || name === 'normalizeutf8nfkccasefold' || foldingFunctions.has(name);
  const acceptsOnlyStrings = digest !== undefined || unhex || base64Functions.has(name) || normalize;
  const aggregateState = base === 'AggregateFunction' && (name === 'hex' || name === 'to_hex');
  if (normalize && isFixedStringDataType(base)) throw new Error(`${name} cannot process FixedString`);
  const accepted = string || digest !== undefined && base === 'IPv6' || !acceptsOnlyStrings && numeric;
  if (!aggregateState && !accepted) {
    throw new Error(`${name} cannot process ${type}`);
  }
  let result = digest === undefined ? 'String' : `FixedString(${digest[1]})`;
  if (nullable) result = `Nullable(${result})`;
  if (lowCardinality) result = `LowCardinality(${result})`;
  if (!isDataType(result)) throw new Error(`${name} cannot return ${result}`);
  return result;
}

export function evaluateEncodingFunction(name: string, value: unknown, type: DataType | undefined): unknown {
  if (value === null) return null;
  if (type === undefined) throw new Error(`${name} cannot infer the argument type`);
  const base = baseDataType(type);
  const digest = Object.prototype.hasOwnProperty.call(digests, name) ? digests[name] : undefined;
  if (digest !== undefined) {
    return createHash(digest[0]).update(base === 'IPv6' ? encodeAddressValue(base, value) : stringBytes(value)).digest();
  }
  if (base64Functions.has(name)) return base64Value(name, stringBytes(value));
  const form = normalizationForms[name];
  if (form !== undefined || name === 'normalizeutf8nfkccasefold' || foldingFunctions.has(name)) {
    const bytes = stringBytes(value);
    if (!isUtf8(bytes)) throw new Error(`${name} requires valid UTF-8`);
    const text = bytes.toString('utf8');
    if (name === 'casefoldutf8') return unicodeCaseFold(text);
    if (name === 'removediacriticsutf8' || name === 'removeaccentsutf8') return removeUnicodeDiacritics(text);
    return form === undefined ? nfkcCasefold(text) : normalizeUnicode(text, form);
  }
  if (name === 'unhex' || name === 'from_hex') return decodeHex(stringBytes(value));
  if (base === 'AggregateFunction' && value instanceof Uint8Array) return Buffer.from(value).toString('hex').toUpperCase();
  if (base === 'String' || isFixedStringDataType(base)) return stringBytes(value).toString('hex').toUpperCase();
  if (base === 'UUID') return formatAddressValue(base, value).replaceAll('-', '').toUpperCase();
  if (base === 'IPv6') return encodeAddressValue(base, value).toString('hex').toUpperCase();
  if (base === 'IPv4') return integerHex(BigInt(value as bigint) & 0xffffffffn, 32);
  if (base === 'BFloat16') {
    const bytes = Buffer.allocUnsafe(2);
    bytes.writeUInt16LE(bfloat16Bits(Number(value)));
    return bytes.toString('hex').toUpperCase();
  }
  if (base === 'Float32' || base === 'Float64') {
    const bytes = Buffer.allocUnsafe(base === 'Float32' ? 4 : 8);
    if (base === 'Float32') bytes.writeFloatLE(Number(value));
    else bytes.writeDoubleLE(Number(value));
    return bytes.toString('hex').toUpperCase();
  }
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) {
    let integer = BigInt.asUintN(decimal.width, BigInt(value as bigint));
    const bytes = Buffer.allocUnsafe(decimal.width / 8);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Number(integer & 0xffn);
      integer >>= 8n;
    }
    return bytes.toString('hex').toUpperCase();
  }
  const width = /^(?:U?Int)(\d+)$/.exec(base)?.[1];
  return integerHex(BigInt(value as number | bigint | boolean), width === undefined ? base === 'Date' ? 16 : 32 : Number(width));
}

function base64Value(name: string, input: Buffer): string | Buffer {
  if (name === 'base64encode') return input.toString('base64');
  if (name === 'base64urlencode') return input.toString('base64url');
  const url = name.includes('url');
  const text = input.toString('latin1').replace(/[ \t\r\n\f]/g, '');
  const pattern = url ? /^[A-Za-z0-9+/_-]*={0,2}$/ : /^[A-Za-z0-9+/]*={0,2}$/;
  const body = text.replace(/=+$/, '');
  const padding = text.length - body.length;
  const needed = (4 - body.length % 4) % 4;
  const valid = pattern.test(text) && needed !== 3 && (url ? padding <= needed : padding === needed);
  if (!valid) {
    if (name.startsWith('try')) return '';
    throw new ClickHouseError('INCORRECT_DATA', `Invalid ${name} value (${input.toString('utf8')}), cannot be decoded`);
  }
  return decodeByteString(Buffer.from(body, 'base64'));
}

function stringBytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected a String value');
}

function integerHex(value: bigint, width: number): string {
  let hex = BigInt.asUintN(width, value).toString(16);
  if (hex.length % 2 !== 0) hex = '0' + hex;
  return hex.toUpperCase();
}

function decodeHex(input: Buffer): string | Buffer {
  const output = Buffer.allocUnsafe(Math.ceil(input.length / 2));
  let source = 0;
  let target = 0;
  if (input.length % 2 !== 0) output[target++] = hexDigit(input[source++]) ?? 0xff;
  while (source < input.length) {
    const high = hexDigit(input[source++]);
    const low = hexDigit(input[source++]);
    output[target++] = high === undefined || low === undefined ? 0xff : high * 16 + low;
  }
  return decodeByteString(output);
}

function hexDigit(byte: number | undefined): number | undefined {
  if (byte === undefined) return undefined;
  if (byte >= 48 && byte <= 57) return byte - 48;
  if (byte >= 65 && byte <= 70) return byte - 55;
  if (byte >= 97 && byte <= 102) return byte - 87;
  return undefined;
}
