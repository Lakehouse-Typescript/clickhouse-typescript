import { isUtf8 } from 'node:buffer';
import { ClickHouseError } from '../../error-definitions.js';
import { decodeByteString } from '../../storage/byte-string.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { isFixedStringDataType } from '../../storage/fixed-string.js';
import type { DataType } from '../../storage/types.js';
import { illegalType, type FunctionArgument, type FunctionContext } from './registry.js';

const INTEGER_TYPE = /^(U?)Int(8|16|32|64|128|256)$/;

export interface IntegerType {
  readonly signed: boolean;
  readonly bits: number;
}

/** Integer layout of a type. Bool counts as UInt8, like in ClickHouse. */
export function integerType(type: DataType): IntegerType | undefined {
  if (type === 'Bool') return { signed: false, bits: 8 };
  const match = INTEGER_TYPE.exec(type);
  return match === null ? undefined : { signed: match[1] === '', bits: Number(match[2]) };
}

export function isFloat(type: DataType): boolean {
  return type === 'Float64' || type === 'Float32' || type === 'BFloat16';
}

export function isDecimal(type: DataType): boolean {
  return decimalTypeInfo(type) !== undefined;
}

export function isStringLike(type: DataType): boolean {
  return type === 'String' || isFixedStringDataType(type);
}

/** A number that fits in 64 bits, without Decimal. */
export function isNativeNumber(type: DataType): boolean {
  const integer = integerType(type);
  return isFloat(type) || integer !== undefined && integer.bits <= 64;
}

/** Reads the bytes of a String or FixedString value. */
export function bytesOf(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new ClickHouseError('ILLEGAL_COLUMN', 'Expected a String value');
}

/** Turns bytes into the engine's String representation. */
export function stringFromBytes(bytes: Uint8Array): string | Uint8Array {
  return decodeByteString(bytes);
}

export function textOf(value: unknown): string {
  return typeof value === 'string' ? value : bytesOf(value).toString('utf8');
}

export function isValidText(value: unknown): boolean {
  return typeof value === 'string' || value instanceof Uint8Array && isUtf8(value);
}

/** Converts any integer, float or boolean value to a number. Decimals need `numberOf`. */
export function plainNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint' || typeof value === 'boolean') return Number(value);
  throw new ClickHouseError('ILLEGAL_COLUMN', 'Expected a number');
}

export function plainBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'boolean') return value ? 1n : 0n;
  throw new ClickHouseError('ILLEGAL_COLUMN', 'Expected an integer');
}

/** Prepares the conversion of a numeric column to a float, with Decimal scales applied. */
export function numberReader(type: DataType): (value: unknown) => number {
  const decimal = decimalTypeInfo(type);
  if (decimal === undefined) return plainNumber;
  const divisor = 10 ** decimal.scale;
  return (value) => Number(value as bigint) / divisor;
}

/** The value for an integer type: a number up to 32 bits and a bigint above. */
export function integerValue(value: bigint | number, type: DataType): number | bigint {
  const layout = integerType(type);
  return layout !== undefined && layout.bits > 32 ? BigInt(value) : Number(value);
}

export function requireString(args: readonly FunctionArgument[], index: number, context: FunctionContext): void {
  if (!isStringLike(args[index]!.type)) throw illegalType(context, args[index]!.declaredType, index, 'String');
}

export function requireConstantString(args: readonly FunctionArgument[], index: number, context: FunctionContext): string {
  const argument = args[index]!;
  if (!argument.constant || !isStringLike(argument.type)) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `Argument ${index + 1} of function ${context.name} must be a constant string`);
  }
  return textOf(argument.value);
}

export function requireInteger(args: readonly FunctionArgument[], index: number, context: FunctionContext, unsigned = false): IntegerType {
  const layout = integerType(args[index]!.type);
  if (layout === undefined || unsigned && layout.signed) {
    throw illegalType(context, args[index]!.declaredType, index, unsigned ? 'an unsigned integer' : 'an integer');
  }
  return layout;
}

/** The narrowest type that ClickHouse infers for a setting or literal value. */
export function literalType(value: boolean | bigint | number | string): DataType {
  if (typeof value === 'boolean') return 'Bool';
  if (typeof value === 'string') return 'String';
  if (typeof value === 'number') return 'Float64';
  if (value >= 0n) return value < 256n ? 'UInt8' : value < 65_536n ? 'UInt16' : value < 4_294_967_296n ? 'UInt32' : 'UInt64';
  return value >= -128n ? 'Int8' : value >= -32_768n ? 'Int16' : value >= -2_147_483_648n ? 'Int32' : 'Int64';
}
