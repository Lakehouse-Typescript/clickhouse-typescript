import { ClickHouseError } from '../error-definitions.js';
import { decodeByteString } from '../storage/byte-string.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

const maxFieldSize = 1_000_000;
const plans = new Map<string, readonly Buffer[]>();

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringPrintfFunctionType(
  types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (hasParameters || types.length === 0) throw new Error('printf expects a format string');
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  if (scalar(known[0]!) !== 'String') throw new Error('printf expects a String format');
  for (const type of known.slice(1)) {
    const nested = scalar(type);
    if (nested !== 'String' && !isFixedStringDataType(nested) &&
        !/^(?:Bool|U?Int(?:8|16|32|64)|Float(?:32|64))$/.test(nested)) {
      throw new Error(`printf does not support ${type}`);
    }
  }
  let result: DataType = known.some((type) => isNullableDataType(element(type))) ? 'Nullable(String)' : 'String';
  const variable = known.filter((_type, index) => !constants[index]);
  if (known.some(isLowCardinalityDataType) && variable.length <= 1 && variable.every(isLowCardinalityDataType)) {
    result = `LowCardinality(${result})`;
  }
  return result;
}

function segments(pattern: Buffer): readonly Buffer[] {
  const key = pattern.length <= 4096 ? pattern.toString('hex') : undefined;
  if (key !== undefined) {
    const cached = plans.get(key);
    if (cached !== undefined) return cached;
  }
  const result: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < pattern.length; index++) {
    if (pattern[index] !== 37) continue;
    if (pattern[index + 1] === 37) { index++; continue; }
    if (index > start) result.push(pattern.subarray(start, index));
    start = index;
  }
  if (start < pattern.length) result.push(pattern.subarray(start));
  if (key !== undefined) {
    if (plans.size >= 256) plans.delete(plans.keys().next().value!);
    plans.set(key, result);
  }
  return result;
}

function unescapePercent(bytes: Buffer): Buffer {
  if (bytes.indexOf(37) < 0) return bytes;
  const result = Buffer.allocUnsafe(bytes.length);
  let size = 0;
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index]!;
    result[size++] = byte;
    if (byte === 37 && bytes[index + 1] === 37) index++;
  }
  return result.subarray(0, size);
}

function codePointWidth(code: number): number {
  return 1 + Number(code >= 0x1100 && (code <= 0x115f || code === 0x2329 || code === 0x232a ||
    code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f || code >= 0xac00 && code <= 0xd7a3 ||
    code >= 0xf900 && code <= 0xfaff || code >= 0xfe10 && code <= 0xfe19 ||
    code >= 0xfe30 && code <= 0xfe6f || code >= 0xff00 && code <= 0xff60 ||
    code >= 0xffe0 && code <= 0xffe6 || code >= 0x20000 && code <= 0x2fffd ||
    code >= 0x30000 && code <= 0x3fffd || code >= 0x1f300 && code <= 0x1f64f ||
    code >= 0x1f900 && code <= 0x1f9ff));
}

function stringWidth(bytes: Buffer, limit: number): { size: number; width: number } {
  let size = 0;
  let width = 0;
  while (size < bytes.length) {
    const first = bytes[size]!;
    let length = first < 0x80 ? 1 : first >= 0xc2 && first < 0xe0 ? 2 :
      first >= 0xe0 && first < 0xf0 ? 3 : first >= 0xf0 && first < 0xf5 ? 4 : 1;
    let code = first & (length === 1 ? 0x7f : length === 2 ? 0x1f : length === 3 ? 0x0f : 0x07);
    if (size + length > bytes.length) length = 1;
    for (let offset = 1; offset < length; offset++) {
      const next = bytes[size + offset]!;
      if ((next & 0xc0) !== 0x80) { length = 1; break; }
      code = (code << 6) | (next & 0x3f);
    }
    if (length === 3 && (code < 0x800 || code >= 0xd800 && code <= 0xdfff) ||
        length === 4 && (code < 0x10000 || code > 0x10ffff)) length = 1;
    const nextWidth = codePointWidth(length === 1 && first >= 0x80 ? 0xffffffff : code);
    if (width + nextWidth > limit) break;
    width += nextWidth;
    size += length;
  }
  return { size, width };
}

function paddedText(value: Buffer, width: number, precision: number | undefined, left: boolean): Buffer {
  if (width === 0 && precision === undefined) return value;
  const measured = stringWidth(value, precision ?? Infinity);
  const padding = Buffer.alloc(Math.max(0, width - measured.width), 32);
  const text = value.subarray(0, measured.size);
  return left ? Buffer.concat([text, padding]) : Buffer.concat([padding, text]);
}

function roundRatio(numerator: bigint, denominator: bigint, scale: number): bigint {
  if (scale >= 0) numerator *= 10n ** BigInt(scale);
  else denominator *= 10n ** BigInt(-scale);
  let value = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder * 2n > denominator || remainder * 2n === denominator && value % 2n !== 0n) value++;
  return value;
}

function decimalExponent(numerator: bigint, denominator: bigint, value: number): number {
  if (numerator === 0n) return 0;
  let exponent = Math.floor(Math.log10(value));
  const compare = (power: number): number => {
    const left = power < 0 ? numerator * 10n ** BigInt(-power) : numerator;
    const right = power > 0 ? denominator * 10n ** BigInt(power) : denominator;
    return left < right ? -1 : left > right ? 1 : 0;
  };
  while (compare(exponent) < 0) exponent--;
  while (compare(exponent + 1) >= 0) exponent++;
  return exponent;
}

function significantDigits(numerator: bigint, denominator: bigint, exponent: number, precision: number):
    { digits: string; exponent: number } {
  const computed = Math.min(precision, 1500);
  let rounded = roundRatio(numerator, denominator, computed - 1 - exponent);
  let digits = rounded.toString().padStart(computed, '0');
  if (digits.length > computed) {
    rounded /= 10n;
    digits = rounded.toString().padStart(computed, '0');
    exponent++;
  }
  return { digits: digits.padEnd(precision, '0'), exponent };
}

function exponentText(exponent: number, upper: boolean): string {
  return (upper ? 'E' : 'e') + (exponent < 0 ? '-' : '+') + String(Math.abs(exponent)).padStart(2, '0');
}

function decimalFloat(value: number, bits: bigint, kind: string, precision: number | undefined, alternate: boolean): string {
  const exponentBits = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & 0x000f_ffff_ffff_ffffn;
  const mantissa = fraction | (exponentBits === 0 ? 0n : 0x0010_0000_0000_0000n);
  const shift = exponentBits === 0 ? -1074 : exponentBits - 1075;
  const numerator = mantissa << BigInt(Math.max(0, shift));
  const denominator = 1n << BigInt(Math.max(0, -shift));
  const upper = kind === kind.toUpperCase();
  const lower = kind.toLowerCase();
  if (lower === 'a') {
    const exponent = exponentBits === 0 ? -1022 : exponentBits - 1023;
    const count = precision === undefined ? 13 : precision;
    const computed = Math.min(count, 13);
    const shiftBits = 52 - computed * 4;
    let rounded = mantissa >> BigInt(shiftBits);
    if (shiftBits > 0) {
      const rest = mantissa & ((1n << BigInt(shiftBits)) - 1n);
      const halfway = 1n << BigInt(shiftBits - 1);
      if (rest >= halfway) rounded++;
    }
    const hex = rounded.toString(16).padStart(computed + 1, '0');
    let fractionHex = hex.slice(1).padEnd(count, '0');
    if (precision === undefined) fractionHex = fractionHex.replace(/0+$/, '');
    const result = '0x' + hex[0] + (fractionHex.length > 0 || alternate ? '.' + fractionHex : '') +
      'p' + (exponent < 0 ? '-' : '+') + Math.abs(exponent);
    return upper ? result.toUpperCase() : result;
  }
  const digitsCount = precision ?? 6;
  if (lower === 'f') {
    const computed = Math.min(digitsCount, 1074);
    const digits = roundRatio(numerator, denominator, computed).toString().padStart(computed + 1, '0');
    const split = digits.length - computed;
    return digits.slice(0, split) + (digitsCount > 0 || alternate ? '.' : '') +
      digits.slice(split).padEnd(digitsCount, '0');
  }
  const count = lower === 'e' ? digitsCount + 1 : Math.max(1, digitsCount);
  const initialExponent = decimalExponent(numerator, denominator, value);
  const { digits, exponent } = significantDigits(numerator, denominator, initialExponent, count);
  if (lower === 'e' || exponent < -4 || exponent >= count) {
    let tail = digits.slice(1);
    if (lower === 'g' && !alternate) tail = tail.replace(/0+$/, '');
    return digits[0] + (tail.length > 0 || alternate ? '.' + tail : '') + exponentText(exponent, upper);
  }
  const split = exponent + 1;
  let whole: string;
  let tail: string;
  if (split <= 0) { whole = '0'; tail = '0'.repeat(-split) + digits; }
  else { whole = digits.slice(0, split).padEnd(split, '0'); tail = digits.slice(split); }
  if (!alternate) tail = tail.replace(/0+$/, '');
  return whole + (tail.length > 0 || alternate ? '.' + tail : '');
}

type Spec = {
  left: boolean; zero: boolean; sign: '' | '+' | ' '; alternate: boolean;
  width: number; precision: number | undefined; length: string; kind: string; end: number;
};

function parseSpec(segment: Buffer): Spec {
  let index = 1;
  let left = false, zero = false, alternate = false;
  let sign: '' | '+' | ' ' = '';
  let width = 0;
  const digit = (byte: number | undefined): boolean => byte !== undefined && byte >= 48 && byte <= 57;
  const number = (): number => {
    let result = 0;
    while (digit(segment[index])) {
      result = result * 10 + segment[index++]! - 48;
      if (result > maxFieldSize) throw new Error('printf field is too large');
    }
    return result;
  };
  let headerWidth = false;
  if (digit(segment[index])) {
    const first = segment[index];
    const value = number();
    if (segment[index] === 36) {
      index++;
      if (value !== 1) throw new Error('printf argument not found');
    } else {
      zero = first === 48;
      if (value !== 0) { width = value; headerWidth = true; }
    }
  }
  if (!headerWidth) {
    for (;;) {
      const byte = segment[index];
      if (byte === 45) left = true;
      else if (byte === 43) sign = '+';
      else if (byte === 32) { if (sign !== '+') sign = ' '; }
      else if (byte === 48) zero = true;
      else if (byte === 35) alternate = true;
      else break;
      index++;
    }
    if (digit(segment[index])) width = number();
    else if (segment[index] === 42) throw new Error('printf argument not found');
  }
  let precision: number | undefined;
  if (segment[index] === 46) {
    index++;
    if (segment[index] === 42) throw new Error('printf argument not found');
    precision = digit(segment[index]) ? number() : 0;
  }
  let length = '';
  const modifier = String.fromCharCode(segment[index] ?? 0);
  if ('hljztL'.includes(modifier) && modifier !== '\0') {
    length = modifier;
    index++;
    if ((modifier === 'h' || modifier === 'l') && segment[index] === modifier.charCodeAt(0)) {
      length += modifier;
      index++;
    }
  }
  if (index >= segment.length) throw new Error('Invalid printf format string');
  const kind = String.fromCharCode(segment[index++]!);
  if (!'diuxXocsfFeEgGaA'.includes(kind)) throw new Error('Invalid printf format specifier');
  return { left, zero, sign, alternate, width, precision, length, kind, end: index };
}

function numericPadding(sign: string, prefix: string, digits: string, spec: Spec, integral: boolean, finite = true): Buffer {
  const size = sign.length + prefix.length + digits.length;
  const count = Math.max(0, spec.width - size);
  if (spec.left) return Buffer.from(sign + prefix + digits + ' '.repeat(count));
  if (spec.zero && finite && !(integral && spec.precision !== undefined)) {
    return Buffer.from(sign + prefix + '0'.repeat(count) + digits);
  }
  return Buffer.from(' '.repeat(count) + sign + prefix + digits);
}

function formatInteger(value: unknown, type: DataType, spec: Spec): Buffer {
  let integer = typeof value === 'boolean' ? BigInt(Number(value)) : BigInt(value as number | bigint);
  const originalIsZero = integer === 0n;
  const signed = spec.kind === 'd' || spec.kind === 'i';
  if (spec.length !== 'L') {
    const bits = spec.length === 'hh' ? 8 : spec.length === 'h' ? 16 : 64;
    integer = signed ? BigInt.asIntN(bits, integer) : BigInt.asUintN(bits, integer);
  } else if (/^U?Int/.test(type) && type.startsWith('UInt')) integer = BigInt.asUintN(64, integer);
  if (spec.kind === 'c') {
    const byte = Buffer.from([Number(BigInt.asUintN(8, integer))]);
    return paddedText(byte, spec.width, undefined, spec.left);
  }
  if (!'diuxXo'.includes(spec.kind)) throw new Error('Invalid printf format specifier');
  const negative = integer < 0n;
  const sign = negative ? '-' : spec.sign;
  const magnitude = negative ? -integer : integer;
  const base = spec.kind === 'x' || spec.kind === 'X' ? 16 : spec.kind === 'o' ? 8 : 10;
  let digits = magnitude.toString(base);
  if (spec.kind === 'X') digits = digits.toUpperCase();
  if (spec.precision !== undefined) digits = digits.padStart(spec.precision, '0');
  let prefix = '';
  if (spec.alternate && !originalIsZero) {
    if (base === 16) prefix = spec.kind === 'X' ? '0X' : '0x';
    else if (base === 8 && !digits.startsWith('0')) prefix = '0';
  }
  return numericPadding(sign, prefix, digits, spec, true);
}

const floatBits = Buffer.allocUnsafe(8);

function formatFloat(value: number, spec: Spec): Buffer {
  if (!'fFeEgGaA'.includes(spec.kind)) throw new Error('Invalid printf format specifier');
  floatBits.writeDoubleLE(value);
  const bits = floatBits.readBigUInt64LE();
  const negative = (bits >> 63n) !== 0n;
  const sign = negative ? '-' : spec.sign;
  if (!Number.isFinite(value)) {
    let text = Number.isNaN(value) ? 'nan' : 'inf';
    if (spec.kind === spec.kind.toUpperCase()) text = text.toUpperCase();
    return numericPadding(sign, '', text, spec, false, false);
  }
  const text = decimalFloat(Math.abs(value), bits, spec.kind, spec.precision, spec.alternate);
  return numericPadding(sign, '', text, spec, false);
}

function formatSegment(segment: Buffer, value: unknown, type: DataType): Buffer {
  const spec = parseSpec(segment);
  const nested = scalar(type);
  let output: Buffer;
  if (nested === 'String' || isFixedStringDataType(nested)) {
    if (spec.kind !== 's') throw new Error('Invalid printf format specifier');
    const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value as Uint8Array);
    output = paddedText(bytes, spec.width, spec.precision, spec.left);
  } else if (nested === 'Float32' || nested === 'Float64') {
    output = formatFloat(value as number, spec);
  } else {
    output = formatInteger(value, nested, spec);
  }
  return Buffer.concat([output, unescapePercent(segment.subarray(spec.end))]);
}

export function evaluateStringPrintf(values: readonly unknown[], types: readonly DataType[]): string | Buffer | null {
  if (values.includes(null)) return null;
  const value = values[0];
  const pattern = typeof value === 'string' ? Buffer.from(value, 'utf8') :
    value instanceof Uint8Array ? Buffer.from(value) : undefined;
  if (pattern === undefined) throw new Error('printf expects a String format');
  const parts = segments(pattern);
  const leadingLiteral = parts.length > 0 && (parts[0]![0] !== 37 || parts[0]![1] === 37);
  const firstSpecifier = leadingLiteral ? 1 : 0;
  if (parts.length === 0 || parts.length - firstSpecifier !== values.length - 1) {
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
      `Number of arguments for function printf doesn't match: passed ${values.length}, but format is ${pattern.toString('utf8')}`);
  }
  const result: Buffer[] = [];
  if (leadingLiteral) result.push(unescapePercent(parts[0]!));
  for (let index = firstSpecifier; index < parts.length; index++) {
    const argument = index - firstSpecifier + 1;
    result.push(formatSegment(parts[index]!, values[argument], types[argument]!));
  }
  return decodeByteString(Buffer.concat(result));
}
