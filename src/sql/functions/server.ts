import { hostname, release, type as systemType } from 'node:os';
import { statfsSync } from 'node:fs';
import { ERROR_CODES } from '../../error-codes.js';
import { SERVER_VERSION } from '../../error-classification.js';
import { plainType } from '../comparison-types.js';
import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { isEnumDataType } from '../../storage/enums.js';
import { fixedStringLength, isFixedStringDataType } from '../../storage/fixed-string.js';
import { blankValueForType, defaultValueForType } from '../../storage/merge-tree.js';
import {
  arrayElementDataType, escapeFileName, isArrayDataType, isDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  isDynamicValue, isVariantDataType, lowCardinalityElementDataType, mapKeyValueDataTypes, tupleFields, variantDataType, variantDataTypes, type DataType,
} from '../../storage/types.js';
import { catalogSetting, catalogValue } from '../settings-catalog.js';
import { illegalType, type FunctionArgument, type FunctionContext, type ScalarFunction } from './registry.js';
import {
  bytesOf, integerType, isDecimal, isFloat, isNativeNumber, literalType, numberReader, plainBigInt, plainNumber,
  requireConstantString, requireString, textOf,
} from './support.js';

export const SERVER_REVISION = 54_516;

function constantFunction(name: string, type: DataType, value: (context: FunctionContext) => unknown): ScalarFunction {
  return {
    name, arguments: 0, result: () => type,
    prepare: (_args, context) => { const result = value(context); return () => result; },
  };
}

function valueFunction(
  name: string, type: DataType, options: Partial<ScalarFunction>,
  evaluate: (args: readonly FunctionArgument[], context: FunctionContext) => (values: readonly unknown[], row: object) => unknown,
): ScalarFunction {
  return { name, arguments: 1, result: () => type, prepare: evaluate, ...options };
}

/** The key of the shared state with the columns of a table, for hasColumnInTable. */
export const tableColumnsKey = (database: string, table: string): string => `columns ${JSON.stringify([database, table])}`;

const errorNames = new Map<number, string>(Object.entries(ERROR_CODES).map(([name, code]) => [code, name]));

function fixedWidth(type: DataType): number | undefined {
  const integer = integerType(type);
  if (integer !== undefined) return integer.bits / 8;
  if (type === 'Float64') return 8;
  if (type === 'Float32') return 4;
  if (type === 'BFloat16') return 2;
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return decimal.width / 8;
  if (type === 'Date') return 2;
  if (type === 'Date32' || /^DateTime\b/.test(type) || type === 'IPv4' || type === 'Time') return 4;
  if (/^(?:DateTime64|Time64)\b/.test(type) || type.startsWith('Interval')) return 8;
  if (type === 'UUID' || type === 'IPv6') return 16;
  if (type.startsWith('Enum8')) return 1;
  if (type.startsWith('Enum16')) return 2;
  if (isFixedStringDataType(type)) return fixedStringLength(type);
  return undefined;
}

/** Bytes that a value takes in memory, as ClickHouse's byteSize counts them. */
export function valueByteSize(value: unknown, type: DataType): number {
  if (type === 'Nothing') return 0;
  if (isLowCardinalityDataType(type)) return valueByteSize(value, lowCardinalityElementDataType(type) as DataType);
  if (isNullableDataType(type)) {
    const inner = type.slice('Nullable('.length, -1) as DataType;
    return 1 + valueByteSize(value ?? (inner === 'Nothing' ? null : defaultValueForType(inner)), inner);
  }
  const width = fixedWidth(type);
  if (width !== undefined) return width;
  if (type === 'String') return 8 + bytesOf(value).byteLength;
  if (isArrayDataType(type)) {
    const element = arrayElementDataType(type);
    let size = 8;
    for (const item of value as readonly unknown[]) size += valueByteSize(item, element);
    return size;
  }
  if (isTupleDataType(type)) {
    return tupleFields(type).reduce((size, field, index) => size + valueByteSize((value as readonly unknown[])[index], field.type), 0);
  }
  if (isMapDataType(type)) {
    const [key, item] = mapKeyValueDataTypes(type);
    return (value as readonly (readonly unknown[])[]).reduce((size, entry) =>
      size + valueByteSize(entry[0], key) + valueByteSize(entry[1], item), 8);
  }
  if (type === 'Dynamic' || type.startsWith('Dynamic(') || isVariantDataType(type)) {
    // The number of the type and the place of the value in the column of that type, then the value.
    return 9 + (isDynamicValue(value) && value.value !== null ? valueByteSize(value.value, value.type as DataType) : 0);
  }
  throw new ClickHouseError('NOT_IMPLEMENTED', `byteSize for type ${type} is not supported`);
}

function columnTypeName(type: DataType): string {
  if (isNullableDataType(type)) return `Nullable(${columnTypeName(type.slice('Nullable('.length, -1) as DataType)})`;
  if (isLowCardinalityDataType(type)) return `LowCardinality(${columnTypeName(lowCardinalityElementDataType(type) as DataType)})`;
  if (isArrayDataType(type)) return `Array(${columnTypeName(arrayElementDataType(type))})`;
  if (isTupleDataType(type)) return `Tuple(${tupleFields(type).map((field) => columnTypeName(field.type)).join(', ')})`;
  if (isMapDataType(type)) return `Map(${mapKeyValueDataTypes(type).map(columnTypeName).join(', ')})`;
  if (isVariantDataType(type)) return `Variant(${variantDataTypes(type).map(columnTypeName).join(', ')})`;
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return /^DateTime64|^Time64/.test(type) ? type : `Decimal${decimal.width}`;
  if (type === 'Date') return 'UInt16';
  if (type === 'Date32' || type === 'Time') return 'Int32';
  if (/^DateTime\b/.test(type)) return 'UInt32';
  if (/^DateTime64/.test(type)) return 'DateTime64';
  if (type.startsWith('Enum8')) return 'Int8';
  if (type.startsWith('Enum16')) return 'Int16';
  if (type.startsWith('Interval')) return 'Int64';
  if (type === 'Bool') return 'UInt8';
  return type;
}

/** Serialization streams of a value of the type, in the order in which ClickHouse writes them. */
function serializationStreams(type: DataType, path: readonly string[] = []): string[] {
  const shown = (...tail: string[]) => `{${[...path, ...tail].join(', ')}}`;
  if (isNullableDataType(type)) {
    return [shown('NullMap'), ...serializationStreams(type.slice('Nullable('.length, -1) as DataType, [...path, 'NullableElements'])];
  }
  if (isArrayDataType(type)) {
    return [shown('ArraySizes'), ...serializationStreams(arrayElementDataType(type), [...path, 'ArrayElements'])];
  }
  if (isMapDataType(type)) {
    const [key, value] = mapKeyValueDataTypes(type);
    return [shown('ArraySizes'), ...serializationStreams(key, [...path, 'ArrayElements', 'TupleElement(keys)']),
      ...serializationStreams(value, [...path, 'ArrayElements', 'TupleElement(values)'])];
  }
  if (isTupleDataType(type)) {
    return tupleFields(type).flatMap((field, index) =>
      serializationStreams(field.type, [...path, `TupleElement(${field.name ?? index + 1})`]));
  }
  if (type === 'String') return [shown('InlinedStringSizes()'), shown('Regular')];
  if (isLowCardinalityDataType(type)) {
    return [shown('DictionaryKeys', 'Regular'), shown('DictionaryIndexes')];
  }
  return [shown('Regular')];
}

const BAR_PARTS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉', '█'];

function barText(value: number, minimum: number, maximum: number, width: number): string {
  if (Number.isNaN(value) || value < minimum) return '';
  if (value >= maximum) return '█'.repeat(Math.trunc(width));
  const eighths = Math.trunc((value - minimum) / (maximum - minimum) * width * 8);
  return '█'.repeat(Math.trunc(eighths / 8)) + BAR_PARTS[eighths % 8]!;
}

/** Width of text in a terminal cell grid. Control characters take no space and wide characters take two cells. */
export function visibleTextWidth(text: string): number {
  let width = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    if (code < 0x20 || code >= 0x7f && code < 0xa0 || /\p{Mn}|\p{Me}|\p{Cf}/u.test(character)) continue;
    width += code >= 0x1100 && (code <= 0x115f || code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f ||
      code >= 0xac00 && code <= 0xd7a3 || code >= 0xf900 && code <= 0xfaff || code >= 0xfe30 && code <= 0xfe6f ||
      code >= 0xff00 && code <= 0xff60 || code >= 0xffe0 && code <= 0xffe6 || code >= 0x1f300 && code <= 0x1f64f ||
      code >= 0x1f900 && code <= 0x1f9ff || code >= 0x20000 && code <= 0x3fffd) ? 2 : 1;
  }
  return width;
}

function sleepFunction(name: string, eachRow: boolean): ScalarFunction {
  return {
    name, arguments: 1, constants: [0],
    result: (args, context) => {
      const type = args[0]!.type;
      if (!isFloat(type) && (integerType(type) === undefined || integerType(type)!.signed)) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'A value of illegal type was provided as 1st argument ' +
          `'seconds' to function '${context.name}'. Expected: UInt* or Float*, got: ${args[0]!.declaredType}`);
      }
      return 'UInt8';
    },
    prepare: (args, context) => {
      const seconds = plainNumber(args[0]!.value);
      if (!Number.isFinite(seconds) || seconds < 0) {
        throw new ClickHouseError('BAD_ARGUMENTS', 'Cannot sleep infinite or NaN time (not implemented)');
      }
      const limit = Number(context.setting('function_sleep_max_microseconds_per_block') ?? 3_000_000);
      let total = 0;
      let done = false;
      return () => {
        if (!eachRow && done) return 0;
        done = true;
        total += seconds;
        if (limit > 0 && total * 1e6 > limit) {
          throw new ClickHouseError('TOO_SLOW',
            `The maximum sleep time is ${limit} microseconds. Requested: ${Math.trunc(total * 1e6)} microseconds`);
        }
        if (seconds > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
        return 0;
      };
    },
  };
}

function diskFunction(name: string, field: 'blocks' | 'bfree' | 'bavail'): ScalarFunction {
  return constantFunction(name, 'UInt64', () => {
    const disk = statfsSync('.', { bigint: true });
    return disk[field] * disk.bsize;
  });
}

function settingFunction(name: string, kind: 'server' | 'mergeTree'): ScalarFunction {
  const read = (args: readonly FunctionArgument[], context: FunctionContext) => {
    const setting = requireConstantString(args, 0, context);
    const entry = catalogSetting(kind, setting);
    if (entry === undefined) throw new ClickHouseError('UNKNOWN_SETTING', `Unknown setting '${setting}'`);
    return catalogValue(entry.type, entry.default);
  };
  return {
    name, arguments: 1, constants: [0],
    result: (args, context) => {
      const value = read(args, context);
      const type = literalType(value);
      const signed = catalogSetting(kind, textOf(args[0]!.value))!.type.startsWith('Int');
      return signed && type.startsWith('UInt') ? literalType(-(value as bigint) - 1n) : type;
    },
    prepare: (args, context) => { const value = read(args, context); return () => value; },
  };
}

function emptyArrayFunction(element: DataType): ScalarFunction {
  return constantFunction(`emptyArray${element}`, `Array(${element})`, () => []);
}

/** The names of the types of PostgreSQL by their OID. All others have the name of the type text. */
const POSTGRESQL_TYPES: Readonly<Record<string, string>> = {
  16: 'boolean', 17: 'bytea', 18: 'character', 19: 'name', 20: 'bigint', 21: 'smallint', 23: 'integer', 26: 'oid', 700: 'real',
  701: 'double precision', 1000: 'boolean[]', 1005: 'smallint[]', 1007: 'integer[]', 1009: 'text[]', 1016: 'bigint[]', 1021: 'real[]',
  1022: 'double precision[]', 1042: 'character', 1043: 'character varying', 1082: 'date', 1114: 'timestamp without time zone',
  1115: 'timestamp without time zone[]', 1182: 'date[]', 1184: 'timestamp with time zone', 1231: 'numeric[]', 1700: 'numeric', 2950: 'uuid',
  2951: 'uuid[]', 3904: 'int4range', 3905: 'int4multirange', 3906: 'numrange', 3907: 'nummultirange', 3910: 'tsrange', 3911: 'tsmultirange',
  3912: 'tstzrange', 3913: 'tstzmultirange', 3914: 'daterange', 3915: 'datemultirange', 3926: 'int8range', 3927: 'int8multirange',
  40000: 'mood',
};

function postgresqlTypeName(oid: unknown, modifier: unknown): string {
  const name = POSTGRESQL_TYPES[String(oid)] ?? 'text';
  if (!name.startsWith('numeric') || modifier === null || Number(modifier) < 4) return name;
  const packed = Number(modifier) - 4;
  return name.replace('numeric', `numeric(${packed >>> 16},${packed & 0xffff})`);
}

const MYSQL_VARIABLES: Readonly<Record<string, string | number>> = {
  max_allowed_packet: 67_108_864, version: '5.7.30', version_comment: '', transaction_isolation: 'READ-UNCOMMITTED',
  query_cache_size: 0, query_cache_type: 0,
};

export const SERVER_FUNCTIONS: readonly ScalarFunction[] = [
  constantFunction('version', 'String', () => SERVER_VERSION),
  constantFunction('displayName', 'String', () => hostname()),
  constantFunction('hostName', 'String', () => hostname()),
  constantFunction('FQDN', 'String', () => hostname()),
  constantFunction('currentUser', 'String', (context) => context.user),
  constantFunction('authenticatedUser', 'String', (context) => context.user),
  constantFunction('uptime', 'UInt32', (context) => Math.trunc((Date.now() - context.server.startedAt) / 1000)),
  constantFunction('zookeeperSessionUptime', 'UInt32', () => 0),
  constantFunction('serverUUID', 'UUID', (context) => context.server.uuid),
  constantFunction('tcpPort', 'UInt16', (context) => context.server.ports.tcp_port ?? 0),
  constantFunction('buildId', 'String', () => ''),
  constantFunction('revision', 'UInt32', () => SERVER_REVISION),
  constantFunction('queryID', 'String', (context) => context.queryId),
  constantFunction('currentQueryID', 'String', (context) => context.queryId),
  constantFunction('initialQueryID', 'String', (context) => context.queryId),
  constantFunction('initialQueryStartTime', 'DateTime', (context) => Number(context.queryTime / 1_000_000_000n)),
  constantFunction('getOSKernelVersion', 'String', () => `${systemType()} ${release()}`),
  constantFunction('shardNum', 'UInt32', () => 0),
  constantFunction('shardCount', 'UInt32', () => 0),
  constantFunction('hasThreadFuzzer', 'UInt8', () => 0),
  constantFunction('tid', 'UInt64', () => BigInt(process.pid)),
  constantFunction('currentProfiles', 'Array(String)', () => ['default']),
  constantFunction('enabledProfiles', 'Array(String)', () => ['default']),
  constantFunction('defaultProfiles', 'Array(String)', () => ['default']),
  constantFunction('currentRoles', 'Array(String)', () => []),
  constantFunction('enabledRoles', 'Array(String)', () => []),
  constantFunction('defaultRoles', 'Array(String)', () => []),
  constantFunction('currentHandler', 'String', () => ''),
  constantFunction('currentRequestURL', 'String', () => '/'),
  constantFunction('transactionID', 'Tuple(UInt64, UInt64, UUID, Int64)', () => [0n, 0n, 0n, 0n]),
  constantFunction('transactionLatestSnapshot', 'UInt64', () => 0n),
  constantFunction('transactionOldestSnapshot', 'UInt64', () => 0n),
  diskFunction('filesystemCapacity', 'blocks'),
  diskFunction('filesystemAvailable', 'bavail'),
  diskFunction('filesystemUnreserved', 'bfree'),
  settingFunction('getServerSetting', 'server'),
  settingFunction('getMergeTreeSetting', 'mergeTree'),
  sleepFunction('sleep', false),
  sleepFunction('sleepEachRow', true),
  ...(['UInt8', 'UInt16', 'UInt32', 'UInt64', 'Int8', 'Int16', 'Int32', 'Int64', 'Float32', 'Float64', 'Date', 'DateTime',
    'String'] as const).map(emptyArrayFunction),
  {
    name: 'emptyArrayToSingle', arguments: 1, lowCardinality: 'keep',
    result: (args, context) => {
      if (!isArrayDataType(args[0]!.type)) throw illegalType(context, args[0]!.declaredType, 0, 'Array');
      return args[0]!.type;
    },
    prepare: (args) => {
      const missing = blankValueForType(arrayElementDataType(args[0]!.type as `Array(${string})`));
      return ([array]) => (array as readonly unknown[]).length === 0 ? [missing] : array;
    },
  },
  {
    name: 'replicate', arguments: [2, Infinity], nulls: 'custom', lowCardinality: 'full',
    result: (args, context) => {
      args.slice(1).forEach((argument, index) => {
        if (!isArrayDataType(argument.type)) throw illegalType(context, argument.declaredType, index + 1, 'Array');
      });
      return `Array(${args[0]!.declaredType})` as DataType;
    },
    prepare: () => (values) => (values[1] as readonly unknown[]).map(() => values[0]),
  },
  valueFunction('connectionId', 'UInt64', { arguments: 0 }, () => () => 0n),
  {
    name: 'getSettingOrDefault', arguments: 2, constants: [0, 1], nulls: 'custom',
    result: (args, context) => {
      const value = context.setting(requireConstantString(args, 0, context));
      return value === undefined ? args[1]!.declaredType : literalType(value);
    },
    prepare: (args, context) => {
      const value = context.setting(requireConstantString(args, 0, context)) ?? args[1]!.value;
      return () => value;
    },
  },
  {
    name: 'current_setting', arguments: 1, constants: [0],
    result: () => 'String',
    prepare: (args, context) => {
      throw new ClickHouseError('UNKNOWN_SETTING',
        `Unrecognized configuration parameter "${requireConstantString(args, 0, context)}"`);
    },
  },
  {
    name: 'getMacro', arguments: 1, constants: [0],
    result: (args) => {
      if (args[0]!.type !== 'String') throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'The argument of function getMacro must have String type');
      return 'String';
    },
    prepare: (args, context) => {
      throw new ClickHouseError('NO_ELEMENTS_IN_CONFIG', `No macro ${requireConstantString(args, 0, context)} in config`);
    },
  },
  {
    name: 'getClientHTTPHeader', arguments: [0, Infinity], nulls: 'custom', result: () => 'String',
    prepare: () => {
      throw new ClickHouseError('FUNCTION_NOT_ALLOWED',
        'The function getClientHTTPHeader requires setting `allow_get_client_http_header` to be enabled.');
    },
  },
  {
    name: 'getServerPort', arguments: 1, constants: [0], result: () => 'UInt16',
    prepare: (args, context) => {
      const name = requireConstantString(args, 0, context);
      const port = context.server.ports[name];
      if (port === undefined) throw new ClickHouseError('CLUSTER_DOESNT_EXIST', `There is no port named ${name}`);
      return () => port;
    },
  },
  {
    name: 'globalVariable', arguments: 1,
    result: ([variable]) => {
      if (!variable!.constant || variable!.type !== 'String') {
        throw new ClickHouseError('BAD_ARGUMENTS', 'Argument of function globalVariable must be constant string');
      }
      return typeof (MYSQL_VARIABLES[textOf(variable!.value).toLowerCase()] ?? 0) === 'string' ? 'String' : 'Int32';
    },
    prepare: (args, context) => {
      const value = MYSQL_VARIABLES[requireConstantString(args, 0, context).toLowerCase()] ?? 0;
      return () => value;
    },
  },
  valueFunction('pgTableIsVisible', 'UInt8', { nulls: 'custom' }, () => () => 1),
  valueFunction('pgGetUserById', 'String', { nulls: 'custom' }, () => () => 'default'),
  valueFunction('format_type', 'String', {
    arguments: 2, nulls: 'custom',
    result: (args, context) => {
      const isMissing = ({ type }: FunctionArgument): boolean => type === 'Nothing' || type === 'Nullable(Nothing)';
      const wrong = args.findIndex((argument) => !isMissing(argument) && integerType(plainType(argument.type)) === undefined);
      if (wrong >= 0) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `${wrong === 0 ? 'First' : 'Second'} argument of function ${context.name} must be ` +
          `an integer type ${wrong === 0 ? 'OID' : 'modifier'}, got ${args[wrong]!.declaredType}`);
      }
      return isNullableDataType(args[0]!.type) || isMissing(args[0]!) ? 'Nullable(String)' : 'String';
    },
  }, () => ([oid, modifier]) => oid === null ? null : postgresqlTypeName(oid, modifier)),
  valueFunction('currentSchemas', 'Array(String)', {
    result: (args) => {
      if (args[0]!.type !== 'Bool') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'Argument for function currentSchemas must be bool');
      }
      return 'Array(String)';
    },
  }, (_args, context) => () => [context.database]),
  valueFunction('errorCodeToName', 'LowCardinality(String)' as DataType, {
    result: (args, context) => {
      if (integerType(args[0]!.type) === undefined) throw illegalType(context, args[0]!.declaredType, 0, 'an integer');
      return 'LowCardinality(String)' as DataType;
    },
  }, () => ([code]) => Number(code) === 0 ? 'OK' : errorNames.get(Number(code)) ?? ''),
  valueFunction('ignore', 'UInt8', { arguments: [0, Infinity], nulls: 'custom', lowCardinality: 'full' }, () => () => 0),
  valueFunction('indexHint', 'UInt8', { arguments: [0, Infinity], nulls: 'custom', lowCardinality: 'full' }, () => () => 1),
  valueFunction('isConstant', 'UInt8', { nulls: 'custom', lowCardinality: 'full' }, (args) => {
    const constant = Number(args[0]!.constant);
    return () => constant;
  }),
  {
    name: 'identity', arguments: 1, nulls: 'custom', lowCardinality: 'keep',
    result: (args) => args[0]!.declaredType, prepare: () => ([value]) => value,
  },
  {
    name: 'throwIf', arguments: [1, 2],
    result: (args, context) => {
      if (!isNativeNumber(args[0]!.type) && integerType(args[0]!.type) === undefined) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `First argument of function throwIf must be a number (passed: ${args[0]!.declaredType})`);
      }
      if (args.length > 1) requireConstantString(args, 1, context);
      return 'UInt8';
    },
    prepare: (args, context) => {
      const message = args.length > 1 ? textOf(args[1]!.value) : `Value passed to '${context.name}' function is non-zero`;
      return ([value]) => {
        if (value !== 0 && value !== 0n && value !== false) {
          throw new ClickHouseError('FUNCTION_THROW_IF_VALUE_IS_NON_ZERO', message);
        }
        return 0;
      };
    },
  },
  valueFunction('toColumnTypeName', 'String', { nulls: 'custom', lowCardinality: 'full' }, (args) => {
    const name = columnTypeName(args[0]!.declaredType);
    const text = args[0]!.constant ? `Const(${name})` : name;
    return () => text;
  }),
  valueFunction('getTypeSerializationStreams', 'Array(String)', { nulls: 'custom', lowCardinality: 'full' }, (args) => {
    let type = isNullableDataType(args[0]!.declaredType) ? plainType(args[0]!.declaredType) : args[0]!.declaredType;
    if (type === 'String' && args[0]!.constant) {
      const text = textOf(args[0]!.value);
      if (!isDataType(text)) throw new ClickHouseError('UNKNOWN_TYPE', `Unknown data type family: ${text}`);
      type = text as DataType;
    }
    const streams = serializationStreams(type);
    return () => streams;
  }),
  {
    name: 'defaultValueOfArgumentType', arguments: 1, nulls: 'custom', lowCardinality: 'keep',
    result: (args) => args[0]!.declaredType,
    prepare: (args) => { 
      const type = args[0]!.declaredType;
      const value = defaultValueForType(type);
      return () => value;
     },
  },
  {
    name: 'defaultValueOfTypeName', arguments: 1,
    result: (args) => {
      if (!args[0]!.constant || args[0]!.type !== 'String') {
        throw new ClickHouseError('ILLEGAL_COLUMN', 'The argument of function defaultValueOfTypeName must be a constant string describing type');
      }
      const type = textOf(args[0]!.value);
      if (!isDataType(type)) throw new ClickHouseError('UNKNOWN_TYPE', `Unknown data type family: ${type}`);
      return isVariantDataType(type) ? variantDataType(variantDataTypes(type)) : type.replace(/,\s*/g, ', ') as DataType;
    },
    prepare: (_args, _context, type) => { const value = defaultValueForType(type); return () => value; },
  },
  valueFunction('byteSize', 'UInt64', { arguments: [0, Infinity], nulls: 'custom', lowCardinality: 'full' }, (args) => (values) =>
    BigInt(values.reduce<number>((size, value, index) => size + (args[index]!.type === 'Nullable(Nothing)' ? 1 :
      valueByteSize(value, args[index]!.type)), 0))),
  {
    name: 'visibleWidth', arguments: 1, nulls: 'custom', lowCardinality: 'full', result: () => 'UInt64',
    prepare: (args, context) => ([value]) => BigInt(value === null ? 4 : visibleTextWidth(textOf(context.text(value, args[0]!.type)))),
  },
  {
    name: 'bar', arguments: [3, 4],
    result: (args) => {
      if (args.some(({ type }) => !isNativeNumber(type) && !isDecimal(type))) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'All arguments for function bar must be numeric');
      }
      return 'String';
    },
    prepare: (args) => {
      const readers = args.map(({ type }) => numberReader(type));
      return (values) => {
        const [value, minimum, maximum, width = 80] = values.map((item, index) => readers[index]!(item));
        if (width < 1) throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', "Argument 'max_width' must be >= 1");
        if (width > 1000) throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', "Argument 'max_width' must be <= 1000");
        return barText(value!, minimum!, maximum!, width);
      };
    },
  },
  {
    name: 'isDecimalOverflow', arguments: [1, 2], result: (args, context) => {
      if (!isDecimal(args[0]!.type)) throw illegalType(context, args[0]!.declaredType, 0, 'Decimal');
      return 'UInt8';
    },
    prepare: (args) => {
      const own = decimalTypeInfo(args[0]!.type)!;
      return ([value, precision]) => {
        const digits = precision === undefined ? own.precision : Number(precision);
        const limit = 10n ** BigInt(digits);
        return Number((value as bigint) >= limit || (value as bigint) <= -limit);
      };
    },
  },
  {
    name: 'countDigits', arguments: 1,
    result: (args) => {
      if (integerType(args[0]!.type) === undefined && !isDecimal(args[0]!.type)) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'x' to function " +
          `'countDigits'. Expected: (U)Int* or Decimal, got: ${args[0]!.declaredType}`);
      }
      return 'UInt8';
    },
    prepare: () => ([value]) => {
      const number = plainBigInt(value);
      return (number < 0n ? -number : number).toString().length;
    },
  },
  {
    name: 'getSizeOfEnumType', arguments: 1,
    result: (args) => {
      if (!isEnumDataType(args[0]!.type)) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'The argument for function getSizeOfEnumType must be Enum');
      }
      return args[0]!.type.startsWith('Enum8') ? 'UInt8' : 'UInt16';
    },
    prepare: (args) => {
      const size = args[0]!.type.match(/'(?:[^'\\]|\\.)*'\s*=/g)?.length ?? 0;
      return () => size;
    },
  },
  valueFunction('getMaxTableNameLengthForDatabase', 'UInt64', {
    result: (args, context) => { requireString(args, 0, context); return 'UInt64'; },
  }, () => ([database]) => {
    const name = textOf(database);
    if (name === '') throw new ClickHouseError('INCORRECT_DATA', "Incorrect name for a database. It shouldn't be empty");
    // A file name has at most 255 characters. The rest is for the UUID and the end of the name of a deleted table.
    return BigInt(213 - escapeFileName(name).length);
  }),
  {
    name: 'predictXGBoost', arguments: [0, Infinity], nulls: 'custom',
    result: (_args, context) => {
      if (![true, 1, 1n].includes(context.setting('enable_xgboost') as boolean)) {
        throw new ClickHouseError('SUPPORT_IS_DISABLED', "Function 'predictXGBoost' is experimental. Set `enable_xgboost = 1` to enable it");
      }
      throw new ClickHouseError('NOT_IMPLEMENTED', 'Function predictXGBoost is not supported, because there are no dictionaries with an XGBoost model');
    },
    prepare: () => () => null,
  },
  {
    name: 'hasColumnInTable', arguments: 3,
    result: (args) => {
      const wrong = args.findIndex(({ constant, type }) => !constant || type !== 'String');
      if (wrong >= 0) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `${['First', 'Second', 'Third'][wrong]} argument for function hasColumnInTable must be const String`);
      }
      return 'UInt8';
    },
    prepare: (args, context) => {
      const [database, table, column] = args.map(({ value }) => textOf(value)) as [string, string, string];
      const columns = context.shared(tableColumnsKey(database, table), (): ReadonlySet<string> => {
        throw new ClickHouseError('UNKNOWN_TABLE', `Table ${database}.${table} does not exist`);
      });
      const found = Number(columns.has(column));
      return () => found;
    },
  },
  valueFunction('logTrace', 'UInt8', { constants: [0] }, () => () => 0),
  valueFunction('rowNumberInAllBlocks', 'UInt64', { arguments: 0, volatile: true }, () => { let row = 0n; return () => row++; }),
  valueFunction('rowNumberInBlock', 'UInt64', { arguments: 0, volatile: true }, (_args, context) => {
    let row = 0n;
    const size = BigInt(context.setting('max_block_size') as bigint ?? 65_409n);
    return () => row++ % size;
  }),
  valueFunction('blockNumber', 'UInt64', { arguments: 0, volatile: true }, (_args, context) => {
    let row = 0n;
    const size = BigInt(context.setting('max_block_size') as bigint ?? 65_409n);
    return () => 1n + row++ / size;
  }),
  {
    name: 'transform', arguments: [3, 4], constants: [1, 2], nulls: 'custom', lowCardinality: 'full',
    result: (args, context) => transformTypes(args, context).result,
    prepare: (args, context) => {
      const types = transformTypes(args, context);
      const from = args[1]!.value as readonly unknown[];
      const to = args[2]!.value as readonly unknown[];
      if (from.length !== to.length) {
        throw new ClickHouseError('BAD_ARGUMENTS', "Second and third arguments of function 'transform' must be arrays of same size");
      }
      const elementKey = context.cast(arrayElementDataType(args[1]!.type as `Array(${string})`), types.key);
      const inputKey = context.cast(args[0]!.type, types.key);
      const target = context.cast(arrayElementDataType(args[2]!.type as `Array(${string})`), types.result);
      const fallbackType = args[3]?.type ?? args[0]!.type;
      const fallback = context.cast(fallbackType, types.result);
      const mapping = new Map<string, unknown>();
      const keyText = (value: unknown) => value === null ? '\0' : `=${bytesKey(value)}`;
      from.forEach((value, index) => {
        const key = keyText(value === null ? null : elementKey(value));
        if (!mapping.has(key)) mapping.set(key, to[index] === null ? null : target(to[index]));
      });
      return (values) => {
        const key = keyText(values[0] === null ? null : inputKey(values[0]));
        if (mapping.has(key)) return mapping.get(key);
        const other = args.length === 4 ? values[3] : values[0];
        return other === null ? null : fallback(other);
      };
    },
  },
];

function bytesKey(value: unknown): string {
  if (value instanceof Uint8Array) return Buffer.from(value).toString('latin1') + '\u0100';
  return Array.isArray(value) ? JSON.stringify(value, (_key, item: unknown) => typeof item === 'bigint' ? `${item}n` : item) : String(value);
}

function transformTypes(args: readonly FunctionArgument[], context: FunctionContext): { key: DataType; result: DataType } {
  const signature = () => new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'Function transform has signature: ' +
    'transform(T, Array(T), Array(U), U) -> U; or transform(T, Array(T), Array(T)) -> T; where T and U are types');
  if (!isArrayDataType(args[1]!.type) || !isArrayDataType(args[2]!.type)) throw signature();
  const fromElement = arrayElementDataType(args[1]!.type);
  const toElement = arrayElementDataType(args[2]!.type);
  if (toElement === 'Nullable(Nothing)' || fromElement === 'Nullable(Nothing)') throw signature();
  const key = context.commonType([args[0]!.type, fromElement]);
  const result = context.commonType([toElement, args[3]?.type ?? args[0]!.type]);
  if (key === undefined || result === undefined || /^(?:Variant|Dynamic)/.test(key) || /^(?:Variant|Dynamic)/.test(result)) throw signature();
  return { key, result };
}
