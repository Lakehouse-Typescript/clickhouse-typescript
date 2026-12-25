import { memoizeByText } from './memoize.js';

// Results of functions that queries call for every row with the same few types and names.
const decimalTypeInfoCache = memoizeByText((type: string) => computeDecimalTypeInfo(type));
export type DecimalWidth = 32 | 64 | 128 | 256 | 512;
export type DecimalBaseDataType =
  | 'Decimal32'
  | 'Decimal64'
  | 'Decimal128'
  | 'Decimal256'
  | 'Decimal512';

export interface DecimalTypeInfo {
  readonly typeName: DecimalBaseDataType;
  readonly width: DecimalWidth;
  readonly precision: number;
  readonly maxPrecision: number;
  readonly scale: number;
}

const DECIMAL_PRECISION: Readonly<Record<DecimalWidth, number>> = {
  32: 9,
  64: 18,
  128: 38,
  256: 76,
  512: 153,
};

export function decimalTypeInfo(type: string): DecimalTypeInfo | undefined {
  return decimalTypeInfoCache(type);
}

function computeDecimalTypeInfo(type: string): DecimalTypeInfo | undefined {
  const scalar = type.startsWith('Nullable(') && type.endsWith(')')
    ? type.slice('Nullable('.length, -1)
    : type;
  const declared = /^Decimal\((\d{1,3}),\s*(\d{1,3})\)$/.exec(scalar);
  const alias = /^Decimal(32|64|128|256|512)\((\d{1,3})\)$/.exec(scalar);
  if (declared === null && alias === null) return undefined;
  const precision = declared === null
    ? DECIMAL_PRECISION[Number(alias![1]) as DecimalWidth]
    : Number(declared[1]);
  const scale = Number(declared === null ? alias![2] : declared[2]);
  if (precision < 1 || precision > 153 || scale > precision) return undefined;
  const width = decimalWidthForPrecision(precision);
  return {
    typeName: ('Decimal' + width) as DecimalBaseDataType,
    width,
    precision,
    maxPrecision: DECIMAL_PRECISION[width],
    scale,
  };
}

function decimalWidthForPrecision(precision: number): DecimalWidth {
  return precision <= 9 ? 32
    : precision <= 18 ? 64
      : precision <= 38 ? 128
        : precision <= 76 ? 256
          : 512;
}

export function decimalTypeForPrecision(precision: number, scale: number): string | undefined {
  if (!Number.isSafeInteger(precision) || !Number.isSafeInteger(scale) ||
      precision < 1 || precision > 153 || scale < 0 || scale > precision) {
    return undefined;
  }
  return 'Decimal(' + precision + ', ' + scale + ')';
}

export function decimalLiteralType(value: string): string | undefined {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (match === null) return undefined;
  const fraction = match[3] ?? '';
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) return undefined;
  const rawDigits = match[2] + fraction;
  const leadingZeroes = rawDigits.match(/^0*/)?.[0].length ?? 0;
  const digits = rawDigits.slice(leadingZeroes);
  const point = (match[2] ?? '').length + exponent - leadingZeroes;
  const integerPart = point <= 0 ? '' : digits.slice(0, point).padEnd(point, '0');
  const integerDigits = integerPart.replace(/^0+/, '').length;
  const scale = Math.max(0, fraction.length - exponent);
  const precision = Math.max(1, integerDigits + scale);
  return decimalTypeForPrecision(precision, scale);
}

export function decimalResultType(
  leftType: string | undefined,
  rightType: string | undefined,
  operator: string,
  checkOverflow = true,
): string | undefined {
  const left = leftType === undefined ? undefined : decimalTypeInfo(leftType);
  const right = rightType === undefined ? undefined : decimalTypeInfo(rightType);
  if (left === undefined && right === undefined) return undefined;
  const nullable = leftType?.startsWith('Nullable(') || rightType?.startsWith('Nullable(');
  if (left === undefined || right === undefined) {
    const decimal = (left ?? right)!;
    const type = decimalTypeForPrecision(decimal.precision, decimal.scale)!;
    return nullable ? 'Nullable(' + type + ')' : type;
  }
  if ((operator === '/' || operator === '%') && left.scale < right.scale) {
    throw new Error("Decimal result's scale is less than argument's one");
  }
  const width = Math.max(left.width, right.width) as DecimalWidth;
  const precision = DECIMAL_PRECISION[width];
  if (operator === '/' && checkOverflow && left.scale + right.scale > precision) {
    throw new Error('Overflow during decimal division');
  }
  const scale = operator === '*'
    ? (left?.scale ?? 0) + (right?.scale ?? 0)
    : operator === '/'
      ? left?.scale ?? right?.scale ?? 0
      : operator === '%'
        ? Math.max(left?.scale ?? 0, right?.scale ?? 0)
        : Math.max(left?.scale ?? 0, right?.scale ?? 0);
  if (scale > precision) {
    throw new Error('Decimal scale ' + scale + ' exceeds the precision of Decimal' + width);
  }
  const type = decimalTypeForPrecision(precision, scale)!;
  return nullable ? 'Nullable(' + type + ')' : type;
}

export function decimalToScaledInteger(
  value: unknown,
  scale: number,
  precision: number,
  typeLabel = 'Decimal',
): bigint {
  let text: string;
  if (typeof value === 'object' && value !== null &&
      (value as { readonly kind?: unknown }).kind === 'exactNumericLiteral' &&
      typeof (value as { readonly text?: unknown }).text === 'string') {
    text = (value as { readonly text: string }).text;
  } else if (typeof value === 'string' || typeof value === 'bigint') {
    text = String(value);
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    text = String(value);
  } else {
    throw new Error('Expected a numeric value for ' + typeLabel + ', received ' + String(value));
  }

  const match = /^([+-]?)([\d.]*)(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null || text.length === 0) {
    throw new Error('Expected a decimal value for ' + typeLabel + ', received ' + JSON.stringify(text));
  }
  const mantissa = match[2]!;
  const point = mantissa.indexOf('.');
  const whole = (point < 0 ? mantissa : mantissa.slice(0, point)).replace(/^0+/, '');
  const fraction = point < 0 ? '' : mantissa.slice(point + 1).replace(/\./g, '');
  const exponent = Number(match[3] ?? 0);
  if (!Number.isInteger(exponent) || exponent < -2_147_483_648 || exponent > 2_147_483_647 ||
      exponent + scale > precision || whole.length > precision) {
    throw new Error(text + ' is outside the supported range of ' + typeLabel);
  }

  const digits = (whole + fraction).replace(/^0+/, '');
  if (digits.length === 0) return 0n;
  const shift = scale - fraction.length + exponent;
  const length = digits.length + shift;
  if (length <= 0) return 0n;
  if (length > precision) {
    throw new Error(text + ' is outside the range of ' + typeLabel);
  }
  const scaled = shift < 0 ? BigInt(digits.slice(0, length)) : BigInt(digits + '0'.repeat(shift));
  return match[1] === '-' ? -scaled : scaled;
}

export function formatDecimalValue(value: bigint, scale: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  if (scale === 0) return (negative ? '-' : '') + digits;
  const padded = digits.padStart(scale + 1, '0');
  const split = padded.length - scale;
  return (negative ? '-' : '') + padded.slice(0, split) + '.' + padded.slice(split);
}

export function formatDecimalText(value: bigint, scale: number, trailingZeros = false): string {
  const text = formatDecimalValue(value, scale);
  return scale === 0 || trailingZeros ? text : text.replace(/0+$/, '').replace(/\.$/, '');
}

export function encodeSignedBigIntLE(value: bigint, width: number): Buffer {
  const bitWidth = BigInt(width * 8);
  const minimum = -(1n << (bitWidth - 1n));
  const maximum = (1n << (bitWidth - 1n)) - 1n;
  if (value < minimum || value > maximum) {
    throw new Error(String(value) + ' is outside the range of a signed ' + width * 8 + '-bit integer');
  }
  let encoded = value < 0n ? (1n << bitWidth) + value : value;
  const bytes = Buffer.allocUnsafe(width);
  for (let index = 0; index < width; index += 1) {
    bytes[index] = Number(encoded & 0xffn);
    encoded >>= 8n;
  }
  return bytes;
}

export function decodeSignedBigIntLE(data: Buffer, offset: number, width: number): bigint {
  let encoded = 0n;
  for (let index = width - 1; index >= 0; index -= 1) {
    encoded = (encoded << 8n) | BigInt(data[offset + index] ?? 0);
  }
  const bitWidth = BigInt(width * 8);
  return (encoded & (1n << (bitWidth - 1n))) !== 0n
    ? encoded - (1n << bitWidth)
    : encoded;
}
