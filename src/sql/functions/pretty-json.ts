import { ClickHouseError } from '../../error-definitions.js';
import { bytesOf, stringFromBytes } from './support.js';

/*
 * prettyPrintJSON reads and writes JSON with RapidJSON. Its parser has a fast conversion of floating point numbers that
 * is not always exact, and its writer uses the Grisu2 algorithm that is not always the shortest. This module follows
 * both algorithms from RapidJSON (MIT license) and from "Printing Floating-Point Numbers Quickly and Accurately with
 * Integers" by Florian Loitsch, so the digits are the same.
 */

const MASK_64 = (1n << 64n) - 1n;

interface FloatParts { readonly f: bigint; readonly e: number }

function multiply(left: FloatParts, right: FloatParts): FloatParts {
  return { f: (left.f * right.f + (1n << 63n)) >> 64n, e: left.e + right.e + 64 };
}

function normalize({ f, e }: FloatParts): FloatParts {
  const shift = 64 - f.toString(2).length;
  return { f: f << BigInt(shift), e: e - shift };
}

const cachedPowers = new Map<number, FloatParts>();
/** 10 to the power of `exponent`, rounded to 64 bits. */
function cachedPower(exponent: number): FloatParts {
  let power = cachedPowers.get(exponent);
  if (power === undefined) {
    // The value is scaled by 2^1300, so also the smallest power keeps enough bits.
    const scaled = exponent >= 0 ? 10n ** BigInt(exponent) << 1_300n : (1n << 1_300n) / 10n ** BigInt(-exponent);
    const extra = scaled.toString(2).length - 64;
    power = { f: (scaled + (1n << BigInt(extra - 1))) >> BigInt(extra), e: extra - 1_300 };
    cachedPowers.set(exponent, power);
  }
  return power;
}

/** The decimal digits of a positive number and the exponent of the last digit. */
function grisu2(value: number): { readonly digits: string; readonly exponent: number } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const biased = Number(bits >> 52n);
  const fraction = bits & ((1n << 52n) - 1n);
  const v: FloatParts = biased === 0 ? { f: fraction, e: -1_074 } : { f: fraction | (1n << 52n), e: biased - 1_075 };
  const upper = normalize({ f: (v.f << 1n) + 1n, e: v.e - 1 });
  const lower = v.f === 1n << 52n ? { f: (v.f << 2n) - 1n, e: v.e - 2 } : { f: (v.f << 1n) - 1n, e: v.e - 1 };
  const index = (Math.ceil((-61 - upper.e) * 0.30102999566398114 + 347) >> 3) + 1;
  const power = cachedPower(-348 + index * 8);
  const w = multiply(normalize(v), power);
  const high = multiply(upper, power);
  const low = multiply({ f: lower.f << BigInt(lower.e - upper.e), e: upper.e }, power);
  const top = high.f - 1n;
  let delta = top - (low.f + 1n);
  const distance = top - w.f;
  const shift = BigInt(-high.e);
  const one = 1n << shift;
  let integer = Number(top >> shift);
  let rest = top & (one - 1n);
  let exponent = 348 - index * 8;
  const digits: number[] = [];
  const round = (remainder: bigint, tenKappa: bigint, target: bigint): void => {
    let left = remainder;
    while (left < target && delta - left >= tenKappa &&
        (left + tenKappa < target || target - left > left + tenKappa - target)) {
      digits[digits.length - 1]! -= 1;
      left += tenKappa;
    }
  };
  for (let kappa = String(integer).length - 1; kappa >= 0; kappa -= 1) {
    const divisor = 10 ** kappa;
    const digit = Math.floor(integer / divisor);
    integer %= divisor;
    if (digit !== 0 || digits.length > 0) digits.push(digit);
    const remainder = (BigInt(integer) << shift) + rest;
    if (remainder <= delta) {
      exponent += kappa;
      round(remainder, BigInt(divisor) << shift, distance);
      return { digits: digits.join(''), exponent };
    }
  }
  for (let kappa = -1; ; kappa -= 1) {
    rest = rest * 10n & MASK_64;
    delta = delta * 10n & MASK_64;
    const digit = Number(rest >> shift);
    if (digit !== 0 || digits.length > 0) digits.push(digit);
    rest &= one - 1n;
    if (rest < delta) {
      exponent += kappa;
      round(rest, one, -kappa < 20 ? distance * 10n ** BigInt(-kappa) & MASK_64 : 0n);
      return { digits: digits.join(''), exponent };
    }
  }
}

function writeDouble(value: number): string {
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  const sign = value < 0 ? '-' : '';
  const { digits, exponent } = grisu2(Math.abs(value));
  const point = digits.length + exponent;
  if (exponent >= 0 && point <= 21) return `${sign}${digits}${'0'.repeat(exponent)}.0`;
  if (point > 0 && point <= 21) return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
  if (point > -6 && point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  return `${sign}${digits[0]!}${digits.length === 1 ? '' : `.${digits.slice(1)}`}e${point - 1}`;
}

function scale(value: number, exponent: number): number {
  if (exponent < -308) return 0;
  // A literal such as 1e23 is the nearest double, while 10 ** 23 can be off.
  return exponent >= 0 ? value * Number(`1e${exponent}`) : value / Number(`1e${-exponent}`);
}

const HEX = '0123456789ABCDEF';
const ESCAPES: Readonly<Record<number, number>> = {
  34: 34, 92: 92, 47: 47, 98: 8, 102: 12, 110: 10, 114: 13, 116: 9,
};
const SHORT_ESCAPES: Readonly<Record<number, string>> = { 8: 'b', 9: 't', 10: 'n', 12: 'f', 13: 'r', 34: '"', 92: '\\' };

function isDigit(byte: number | undefined): byte is number {
  return byte !== undefined && byte >= 48 && byte <= 57;
}

/** Reads one JSON text and writes it again, in one pass. The output is Latin-1 text that holds the UTF-8 bytes. */
class PrettyPrinter {
  private position = 0;
  private output = '';

  constructor(private readonly input: Buffer, private readonly indent: number, private readonly name: string) {}

  run(): string | Uint8Array {
    if (this.input.includes(0)) throw this.error('embedded NULL byte');
    this.skipSpace();
    if (this.position >= this.input.length) throw this.error('The document is empty');
    this.value(0);
    this.skipSpace();
    if (this.position < this.input.length) throw this.error('The document root must not be followed by other values');
    return stringFromBytes(Buffer.from(this.output, 'latin1'));
  }

  private error(reason: string): ClickHouseError {
    return new ClickHouseError('BAD_ARGUMENTS', `Invalid JSON string in function ${this.name}: ${reason}`);
  }

  private skipSpace(): void {
    for (;;) {
      const byte = this.input[this.position];
      if (byte !== 32 && byte !== 10 && byte !== 13 && byte !== 9) return;
      this.position += 1;
    }
  }

  private consume(byte: number): boolean {
    if (this.input[this.position] !== byte) return false;
    this.position += 1;
    return true;
  }

  private value(depth: number): void {
    switch (this.input[this.position]) {
      case 0x7b: this.container(depth, 0x7d); break;
      case 0x5b: this.container(depth, 0x5d); break;
      case 0x22: this.string(); break;
      case 0x6e: this.word('null'); break;
      case 0x74: this.word('true'); break;
      case 0x66: this.word('false'); break;
      default: this.number();
    }
  }

  private word(word: string): void {
    if (this.input.toString('latin1', this.position, this.position + word.length) !== word) throw this.error('Invalid value');
    this.position += word.length;
    this.output += word;
  }

  private container(depth: number, close: number): void {
    const object = close === 0x7d;
    const lineBreak = (level: number): void => { this.output += `\n${' '.repeat(level * this.indent)}`; };
    this.output += object ? '{' : '[';
    this.position += 1;
    this.skipSpace();
    if (!this.consume(close)) {
      for (;;) {
        lineBreak(depth + 1);
        if (object) {
          if (this.input[this.position] !== 0x22) throw this.error('Missing a name for object member');
          this.string();
          this.skipSpace();
          if (!this.consume(0x3a)) throw this.error('Missing a colon after a name of object member');
          this.output += ': ';
          this.skipSpace();
        }
        this.value(depth + 1);
        this.skipSpace();
        if (this.consume(0x2c)) {
          this.output += ',';
          this.skipSpace();
          continue;
        }
        if (this.consume(close)) break;
        throw this.error(object ? "Missing a comma or '}' after an object member"
          : "Missing a comma or ']' after an array element");
      }
      lineBreak(depth);
    }
    this.output += object ? '}' : ']';
  }

  private hexCode(): number {
    const digits = this.input.toString('latin1', this.position, this.position + 4);
    if (!/^[\da-fA-F]{4}$/.test(digits)) throw this.error('Incorrect hex digit after \\u escape in string');
    this.position += 4;
    return Number.parseInt(digits, 16);
  }

  private string(): void {
    const parts: string[] = ['"'];
    this.position += 1;
    for (;;) {
      const start = this.position;
      let byte = this.input[this.position];
      while (byte !== undefined && byte !== 34 && byte !== 92 && byte >= 32) byte = this.input[++this.position];
      if (this.position > start) parts.push(this.input.toString('latin1', start, this.position));
      if (byte === undefined) throw this.error('Missing a closing quotation mark in string');
      if (byte < 32) throw this.error('Invalid encoding in string');
      this.position += 1;
      if (byte === 34) break;
      const escape = this.input[this.position];
      this.position += 1;
      let code = escape === undefined ? undefined : ESCAPES[escape];
      if (escape === 0x75) {
        code = this.hexCode();
        if (code >= 0xd800 && code <= 0xdfff) {
          const paired = code < 0xdc00 && this.consume(92) && this.consume(0x75);
          const low = paired ? this.hexCode() : 0;
          if (low < 0xdc00 || low > 0xdfff) throw this.error('The surrogate pair in string is invalid');
          code = (code - 0xd800) * 0x400 + low - 0xdc00 + 0x10000;
        }
      }
      if (code === undefined) throw this.error('Invalid escape character in string');
      const short = SHORT_ESCAPES[code];
      if (short !== undefined) parts.push(`\\${short}`);
      else if (code < 32) parts.push(`\\u00${HEX[code >> 4]!}${HEX[code & 15]!}`);
      else parts.push(Buffer.from(String.fromCodePoint(code)).toString('latin1'));
    }
    parts.push('"');
    this.output += parts.join('');
  }

  private number(): void {
    const { input } = this;
    const start = this.position;
    const negative = this.consume(0x2d);
    const first = this.position;
    if (!isDigit(input[this.position])) throw this.error('Invalid value');
    if (!this.consume(48)) while (isDigit(input[this.position])) this.position += 1;
    const integerDigits = input.toString('latin1', first, this.position);
    let significand = BigInt(integerDigits);
    let real = 0;
    let isReal = significand > (negative ? 1n << 63n : MASK_64);
    let significantDigits = integerDigits === '0' ? 0 : integerDigits.length - 1;
    if (isReal) {
      // The digits up to 64 bits are exact. The rest is added one by one, which can round more than once.
      const limit = negative ? 1n << 63n : MASK_64;
      let exact = integerDigits.length - 1;
      while (BigInt(integerDigits.slice(0, exact)) > limit) exact -= 1;
      real = Number(BigInt(integerDigits.slice(0, exact)));
      for (const digit of integerDigits.slice(exact)) real = real * 10 + Number(digit);
      significantDigits = exact - 1;
    }
    let exponent = 0;
    if (this.consume(0x2e)) {
      if (!isDigit(input[this.position])) throw this.error('Miss fraction part in number');
      if (!isReal) {
        for (; isDigit(input[this.position]) && significand <= 0x1f_ffff_ffff_ffffn; this.position += 1) {
          significand = significand * 10n + BigInt(input[this.position]! - 48);
          exponent -= 1;
          if (significand !== 0n) significantDigits += 1;
        }
        real = Number(significand);
        isReal = true;
      }
      for (; isDigit(input[this.position]); this.position += 1) {
        if (significantDigits >= 17) continue;
        real = real * 10 + input[this.position]! - 48;
        exponent -= 1;
        if (real > 0) significantDigits += 1;
      }
    }
    if (this.consume(0x65) || this.consume(0x45)) {
      if (!isReal) real = Number(significand);
      isReal = true;
      const minus = this.consume(0x2d);
      if (!minus) this.consume(0x2b);
      const digits = this.position;
      while (isDigit(input[this.position])) this.position += 1;
      if (this.position === digits) throw this.error('Miss exponent in number');
      const power = Number(input.toString('latin1', digits, this.position));
      if (!minus && power > 9 && power > 308 - exponent) throw this.error('Number too big to be stored in double');
      exponent += minus ? -Math.min(power, 1e9) : power;
    }
    if (!isReal) {
      this.output += significand === 0n ? '0' : input.toString('latin1', start, this.position);
      return;
    }
    real = exponent < -308 ? scale(scale(real, -308), exponent + 308) : scale(real, exponent);
    if (real > Number.MAX_VALUE) throw this.error('Number too big to be stored in double');
    this.output += writeDouble(negative ? -real : real);
  }
}

export function prettyPrintJson(value: unknown, indent: number, name: string): string | Uint8Array {
  return new PrettyPrinter(bytesOf(value), indent, name).run();
}
