import { closeSync, constants, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { fixedStringLength, isFixedStringDataType } from '../../storage/fixed-string.js';
import { defaultValueForType } from '../../storage/merge-tree.js';
import {
  arrayElementDataType, isAggregateFunctionDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType,
  isNullableDataType, isTupleDataType, lowCardinalityElementDataType, mapKeyValueDataTypes, simpleAggregateFunctionInfo,
  tupleFields, type DataType,
} from '../../storage/types.js';
import { ANY_COUNT, checkArguments, STRING_RULE } from './argument-errors.js';
import { withoutNullable, type BlockEvaluator, type FunctionArgument, type FunctionContext,
  type ScalarFunction } from './registry.js';
import { bytesOf, integerType, isFloat, stringFromBytes, textOf } from './support.js';

/** Formats that write whole blocks, so the real server does not let formatRow use them. */
const BLOCK_FORMATS =
  /^(?:pretty(?:compact|space)?(?:noescapes)?(?:monoblock)?|json(?:compact)?columns(?:withmetadata)?|native|null|hash|buffers|npy|orc|parquet|arrow|arrowstream|sqlite|odbcdriver2|mysqlwire|postgresqlwire)$/i;
/** Other output formats of the real server. */
const ROW_FORMATS =
  /^(?:avro|avroconfluent|bsoneachrow|capnproto|geojson|hivetext|markdown|md|msgpack|png|prometheus|protobuf(?:list|single)?|rawblob|sqlinsert|template|tskv|values|vertical|xml|pretty(?:jsoneachrow|jsonlines|ndjson)|json(?:compact)?(?:strings)?|json(?:compact)?(?:strings)?eachrow(?:withprogress|withnames|withnamesandtypes)?|jsonobjecteachrow|jsonl|jsonlines|ndjson|(?:csv|customseparated|lineasstring|raw|rowbinary|(?:tsv|tabseparated)(?:raw)?)(?:withnames(?:andtypes)?)?)$/i;

function formatName(args: readonly FunctionArgument[], context: FunctionContext): string {
  if (args.length < 2) {
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
      `Function ${context.name} requires at least two arguments: the format name and its output expression(s)`);
  }
  const [format] = args;
  if (format!.type !== 'String' || !format!.constant) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `First argument to ${context.name} must be a format name`);
  }
  const name = textOf(format!.value);
  if (BLOCK_FORMATS.test(name)) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `Cannot turn rows into a ${name} format strings. ${context.name} function supports only row output formats`);
  }
  if (!ROW_FORMATS.test(name)) throw new ClickHouseError('UNKNOWN_FORMAT', `Unknown format ${name}`);
  return name;
}

function formatRowFunction(name: string, keepNewline: boolean): ScalarFunction {
  return {
    name, arguments: ANY_COUNT, nulls: 'custom',
    result: (args, context) => {
      formatName(args, context);
      return 'String';
    },
    prepare: (args, context) => {
      const format = formatName(args, context);
      const columns = args.slice(1).map((argument, index) => ({ name: argument.name ?? String(index + 1), type: argument.type }));
      const write = context.formatRow(format, columns);
      // This format numbers its rows. The server evaluates a call with constants only once.
      const numbered = args.some(({ constant }) => !constant) && format.toLowerCase() === 'jsonobjecteachrow' &&
        context.setting('format_json_object_each_row_column_for_object_name') === '';
      const numbers = new WeakMap<object, number>();
      let count = 0;
      return (values, row) => {
        let bytes = write(values.slice(1));
        if (numbered) {
          let number = numbers.get(row);
          if (number === undefined) numbers.set(row, number = count += 1);
          bytes = Buffer.from(bytes.toString('latin1').replace('"row_1"', `"row_${number}"`), 'latin1');
        }
        return stringFromBytes(keepNewline || bytes.at(-1) !== 0x0a ? bytes : bytes.subarray(0, -1));
      };
    },
  };
}

/** A function that needs all rows of a block. */
function blockFunction(definition: Omit<ScalarFunction, 'prepare' | 'nulls'> & {
  readonly block: (args: readonly FunctionArgument[], context: FunctionContext) => BlockEvaluator;
}): ScalarFunction {
  return {
    nulls: 'custom', volatile: true, ...definition,
    prepare: (_args, context) => () => {
      throw new ClickHouseError('NOT_IMPLEMENTED', `Function ${context.name} is not supported in this part of a query`);
    },
  };
}

function unsupportedColumn(type: DataType, context: FunctionContext): ClickHouseError {
  return new ClickHouseError('NOT_IMPLEMENTED', `Function ${context.name} does not support values of type ${type}`);
}

/** The name of the class that holds the values of a scalar type in memory. */
function columnClass(type: DataType): string | undefined {
  if (type === 'Bool') return 'UInt8';
  if (integerType(type) !== undefined || isFloat(type)) return type;
  if (['String', 'UUID', 'IPv4', 'IPv6', 'Nothing'].includes(type)) return type;
  if (isFixedStringDataType(type)) return 'FixedString';
  if (type === 'Date') return 'UInt16';
  if (type === 'Date32' || type === 'Time') return 'Int32';
  if (/^DateTime(?:\(|$)/.test(type)) return 'UInt32';
  if (type.startsWith('DateTime64')) return 'DateTime64';
  if (type.startsWith('Time64')) return 'Time64';
  if (type.startsWith('Enum')) return type.startsWith('Enum8') ? 'Int8' : 'Int16';
  if (type.startsWith('Interval')) return 'Int64';
  const decimal = decimalTypeInfo(type);
  return decimal === undefined ? undefined : `Decimal${decimal.width}`;
}

function describeColumn(type: DataType, values: readonly unknown[], context: FunctionContext): string {
  const size = values.length;
  const column = (name: string, ...parts: readonly string[]): string => `${name}(${[`size = ${size}`, ...parts].join(', ')})`;
  const simple = simpleAggregateFunctionInfo(type);
  if (simple !== undefined) return describeColumn(simple.argumentType, values, context);
  if (isLowCardinalityDataType(type)) {
    const element = lowCardinalityElementDataType(type) as DataType;
    const inner = withoutNullable(element);
    // The dictionary starts with the default value, and with NULL before it when the type allows that.
    const own = defaultValueForType(inner);
    const key = (value: unknown): string => typeof value === 'object' ? `x${bytesOf(value).toString('hex')}`
      : `${typeof value}${value as string}`;
    const keys = new Set([key(own), ...values.filter((value) => value !== null).map(key)]);
    const entries = keys.size + (isNullableDataType(element) ? 1 : 0);
    const index = entries < 2 ** 8 ? 'UInt8' : entries < 2 ** 16 ? 'UInt16' : 'UInt32';
    return column('LowCardinality', `${index}(size = ${size})`,
      `Unique(size = ${entries}, ${columnClass(inner) ?? inner}(size = ${entries}))`);
  }
  if (isNullableDataType(type)) {
    const inner = withoutNullable(type);
    const missing = inner === 'Nothing' ? null : defaultValueForType(inner);
    return column('Nullable', describeColumn(inner, values.map((value) => value ?? missing), context), `UInt8(size = ${size})`);
  }
  if (isArrayDataType(type)) {
    return column('Array', `UInt64(size = ${size})`,
    describeColumn(arrayElementDataType(type), (values as unknown[][]).flat(), context));
  }
  if (isMapDataType(type)) {
    const entries = (values as unknown[][][]).flat();
    const [key, value] = mapKeyValueDataTypes(type);
    return column('Map', column('Array', `UInt64(size = ${size})`,
      `Tuple(size = ${entries.length}, ${[key, value].map((part, index) =>
      describeColumn(part, entries.map((entry) => entry[index]), context)).join(', ')})`));
  }
  if (isTupleDataType(type)) {
    return column('Tuple', ...tupleFields(type).map((field, index) =>
      describeColumn(field.type, (values as unknown[][]).map((value) => value[index]), context)));
  }
  if (isAggregateFunctionDataType(type)) return column('AggregateFunction');
  const name = columnClass(type);
  if (name === undefined) throw unsupportedColumn(type, context);
  return column(name);
}

function fixedSize(type: DataType): number | undefined {
  const integer = integerType(type);
  if (integer !== undefined) return integer.bits / 8;
  if (isFixedStringDataType(type)) return fixedStringLength(type);
  if (type === 'Nothing') return 1;
  if (type === 'UUID' || type === 'IPv6') return 16;
  if (type === 'IPv4') return 4;
  if (type === 'BFloat16') return 2;
  const digits = /\d+$/.exec(columnClass(type) ?? '')?.[0];
  return digits === undefined ? undefined : Number(digits) / 8;
}

function lengthPrefixSize(length: number): number {
  let size = 1;
  for (let rest = length; rest >= 128; rest /= 128) size += 1;
  return size;
}

/** The bytes that a value takes in an uncompressed column file. */
function storedSize(type: DataType, value: unknown, context: FunctionContext): number {
  const fixed = fixedSize(type);
  if (fixed !== undefined) return fixed;
  if (type === 'String') {
    const { length } = bytesOf(value);
    return lengthPrefixSize(length) + length;
  }
  const simple = simpleAggregateFunctionInfo(type);
  if (simple !== undefined) return storedSize(simple.argumentType, value, context);
  if (isLowCardinalityDataType(type)) return storedSize(lowCardinalityElementDataType(type) as DataType, value, context);
  if (isNullableDataType(type)) {
    const inner = withoutNullable(type);
    return 1 + storedSize(inner, value ?? (inner === 'Nothing' ? null : defaultValueForType(inner)), context);
  }
  if (isArrayDataType(type)) {
    const element = arrayElementDataType(type);
    return (value as unknown[]).reduce<number>((size, item) => size + storedSize(element, item, context), 8);
  }
  if (isMapDataType(type)) {
    const [key, item] = mapKeyValueDataTypes(type);
    return (value as [unknown, unknown][]).reduce((size, entry) =>
      size + storedSize(key, entry[0], context) + storedSize(item, entry[1], context), 8);
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    return fields.length === 0 ? 1
      : fields.reduce((size, field, index) => size + storedSize(field.type, (value as unknown[])[index], context), 0);
  }
  throw unsupportedColumn(type, context);
}

function fileError(error: unknown, path: string): ClickHouseError {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  const [number, reason] = code === 'ENOENT' ? [2, 'No such file or directory'] : code === 'EACCES' ? [13, 'Permission denied']
    : code === 'ENOTDIR' ? [20, 'Not a directory'] : code === 'EISDIR' ? [21, 'Is a directory'] : [5, 'Input/output error'];
  if (number === 21) {
    return new ClickHouseError('CANNOT_READ_FROM_FILE_DESCRIPTOR',
      `Cannot read from file ${path}: , errno: 21, strerror: ${reason}`);
  }
  return new ClickHouseError(number === 2 ? 'FILE_DOESNT_EXIST' : 'CANNOT_OPEN_FILE',
    `Cannot open file ${path}: , errno: ${number}, strerror: ${reason}`);
}

function isInside(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

/** Reads a file below the user files directory. A symbolic link must not lead out of it. */
function readUserFile(root: string, name: string): Buffer {
  const outside = (): ClickHouseError => new ClickHouseError('DATABASE_ACCESS_DENIED', `File is not inside ${root}`);
  // The real server stops at the first zero byte, like every C string.
  const path = resolve(root, name.split('\0', 1)[0]!);
  if (!isInside(root, path)) throw outside();
  const shown = path === root ? `${root}/` : path;
  try {
    const target = realpathSync(path);
    if (!isInside(realpathSync(root), target)) throw outside();
    if (statSync(target).isDirectory()) throw Object.assign(new Error(), { code: 'EISDIR' });
    const descriptor = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      return readFileSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if (error instanceof ClickHouseError) throw error;
    throw fileError(error, shown);
  }
}

const file: ScalarFunction = {
  name: 'file', arguments: ANY_COUNT, nulls: 'custom', volatile: true,
  result: (args, context) => {
    checkArguments(args, context, [{ name: 'path', ...STRING_RULE }], [{
      name: 'default', expected: 'String or Null', accepts: (type) => type === 'String' || type === 'Nullable(Nothing)',
    }]);
    if (args[1] !== undefined && !args[1].constant) {
      throw new ClickHouseError('ILLEGAL_COLUMN', `Argument at index 1 for function ${context.name} must be constant`);
    }
    return args[1]?.type === 'Nullable(Nothing)' ? 'Nullable(String)' : 'String';
  },
  prepare: (args, context) => {
    const root = context.server.userFilesPath;
    if (root === undefined) throw new ClickHouseError('NOT_IMPLEMENTED', 'The server has no directory for user files');
    const fallback = args[1];
    return ([path]) => {
      try {
        return stringFromBytes(readUserFile(root, textOf(path)));
      } catch (error) {
        if (fallback === undefined || !(error instanceof ClickHouseError)) throw error;
        return fallback.value;
      }
    };
  },
};

/** Functions that format rows, describe blocks of rows, or read files. */
export const ROW_FUNCTIONS: readonly ScalarFunction[] = [
  formatRowFunction('formatRow', true),
  formatRowFunction('formatRowNoNewline', false),
  blockFunction({
    name: 'blockSize', arguments: 0, result: () => 'UInt64',
    block: () => (_columns, rows) => new Array<bigint>(rows).fill(BigInt(rows)),
  }),
  blockFunction({
    name: 'blockSerializedSize', arguments: ANY_COUNT, result: () => 'UInt64',
    block: (args, context) => (columns, rows) => {
      const size = columns.reduce((total, values, index) =>
        values.reduce<number>((sum, value) => sum + storedSize(args[index]!.type, value, context), total), 0);
      return new Array<bigint>(rows).fill(BigInt(size));
    },
  }),
  blockFunction({
    name: 'dumpColumnStructure', arguments: 1, lowCardinality: 'keep', result: () => 'String',
    block: ([argument], context) => ([values], rows) => {
      const { type, constant } = argument!;
      const column = constant ? `Const(size = ${rows}, ${describeColumn(type, [argument!.value], context)})`
        : describeColumn(type, values!, context);
      return new Array<string>(rows).fill(`${type}, ${column}`);
    },
  }),
  file,
];
