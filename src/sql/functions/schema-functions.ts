import { randomBytes } from 'node:crypto';
import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { enumTypeInfo, isEnumDataType } from '../../storage/enums.js';
import {
  arrayElementDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  lowCardinalityElementDataType, mapKeyValueDataTypes, simpleAggregateFunctionInfo, tupleFields, type DataType,
} from '../../storage/types.js';
import { unorderedMapOrder } from '../../storage/unordered-map-order.js';
import { parseColumnStructure } from '../parser.js';
import { queryTokens } from '../query-tokens.js';
import { ANY_COUNT } from './argument-errors.js';
import { withoutNullable, type FunctionArgument, type FunctionContext, type ScalarFunction } from './registry.js';
import { integerType, isDecimal, isStringLike, textOf } from './support.js';

/** A column, or a group of columns whose names share a prefix. */
interface Field {
  readonly name: string;
  readonly type: DataType | readonly Field[];
}

const GEO_TYPES: ReadonlyMap<string, string> = new Map([
  ['Point', 'Tuple(Float64, Float64)'], ['Ring', 'Array(Tuple(Float64, Float64))'],
  ['LineString', 'Array(Tuple(Float64, Float64))'], ['Polygon', 'Array(Array(Tuple(Float64, Float64)))'],
  ['MultiLineString', 'Array(Array(Tuple(Float64, Float64)))'],
  ['MultiPolygon', 'Array(Array(Array(Tuple(Float64, Float64))))'],
]);

/**
 * Splits a structure at its commas. Geo types and inner Nested types are written out, because a schema only shows their
 * structure.
 */
function splitColumns(structure: string): string[][] {
  const bytes = Buffer.from(structure);
  const columns: string[][] = [[]];
  let depth = 0;
  const nestedDepths: number[] = [];
  for (const token of queryTokens(bytes)) {
    if (token.type === 'Whitespace' || token.type === 'Comment' || token.type === 'Semicolon') continue;
    const column = columns.at(-1)!;
    const text = bytes.subarray(token.begin, token.end).toString();
    if (token.type === 'Comma' && depth === 0) {
      columns.push([]);
    } else if (token.type === 'BareWord' && text === 'Nested' && column.length > 1) {
      column.push('Array', '(', 'Tuple');
      nestedDepths.push(depth);
    } else {
      column.push(token.type === 'BareWord' && column.length > 0 ? GEO_TYPES.get(text) ?? text : text);
    }
    if (token.type === 'OpeningRoundBracket') depth += 1;
    if (token.type !== 'ClosingRoundBracket') continue;
    depth -= 1;
    if (depth === nestedDepths.at(-1)) {
      column.push(')');
      nestedDepths.pop();
    }
  }
  return columns;
}

function syntaxError(message: string): ClickHouseError {
  return new ClickHouseError('SYNTAX_ERROR', `Syntax error (columns declaration list): ${message}`);
}

function parseStructure(structure: string): Field[] {
  const columns = splitColumns(structure);
  if (columns.length === 1 && columns[0]!.length === 0) {
    throw new ClickHouseError('SYNTAX_ERROR', 'Empty query (columns declaration list)');
  }
  const fields = columns.flatMap((declaration): Field[] => {
    // A comment does not change the schema, and the structure parser does not know it.
    const comment = declaration.findIndex((token, index) => index > 1 && /^comment$/i.test(token));
    const tokens = comment < 0 ? declaration : [...declaration.slice(0, comment), ...declaration.slice(comment + 2)];
    const nested = tokens[1] === 'Nested' && tokens[2] === '(' && tokens.at(-1) === ')';
    try {
      const [column] = parseColumnStructure(nested ? `${tokens[0]} Int8` : tokens.join(' '));
      if (column!.name === '') throw syntaxError('a column name is empty');
      if (!nested) return [{ name: column!.name, type: column!.type }];
      return parseStructure(tokens.slice(3, -1).join(' ')).map((field) =>
        ({ name: `${column!.name}.${field.name}`, type: `Array(${field.type as DataType})` as DataType }));
    } catch (error) {
      if (!(error instanceof Error) || error instanceof ClickHouseError && !error.message.includes('Syntax error')) throw error;
      const unknown = /Unsupported column type (\w+)/.exec(error.message)?.[1];
      throw unknown === undefined ? syntaxError(error.message.replace(/^Syntax error: /, ''))
        : new ClickHouseError('UNKNOWN_TYPE', `Unknown data type family: ${unknown}`);
    }
  });
  const duplicate = fields.find((field, index) => fields.findIndex((other) => other.name === field.name) < index);
  if (duplicate !== undefined) {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Cannot add column ${duplicate.name}: column with this name already exists`);
  }
  return fields;
}

function requireFieldName(name: string, format: string): void {
  if (!/^[0-9]/.test(name)) return;
  throw new ClickHouseError('BAD_ARGUMENTS', `Format ${format} doesn't support field names that starts with a digit: '${name}'`);
}

/** Groups names at the first separator. Plain columns come first, then the groups. */
function groupFields(fields: readonly Field[], separator: RegExp, format: string): Field[] {
  const plain: Field[] = [];
  const groups = new Map<string, Field[]>();
  for (const field of fields) {
    const end = field.name.search(separator);
    if (end < 0 || end === field.name.length - 1) {
      requireFieldName(field.name, format);
      plain.push(field);
      continue;
    }
    const name = field.name.slice(0, end);
    const group = groups.get(name) ?? [];
    groups.set(name, group);
    group.push({ name: field.name.slice(end + 1), type: field.type });
  }
  return [...plain, ...unorderedMapOrder(groups.keys()).map((name) => {
    const group = groupFields(groups.get(name)!, separator, format);
    if (group.some((field) => field.name === '')) {
      throw new ClickHouseError('BAD_ARGUMENTS', 'Names of tuple elements cannot be empty');
    }
    const duplicate = group.find((field, index) => group.findIndex((other) => other.name === field.name) < index);
    if (duplicate !== undefined) {
      throw new ClickHouseError('DUPLICATE_COLUMN', `Names of tuple elements must be unique. Duplicate name: ${duplicate.name}`);
    }
    return { name, type: group };
  })];
}

function tupleMembers(type: DataType): Field[] {
  return tupleFields(type).map((field, index) => ({ name: field.name ?? `e${index + 1}`, type: field.type }));
}

function capitalized(name: string): string {
  return /^[a-z]/.test(name) ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}

function uncapitalized(name: string): string {
  return /^[A-Z]/.test(name) ? name.charAt(0).toLowerCase() + name.slice(1) : name;
}

function enumNames(type: DataType): string[] {
  return [...enumTypeInfo(type)!.byValue].sort(([a], [b]) => a - b).map(([, name]) => name);
}

/** The type without wrappers that a schema does not show. */
function storedType(type: DataType): DataType {
  const info = simpleAggregateFunctionInfo(type);
  if (info !== undefined) return storedType(info.argumentType);
  return isLowCardinalityDataType(type) ? storedType(lowCardinalityElementDataType(type) as DataType) : type;
}

abstract class SchemaWriter {
  protected readonly lines: string[] = [];
  protected abstract readonly format: string;
  protected abstract readonly separator: RegExp;

  abstract header(): string;
  protected abstract readonly keyword: string;
  protected abstract field(name: string, type: string, index: number): string;
  protected abstract typeName(name: string, type: DataType, depth: number): string;

  write(fields: readonly Field[], message: string): string {
    this.block(this.keyword, message, 0, groupFields(fields, this.separator, this.format));
    return `${this.header()}\n\n${this.lines.join('\n')}\n`;
  }

  protected line(depth: number, text: string): void {
    this.lines.push(text === '' ? '' : '    '.repeat(depth) + text);
  }

  protected open(keyword: string, name: string, depth: number): void {
    this.line(depth, name === '' ? keyword : `${keyword} ${capitalized(name)}`);
    this.line(depth, '{');
  }

  /** Writes a message with its fields and returns its name. */
  protected block(keyword: string, name: string, depth: number, fields: readonly Field[]): string {
    this.open(keyword, name, depth);
    fields.forEach((field, index) => {
      requireFieldName(field.name, this.format);
      const type = typeof field.type === 'string' ? this.typeName(field.name, field.type, depth + 1)
        : this.block(this.keyword, field.name, depth + 1, field.type);
      this.line(depth + 1, this.field(uncapitalized(field.name), type, index));
    });
    this.line(depth, '}');
    return capitalized(name);
  }
}

class CapnProtoWriter extends SchemaWriter {
  protected readonly format = 'CapnProto';
  protected readonly separator = /[._]/;
  protected readonly keyword = 'struct';

  header(): string {
    const id = randomBytes(8);
    // A schema identifier always has the highest bit set.
    id[0]! |= 0x80;
    return `@0x${id.toString('hex')};`;
  }

  protected field(name: string, type: string, index: number): string {
    return `${name} @${index} : ${type};`;
  }

  protected typeName(name: string, declared: DataType, depth: number): string {
    const type = storedType(declared);
    if (isNullableDataType(type)) {
      this.open('struct', name, depth);
      // The real server does not indent the inner type.
      const inner = this.typeName(name, withoutNullable(type), depth);
      ['union', '{', `    value @0 : ${inner};`, '    null @1 : Void;', '}'].forEach((line) => this.line(depth + 1, line));
      this.line(depth, '}');
      return capitalized(name);
    }
    if (isArrayDataType(type)) return `List(${this.typeName(name, arrayElementDataType(type), depth)})`;
    if (isTupleDataType(type)) return this.block('struct', name, depth, tupleMembers(type));
    if (isEnumDataType(type)) {
      this.open('enum', name, depth);
      enumNames(type).forEach((value, index) => this.line(depth + 1, `${value} @${index};`));
      this.line(depth, '}');
      return capitalized(name);
    }
    if (isMapDataType(type)) {
      const [key, value] = mapKeyValueDataTypes(type);
      this.open('struct', name, depth);
      this.open('struct', 'Entry', depth + 1);
      const names = [this.typeName('key', key, depth + 2), this.typeName('value', value, depth + 2)];
      this.line(depth + 2, `key @0 : ${names[0]};`);
      this.line(depth + 2, `value @1 : ${names[1]};`);
      this.line(depth + 1, '}');
      this.line(depth + 1, 'entries @0 : List(Entry);');
      this.line(depth, '}');
      return capitalized(name);
    }
    const scalar = this.scalar(type);
    if (scalar === undefined) {
      throw new ClickHouseError('BAD_ARGUMENTS', `CapnProto type name is not found for type ${type}`);
    }
    return scalar;
  }

  private scalar(type: DataType): string | undefined {
    if (/^(?:U?Int(?:8|16|32|64)|Float32|Float64|Bool)$/.test(type)) return type;
    if (type === 'Date') return 'UInt16';
    if (type === 'Date32') return 'Int32';
    if (type === 'IPv4' || /^DateTime(?:\(|$)/.test(type)) return 'UInt32';
    if (type.startsWith('DateTime64')) return 'Int64';
    const width = decimalTypeInfo(type)?.width;
    if (width !== undefined) return width === 32 ? 'Int32' : width === 64 ? 'Int64' : 'Data';
    return isStringLike(type) || type === 'UUID' || type === 'IPv6' || integerType(type) !== undefined ? 'Data' : undefined;
  }
}

class ProtobufWriter extends SchemaWriter {
  protected readonly format = 'Protobuf';
  protected readonly separator = /\./;
  protected readonly keyword = 'message';

  header(): string {
    return 'syntax = "proto3";';
  }

  protected field(name: string, type: string, index: number): string {
    return `${type} ${name} = ${index + 1};`;
  }

  protected typeName(name: string, declared: DataType, depth: number): string {
    const type = storedType(withoutNullable(storedType(declared)));
    if (isArrayDataType(type)) return `repeated ${this.wrapped(name, arrayElementDataType(type), depth)}`;
    if (isTupleDataType(type)) return this.block('message', name, depth, tupleMembers(type));
    if (isEnumDataType(type)) {
      this.open('enum', name, depth);
      enumNames(type).forEach((value, index) => this.line(depth + 1, `${value} = ${index};`));
      this.line(depth, '}');
      return capitalized(name);
    }
    if (isMapDataType(type)) {
      const [key, value] = mapKeyValueDataTypes(type);
      const keyName = key === 'Bool' ? 'uint32' : this.scalar(key);
      if (keyName === undefined) {
        throw new ClickHouseError('BAD_ARGUMENTS',
          `Type ${type} is not supported for conversion into Map key in Protobuf schema`);
      }
      return `map<${keyName === 'bytes' ? 'string' : keyName}, ${this.wrapped(`${name}Value`, value, depth)}>`;
    }
    const scalar = this.scalar(type);
    if (scalar === undefined) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Type ${type} is not supported for conversion into Protobuf schema`);
    }
    return scalar;
  }

  /** Protobuf cannot nest repeated fields, so an inner array or map gets its own message. */
  private wrapped(name: string, type: DataType, depth: number): string {
    return isArrayDataType(type) || isMapDataType(type) ? this.block('message', name, depth, [{ name, type }])
      : this.typeName(name, type, depth);
  }

  private scalar(type: DataType): string | undefined {
    if (type === 'Bool') return 'bool';
    if (type === 'Float32') return 'float';
    if (type === 'Float64') return 'double';
    if (type === 'Date32') return 'int32';
    if (type === 'Date' || type === 'IPv4' || /^DateTime(?:\(|$)/.test(type)) return 'uint32';
    if (type.startsWith('DateTime64')) return 'uint64';
    const integer = integerType(type);
    if (integer !== undefined && integer.bits <= 64) return `${integer.signed ? '' : 'u'}int${integer.bits === 64 ? 64 : 32}`;
    return integer !== undefined || isStringLike(type) || isDecimal(type) || type === 'UUID' ||
      type === 'IPv6' ? 'bytes' : undefined;
  }
}

function constantText(argument: FunctionArgument, index: number, context: FunctionContext): string {
  if (argument.type !== 'String') {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `Illegal type ${argument.type} of the ${['first',
        'second'][index]} argument of function ${context.name}, expected constant string`);
  }
  if (!argument.constant) {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Argument at index ${index} for function ${context.name} must be constant`);
  }
  return textOf(argument.value);
}

function schemaFunction(name: string, createWriter: () => SchemaWriter): ScalarFunction {
  return {
    name, arguments: ANY_COUNT, nulls: 'custom',
    result: (args, context) => {
      if (args.length < 1 || args.length > 2) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
          `Number of arguments for function ${context.name} doesn't match: passed ${args.length}, expected 1 or 2`);
      }
      args.forEach((argument, index) => constantText(argument, index, context));
      return 'String';
    },
    prepare: (args, context) => {
      const fields = parseStructure(constantText(args[0]!, 0, context));
      const schema = createWriter().write(fields, args[1] === undefined ? 'Message' : constantText(args[1], 1, context));
      return () => schema;
    },
  };
}

/** Functions that turn a table structure into the schema of another format. */
export const SCHEMA_FUNCTIONS: readonly ScalarFunction[] = [
  schemaFunction('structureToCapnProtoSchema', () => new CapnProtoWriter()),
  schemaFunction('structureToProtobufSchema', () => new ProtobufWriter()),
];
