import { ClickHouseError } from '../error-definitions.js';
import type { CompressionCodec, DataType } from '../storage/types.js';
import {
  arrayElementDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType, isTupleDataType, isVariantDataType, mapKeyValueDataTypes,
  tupleFields, variantDataTypes,
} from '../storage/types.js';
import { quoteText } from './definition-text.js';
import type { StatementCursor } from './statement-cursor.js';

type CodecArgument = string | number;

/** An element of a CODEC clause. */
export interface CodecCall {
  readonly name: string;
  readonly arguments?: readonly CodecArgument[];
}

/** Codecs that the storage does not have use this one. The definition of the table still shows what the user wrote. */
const REPLACEMENT_CODEC: CompressionCodec = { method: 'ZSTD', level: 3 };
const GENERIC = new Set(['LZ4', 'LZ4HC', 'ZSTD', 'Default', 'Multiple', 'ZXC']);
const FLOAT_ONLY = new Set(['FPC', 'SZ3', 'PCO', 'ALP']);
const EXPERIMENTAL: Readonly<Record<string, string>> = { Quantized: 'enable_quantized_codec' };
const BETA: Readonly<Record<string, string>> = { ALP: 'enable_alp_codec' };
const NAMES = ['NONE', 'LZ4', 'LZ4HC', 'ZSTD', 'Delta', 'DoubleDelta', 'Gorilla', 'T64', 'GCD', 'FPC', 'Default', 'AES_128_GCM_SIV',
  'AES_256_GCM_SIV', 'SZ3', 'PCO', 'ALP', 'ZXC', 'Quantized'];
const NAMES_BY_LOWER_CASE = new Map(NAMES.map((name) => [name.toLowerCase(), name]));

/** Reads `(Delta, ZSTD(3))` after the word CODEC. */
export function parseCodecs(cursor: StatementCursor): readonly CodecCall[] {
  cursor.expectSymbol('(');
  const calls: CodecCall[] = [];
  do {
    const name = cursor.identifier();
    if (!cursor.symbol('(')) {
      calls.push({ name });
      continue;
    }
    const args: CodecArgument[] = [];
    if (!cursor.symbol(')')) {
      do {
        if (cursor.peek().kind === 'string') args.push(cursor.string());
        else args.push((cursor.operator('-') ? -1 : 1) * cursor.number());
      } while (cursor.symbol(','));
      cursor.expectSymbol(')');
    }
    calls.push({ name, arguments: args });
  } while (cursor.symbol(','));
  cursor.expectSymbol(')');
  return calls;
}

const bad = (message: string) => new ClickHouseError('BAD_ARGUMENTS', message);
const illegalParameter = (message: string) => new ClickHouseError('ILLEGAL_CODEC_PARAMETER', message);

/** Checks the codecs of a column. `text` is what the server shows for them. */
export function compileCodecs(
  calls: readonly CodecCall[], type: DataType | undefined, allowSuspicious = false, enabled: (setting: string) => boolean = () => false,
): { readonly codec: CompressionCodec; readonly text: string } {
  const leaves = type === undefined ? [] : leafTypes(type);
  const names: string[] = [];
  const texts = calls.map((call) => {
    const name = NAMES_BY_LOWER_CASE.get(call.name.toLowerCase());
    if (name === undefined) throw new ClickHouseError('UNKNOWN_CODEC', `Unknown codec family: ${call.name}.`);
    const beta = BETA[name];
    if (beta !== undefined && !enabled(beta)) {
      throw bad(`Codec ${name} is in beta and not yet recommended for production use. You can enable it with the '${beta}' setting.`);
    }
    const experimental = EXPERIMENTAL[name];
    if (experimental !== undefined && !enabled(experimental)) {
      throw bad(`Codec ${name} is experimental and not meant to be used in production. You can enable it with the '${experimental}' setting.`);
    }
    names.push(name);
    let text = codecText(name, call.arguments, undefined);
    for (const leaf of leaves) {
      checkCodecType(name, leaf);
      text = codecText(name, call.arguments, leaf);
    }
    return text;
  });
  const text = texts.join(', ');
  if (!allowSuspicious) checkCombination(names, text, leaves);
  const [first] = calls;
  if (names.length === 1 && names[0] === 'NONE') return { codec: { method: 'NONE' }, text };
  if (names.length === 1 && names[0] === 'ZSTD') {
    const level = first?.arguments?.[0] ?? 1;
    return { codec: { method: 'ZSTD', level: level === 0 ? 3 : Math.max(1, Number(level)) }, text };
  }
  return { codec: REPLACEMENT_CODEC, text };
}

function checkCombination(names: readonly string[], text: string, types: readonly string[]): void {
  const note = "(Note: you can enable setting 'allow_suspicious_codecs' to skip this check).";
  if (names.length > 1 && names.includes('NONE')) {
    throw bad(`It does not make sense to have codec NONE along with other compression codecs: ${text}. ${note}`);
  }
  if (names.slice(0, -1).some((name) => GENERIC.has(name))) {
    throw bad(`The combination of compression codecs ${text} is meaningless, because it does not make sense to apply any transformations ` +
      `after generic compression algorithm. ${note}`);
  }
  if (names.every((name) => name === 'Delta' || name === 'GCD')) {
    throw bad(`Compression codec ${text} does not compress anything. You may want to add generic compression algorithm after other ` +
      `transformations, like: ${text}, LZ4. ${note}`);
  }
  if (names.some((name) => name === 'Gorilla') && types.some((type) => !isFloat(type))) {
    throw bad(`The combination of compression codecs ${text} is meaningless, because it does not make sense to apply a floating-point ` +
      `time series codec to non-floating-point columns ${note}`);
  }
}

function isFloat(type: string): boolean {
  return /^B?Float/.test(type);
}

/** The types of the values that reach the codec. */
function leafTypes(type: DataType): readonly string[] {
  const inner = /^Nullable\(([\s\S]*)\)$/.exec(type)?.[1];
  if (inner !== undefined) return leafTypes(inner as DataType);
  if (isArrayDataType(type)) return leafTypes(arrayElementDataType(type));
  if (isMapDataType(type)) return mapKeyValueDataTypes(type).flatMap(leafTypes);
  if (isTupleDataType(type)) return tupleFields(type).flatMap((field) => leafTypes(field.type));
  if (isVariantDataType(type)) return variantDataTypes(type).flatMap(leafTypes);
  // The codec applies to the numbers of the dictionary.
  if (isLowCardinalityDataType(type)) return [];
  return [type];
}

const SIZES: readonly (readonly [RegExp, number])[] = [
  [/^(?:U?Int8|Bool|Enum8)\b/, 1], [/^(?:U?Int16|Enum16|Date|BFloat16)(?!\w)/, 2],
  [/^(?:U?Int32|Float32|Date32|DateTime|IPv4|Time)(?!\w)/, 4], [/^(?:U?Int64|Float64|DateTime64|Time64|Interval\w+)/, 8],
  [/^(?:U?Int128|UUID|IPv6)/, 16], [/^U?Int256/, 32],
];

function valueSize(type: string): number | undefined {
  const fixed = /^FixedString\((\d+)\)$/.exec(type);
  if (fixed !== null) return Number(fixed[1]);
  const decimal = /^Decimal\((\d+)/.exec(type);
  if (decimal !== null) return Number(decimal[1]) <= 9 ? 4 : Number(decimal[1]) <= 18 ? 8 : Number(decimal[1]) <= 38 ? 16 : 32;
  return SIZES.find(([pattern]) => pattern.test(type))?.[1];
}

function checkCodecType(name: string, type: string): void {
  const size = valueSize(type);
  if (name === 'T64' && !/^(?:U?Int(?:8|16|32|64)|Bool|Enum|Date|DateTime|Decimal|Time|IPv4)/.test(type)) {
    throw new ClickHouseError('ILLEGAL_SYNTAX_FOR_CODEC_TYPE', `T64 codec is not supported for specified type ${type}.`);
  }
  if (name === 'GCD' && !/^(?:U?Int|Decimal|Date|Time|Bool|Enum)/.test(type)) {
    throw bad(`Codec GCD cannot be applied to column ${type} because it can only be used with Int*, UInt*, Decimal*, Date* or DateTime* types.`);
  }
  if (FLOAT_ONLY.has(name) && name !== 'PCO' && name !== 'ALP' && !isFloat(type)) {
    throw bad(`Codec '${name}' is not applicable for ${type} because the data type is not Float*.`);
  }
  if (name === 'DoubleDelta' && (size === undefined || type.startsWith('FixedString'))) {
    throw bad(`Codec DoubleDelta is not applicable for ${type} because the data type is not numeric.`);
  }
  if ((name === 'Delta' || name === 'Gorilla') && size === undefined) {
    throw bad(`Codec ${name} is not applicable for ${type} because the data type is not of fixed size.`);
  }
  if ((name === 'Delta' || name === 'Gorilla' || name === 'DoubleDelta') && ![1, 2, 4, 8].includes(size!)) {
    throw bad(`Codec ${name} is only applicable for data types of size 1, 2, 4, 8 bytes. Given type ${type}.`);
  }
}

function codecText(name: string, args: readonly CodecArgument[] | undefined, type: string | undefined): string {
  const given = args ?? [];
  const syntax = (message: string) => new ClickHouseError('ILLEGAL_SYNTAX_FOR_CODEC_TYPE', `${name} codec must have ${message}, given ${given.length}.`);
  const integer = (value: CodecArgument): number => {
    if (typeof value !== 'number') throw new ClickHouseError('BAD_GET', 'Bad get: has String, requested UInt64.');
    return value;
  };
  const size = () => {
    if (given.length > 1) throw syntax('1 parameter');
    const [value] = given;
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || value < 0) throw illegalParameter(`${name} codec argument must be unsigned integer.`);
    return value;
  };
  switch (name) {
    case 'Delta': {
      const bytes = size() ?? (type === undefined ? 1 : valueSize(type)!);
      if (![1, 2, 4, 8].includes(bytes)) throw illegalParameter(`Delta value for delta codec can be 1, 2, 4 or 8, given ${bytes}.`);
      return `Delta(${bytes})`;
    }
    case 'Gorilla':
    case 'DoubleDelta': {
      const bytes = size();
      if (bytes !== undefined && ![1, 2, 4, 8].includes(bytes)) {
        throw illegalParameter(`Argument value for ${name} codec can be 1, 2, 4 or 8, given ${bytes}.`);
      }
      return name === 'Gorilla' ? `Gorilla(${bytes ?? (type === undefined ? 1 : valueSize(type)!)})` : name;
    }
    case 'FPC': {
      if (given.length > 2) throw syntax('from 0 to 2 parameters');
      const level = given[0] === undefined ? 12 : integer(given[0]);
      if (level < 1 || level > 28) throw illegalParameter("Codec 'FPC' level must be between 1 and 28.");
      if (given[1] !== undefined && given[1] !== 4 && given[1] !== 8) {
        throw illegalParameter(`Float size for codec 'FPC' can be 4 or 8, given ${given[1]}.`);
      }
      return `FPC(${level})`;
    }
    case 'LZ4HC': {
      if (given.length > 1) throw syntax('1 parameter');
      return `LZ4HC(${given[0] === undefined ? 0 : integer(given[0])})`;
    }
    case 'ZSTD': {
      if (given.length > 2) throw syntax('1 or 2 parameters');
      const level = given[0] === undefined ? 1 : integer(given[0]);
      if (level > 22) throw illegalParameter(`ZSTD codec can't have level more than 22, given ${level}.`);
      const windowLog = given[1] === undefined ? undefined : integer(given[1]);
      if (windowLog !== undefined && windowLog !== 0 && (windowLog < 10 || windowLog > 31)) {
        throw illegalParameter(`ZSTD codec can't have window log more than 31 and lower than 10, given ${windowLog}.`);
      }
      return `ZSTD(${level}${windowLog === undefined ? '' : ', ' + windowLog})`;
    }
    case 'T64': {
      if (given.length > 1) throw syntax('1 parameter');
      const [variant] = given;
      if (variant === undefined) return 'T64';
      if (typeof variant !== 'string') throw new ClickHouseError('BAD_GET', 'Bad get: has UInt64, requested String.');
      if (variant !== 'bit' && variant !== 'byte') throw illegalParameter(`Wrong modification for T64: ${variant}.`);
      return `T64(${quoteText(variant)})`;
    }
    case 'SZ3':
    case 'PCO':
    case 'ZXC':
    case 'Quantized':
      return given.length === 0 ? name : `${name}(${given.map((value) => typeof value === 'string' ? quoteText(value) : value).join(', ')})`;
    default:
      if (args !== undefined && given.length > 0) {
        throw new ClickHouseError('DATA_TYPE_CANNOT_HAVE_ARGUMENTS', `Compression codec ${name} cannot have arguments.`);
      }
      return name;
  }
}
