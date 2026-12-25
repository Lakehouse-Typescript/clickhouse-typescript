import { isUtf8 } from 'node:buffer';
import { DEFAULT_INSERT_VALUE } from '../../../sql/ast.js';
import { decimalTypeInfo } from '../../../storage/decimal.js';
import { enumTypeInfo } from '../../../storage/enums.js';
import { defaultValueForType } from '../../../storage/merge-tree.js';
import { type DataType, dateTime64PrecisionOf, DynamicValue, exactNumericLiteral } from '../../../storage/types.js';
import { decodeRowBinaryValue } from '../../row-binary.js';
import { typeShape } from '../format-types.js';
import { ByteReader, fail } from './byte-reader.js';
import { scaledText } from './numbers.js';
import type { InputTable } from './row-input.js';

/** A value of a self-describing binary format, before it gets the type of its column. */
export type Token =
  | { readonly kind: 'null' }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'integer'; readonly value: bigint; readonly bits?: 32 }
  | { readonly kind: 'float'; readonly value: number; readonly bits?: 32 }
  | { readonly kind: 'bytes'; readonly value: Buffer }
  | { readonly kind: 'text'; readonly value: Buffer }
  /** A UUID in the byte order of RowBinary. */
  | { readonly kind: 'uuid'; readonly value: Buffer }
  | { readonly kind: 'ticks'; readonly value: bigint; readonly precision: number }
  | { readonly kind: 'decimal'; readonly value: bigint; readonly scale: number }
  | { readonly kind: 'array'; readonly items: readonly Token[] }
  | { readonly kind: 'map'; readonly entries: readonly (readonly [Token, Token])[] }
  | { readonly kind: 'record'; readonly fields: readonly (readonly [string, Token])[] };

export const NULL_TOKEN: Token = { kind: 'null' };

function rescale(value: bigint, from: number, to: number): bigint {
  return to >= from ? value * 10n ** BigInt(to - from) : value / 10n ** BigInt(from - to);
}

function bytesValue(value: Buffer): string | Buffer {
  return isUtf8(value) ? value.toString('utf8') : Buffer.from(value);
}

/** Converts tokens to INSERT values of the column types. */
export class TokenConverter {
  constructor(private readonly table: InputTable, private readonly format: string) {}

  /** The value for a column; NULL becomes the column default when the type does not hold NULL. */
  column(index: number, token: Token): unknown {
    const reader = this.table.readers[index]!;
    if (token.kind === 'null' && !reader.holdsNull) {
      if (this.table.input.nullAsDefault) return DEFAULT_INSERT_VALUE;
      this.mismatch(token, reader.type);
    }
    return this.value(this.table.columns[index]!.type, token);
  }

  private mismatch(token: Token, type: string): never {
    return fail('ILLEGAL_COLUMN', `Cannot insert ${this.format} ${token.kind} into column with type ${type}.`);
  }

  private element(type: string, token: Token): unknown {
    const holdsNull = /^(?:LowCardinality\()?Nullable\(|^(?:Variant\(|Dynamic)/.test(type);
    if (token.kind === 'null' && !holdsNull && this.table.input.nullAsDefault) return defaultValueForType(type as DataType);
    return this.value(type, token);
  }

  value(type: string, token: Token): unknown {
    const shape = typeShape(type);
    switch (shape.kind) {
      case 'nullable': return token.kind === 'null' ? null : this.value(shape.inner, token);
      case 'array':
        return token.kind === 'array' ? token.items.map((item) => this.element(shape.element, item)) : this.mismatch(token, type);
      case 'tuple': return this.tuple(type, shape.fields, token);
      case 'map':
        if (token.kind === 'map') return token.entries.map(([key, item]) => [this.value(shape.key, key), this.element(shape.value, item)]);
        if (token.kind === 'record') {
          return token.fields.map(([name, item]) =>
            [this.value(shape.key, { kind: 'text', value: Buffer.from(name) }), this.element(shape.value, item)]);
        }
        return this.mismatch(token, type);
      case 'variant': return this.variant(type, shape.types, token);
      case 'scalar': return this.scalar(shape.type, token);
    }
  }

  private tuple(type: string, fields: readonly { readonly name?: string; readonly type: string }[], token: Token): unknown[] {
    if (token.kind === 'array') {
      if (token.items.length !== fields.length) {
        fail('INCORRECT_DATA', `The number of elements ${token.items.length} does not match the type ${type}`);
      }
      return fields.map((field, index) => this.element(field.type, token.items[index]!));
    }
    if (token.kind !== 'record' && token.kind !== 'map') this.mismatch(token, type);
    const values = new Map(token.kind === 'record' ? token.fields : token.entries.map(([key, item]) =>
      [key.kind === 'text' || key.kind === 'bytes' ? key.value.toString('utf8') : '', item] as const));
    return fields.map((field, index) => {
      const item = values.get(field.name ?? String(index + 1));
      return item === undefined ? defaultValueForType(field.type as DataType) : this.element(field.type, item);
    });
  }

  private variant(type: string, types: readonly string[], token: Token): unknown {
    if (token.kind === 'null') return null;
    for (const member of types) {
      if (!matchesType(member, token)) continue;
      return new DynamicValue(member as DataType, this.value(member, token));
    }
    return this.mismatch(token, type);
  }

  private text(type: string, value: Buffer): unknown {
    const index = this.table.columns.findIndex((column) => column.type === type);
    const field = new ByteReader(value);
    const reader = index >= 0 ? this.table.readers[index]! : this.table.readerFor(type);
    const result = reader.whole(field);
    if (!field.eof) field.unexpected('end of field');
    return result;
  }

  private scalar(type: string, token: Token): unknown {
    if (token.kind === 'uuid') {
      return type === 'UUID' ? decodeRowBinaryValue('UUID', token.value).value : this.mismatch(token, type);
    }
    const base = /^\w+/.exec(type)?.[0] ?? type;
    if (base === 'JSON') {
      if (token.kind === 'text' || token.kind === 'bytes') return token.value.toString('utf8');
      return this.mismatch(token, type);
    }
    if (base === 'Dynamic') return token.kind === 'null' ? null : this.dynamic(token);
    if (base === 'Nothing') return null;
    if (token.kind === 'text' || token.kind === 'bytes') return this.bytes(type, base, token);
    const decimal = decimalTypeInfo(type);
    if (token.kind === 'ticks' || token.kind === 'decimal') return this.scaled(type, base, token, decimal?.scale);
    if (token.kind === 'float') {
      if (/^(?:B?Float)/.test(base)) return token.value;
      return this.mismatch(token, type);
    }
    if (token.kind !== 'integer' && token.kind !== 'bool') this.mismatch(token, type);
    const value = BigInt(token.value);
    if (base === 'Bool') return token.kind === 'bool' ? token.value : value !== 0n;
    if (/^B?Float/.test(base)) return Number(value);
    const integer = /^(U?)Int(\d+)$/.exec(base);
    if (integer !== null) {
      const bits = Number(integer[2]);
      const wrapped = integer[1] === 'U' ? BigInt.asUintN(bits, value) : BigInt.asIntN(bits, value);
      return bits <= 32 ? Number(wrapped) : wrapped;
    }
    if (token.kind === 'bool') this.mismatch(token, type);
    if (decimal !== undefined) return exactNumericLiteral(scaledText(value, decimal.scale));
    switch (base) {
      case 'Date': return Number(BigInt.asUintN(16, value));
      case 'Date32': return Number(BigInt.asIntN(32, value));
      case 'DateTime': return Number(BigInt.asUintN(32, value));
      case 'Time': return Number(BigInt.asIntN(32, value));
      case 'Time64': return BigInt.asIntN(64, value);
      case 'DateTime64':
        return exactNumericLiteral(scaledText(BigInt.asIntN(64, value), dateTime64PrecisionOf(type as DataType) ?? 3));
      case 'IPv4': return BigInt.asUintN(32, value);
      case 'Enum8':
      case 'Enum16': {
        if (!enumTypeInfo(type)!.byValue.has(Number(value))) {
          fail('UNKNOWN_ELEMENT_OF_ENUM', `Unknown value ${value} for enum ${type}`);
        }
        return Number(value);
      }
      default: return this.mismatch(token, type);
    }
  }

  private scaled(type: string, base: string, token: Extract<Token, { kind: 'ticks' | 'decimal' }>, decimalScale?: number): unknown {
    const from = token.kind === 'ticks' ? token.precision : token.scale;
    if (decimalScale !== undefined) return exactNumericLiteral(scaledText(rescale(token.value, from, decimalScale), decimalScale));
    if (base === 'DateTime64') {
      const precision = dateTime64PrecisionOf(type as DataType) ?? 3;
      return exactNumericLiteral(scaledText(rescale(token.value, from, precision), precision));
    }
    if (base === 'DateTime') return Number(rescale(token.value, from, 0));
    if (base === 'Int64' || base === 'UInt64') return base === 'Int64' ? token.value : BigInt.asUintN(64, token.value);
    return this.mismatch(token, type);
  }

  private bytes(type: string, base: string, token: Extract<Token, { kind: 'text' | 'bytes' }>): unknown {
    const { value } = token;
    if (base === 'String') return bytesValue(value);
    if (base === 'FixedString') return this.fixed(type, value);
    const wide = /^(?:U?Int|Decimal)(?:128|256|512)|^IPv6$/.test(base) || (decimalTypeInfo(type)?.width ?? 0) > 64;
    const width = base === 'IPv6' || base === 'UUID' ? 16 : (decimalTypeInfo(type)?.width ?? Number(/\d+$/.exec(base)?.[0] ?? 0)) / 8;
    if ((wide || base === 'UUID') && value.length === width) {
      return decodeRowBinaryValue(type as DataType, value).value;
    }
    if (base.startsWith('AggregateFunction')) return Buffer.from(value);
    if (token.kind === 'text' || base === 'UUID' || base.startsWith('Enum')) return this.text(type, value);
    return this.mismatch(token, type);
  }

  private fixed(type: string, value: Buffer): Buffer {
    const length = Number(type.slice(12, -1));
    if (value.length > length) fail('TOO_LARGE_STRING_SIZE', `Too large value for FixedString(${length})`);
    return Buffer.concat([value, Buffer.alloc(length - value.length)]);
  }

  private dynamic(token: Token): DynamicValue {
    const type = tokenType(token);
    if (type === undefined) fail('NOT_IMPLEMENTED', `${this.format} ${token.kind} values are not supported for type Dynamic`);
    return new DynamicValue(type as DataType, this.value(type, token));
  }
}

function matchesType(type: string, token: Token): boolean {
  const base = /^\w+/.exec(type)?.[0] ?? type;
  switch (token.kind) {
    case 'null': return false;
    case 'bool': return base === 'Bool';
    case 'integer': return /^(?:U?Int|Date|Enum|IPv4)/.test(base);
    case 'float': return base.startsWith('Float');
    case 'bytes':
    case 'text': return base === 'String' || base === 'FixedString';
    case 'uuid': return base === 'UUID';
    case 'ticks': return base.startsWith('DateTime');
    case 'decimal': return base.startsWith('Decimal');
    case 'array': return base === 'Array' || base === 'Tuple';
    case 'map':
    case 'record': return base === 'Map' || base === 'Tuple';
  }
}

/** The type of a scalar token without a schema. */
export function tokenType(token: Token): string | undefined {
  switch (token.kind) {
    case 'bool': return 'Bool';
    case 'integer': return 'Int64';
    case 'float': return 'Float64';
    case 'bytes':
    case 'text': return 'String';
    case 'uuid': return 'UUID';
    case 'ticks': return `DateTime64(${token.precision})`;
    default: return undefined;
  }
}
