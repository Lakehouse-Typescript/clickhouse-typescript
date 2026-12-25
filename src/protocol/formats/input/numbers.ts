import { type ByteReader, fail, isDigit } from './byte-reader.js';

const WORD = 4_294_967_296;

/** Reads the digits of an integer and wraps the value to 32 bits, as ClickHouse does without an overflow check. */
function readWrappedDigits(reader: ByteReader): number {
  const { data, end } = reader;
  let { position } = reader;
  let value = 0;
  for (; position < end; position += 1) {
    const digit = data[position]! - 48;
    if (digit < 0 || digit > 9) break;
    value = value * 10 + digit;
    if (value > 1e14) value %= WORD;
  }
  reader.position = position;
  return value;
}

function readPlus(reader: ByteReader): void {
  if (!reader.take(43)) return;
  if (!isDigit(reader.peek())) fail('CANNOT_PARSE_NUMBER', 'Cannot parse number without any digits');
}

/** Reads an integer of at most 32 bits. Text without digits gives 0 and leaves the reader where it is. */
export function readSmallInteger(reader: ByteReader, bits: 8 | 16 | 32, signed: boolean): number {
  reader.requireByte();
  let negative = false;
  if (signed && reader.take(45)) {
    negative = true;
    reader.requireByte();
  } else readPlus(reader);
  let value = readWrappedDigits(reader) % WORD;
  if (negative) value = -value;
  if (bits === 32) return signed ? value | 0 : value >>> 0;
  if (bits === 16) return signed ? (value << 16) >> 16 : value & 0xffff;
  return signed ? (value << 24) >> 24 : value & 0xff;
}

export function readBigInteger(reader: ByteReader, bits: number, signed: boolean): bigint {
  reader.requireByte();
  let negative = false;
  if (signed && reader.take(45)) {
    negative = true;
    reader.requireByte();
  } else readPlus(reader);
  const { data, end, position: from } = reader;
  let position = from;
  let small = 0;
  while (position < end) {
    const digit = data[position]! - 48;
    if (digit < 0 || digit > 9) break;
    if (position - from < 15) small = small * 10 + digit;
    position += 1;
  }
  reader.position = position;
  if (position - from <= 15) return BigInt(negative ? -small : small);
  const value = BigInt(data.toString('latin1', from, position));
  return signed ? BigInt.asIntN(bits, negative ? -value : value) : BigInt.asUintN(bits, value);
}

function skipDigits(reader: ByteReader): number {
  const { data, end, position: from } = reader;
  let position = from;
  while (position < end && isDigit(data[position]!)) position += 1;
  reader.position = position;
  return position - from;
}

const NEGATIVE_NAN = Buffer.from('000000000000f8ff', 'hex').readDoubleLE();

export function readFloat(reader: ByteReader): number {
  reader.requireByte();
  const from = reader.position;
  const bad = (): never =>
    fail('CANNOT_PARSE_NUMBER', `Cannot read floating point value here: ${reader.data.toString('utf8', from, reader.position)}`);
  const negative = reader.take(45);
  if (!negative) reader.take(43);
  const first = reader.peek() | 32;
  if (first === 105 /* i */ && reader.takeText('inf', true)) {
    reader.takeText('inity', true);
    return negative ? -Infinity : Infinity;
  }
  if (first === 110 /* n */ && reader.takeText('nan', true)) return negative ? NEGATIVE_NAN : NaN;
  let digits = skipDigits(reader);
  let plain = true;
  if (reader.peek() === 46) {
    reader.position += 1;
    digits += skipDigits(reader);
    plain = false;
  }
  if (digits === 0) {
    reader.position = from;
    return bad();
  }
  if ((reader.peek() | 32) === 101) {
    reader.position += 1;
    if (reader.peek() === 43 || reader.peek() === 45) reader.position += 1;
    if (skipDigits(reader) === 0) return bad();
    plain = false;
  }
  if (plain && digits < 16) {
    let value = 0;
    for (let index = reader.position - digits; index < reader.position; index += 1) value = value * 10 + reader.data[index]! - 48;
    return negative ? -value : value;
  }
  return Number(reader.data.toString('latin1', from, reader.position));
}

const POWERS = Array.from({ length: 78 }, (_item, exponent) => 10n ** BigInt(exponent));

/** Reads a decimal number as an integer of 10^-scale units; surplus fractional digits are cut. */
export function readDecimal(reader: ByteReader, precision: number, scale: number): bigint {
  reader.requireByte();
  const { data, end } = reader;
  let { position } = reader;
  const negative = data[position] === 45;
  if (negative || data[position] === 43) position += 1;
  let digits = '';
  let count = 0;
  let small = 0;
  let fraction = 0;
  let point = false;
  const from = position;
  for (; position < end; position += 1) {
    const byte = data[position]!;
    // ClickHouse goes on after further points: 1.2.3 is 1.23.
    if (byte === 46) point = true;
    else if (isDigit(byte)) {
      if (count > 0 || byte !== 48) count += 1;
      if (count <= 15) small = small * 10 + byte - 48;
      if (point) fraction += 1;
    } else break;
  }
  if (count > 15) digits = data.toString('latin1', from, position).replaceAll('.', '');
  reader.position = position;
  let exponent = 0;
  if ((reader.peek() | 32) === 101 && position > from) {
    reader.position += 1;
    exponent = readSmallInteger(reader, 32, true);
  }
  if (count === 0) return 0n;
  const shift = scale - fraction + exponent;
  if (count + shift > precision) {
    fail('ARGUMENT_OUT_OF_BOUND', `Decimal value is too big: ${count} digits were read: '${negative ? '-' : ''}` +
      `${digits === '' ? small : digits.replace(/^0+/, '')}'e${exponent - fraction}. ` +
      `Expected to read decimal with scale ${scale} and precision ${precision}`);
  }
  if (count + shift <= 0) return 0n;
  let value = digits === '' ? BigInt(small) : BigInt(digits);
  if (shift > 0) value *= POWERS[shift]!;
  else if (shift < 0) value /= POWERS[-shift] ?? 10n ** BigInt(-shift);
  return negative ? -value : value;
}

/** The decimal text of an integer of 10^-scale units. */
export function scaledText(value: bigint, scale: number): string {
  if (scale === 0) return String(value);
  const digits = String(value < 0n ? -value : value).padStart(scale + 1, '0');
  return `${value < 0n ? '-' : ''}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}
