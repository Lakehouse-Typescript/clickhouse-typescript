import { isUtf8 } from 'node:buffer';
import { RegularExpression } from '../../regular-expression.js';
import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { isEnumDataType } from '../../storage/enums.js';
import {
  arrayElementDataType, dateTime64PrecisionOf, isAggregateFunctionDataType, isArrayDataType, isJsonDataType,
  isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType, isVariantDataType,
  lowCardinalityElementDataType, mapKeyValueDataTypes, timeZoneOf, tupleFields, type DataType,
} from '../../storage/types.js';
import { sortedTags, tagValue, TimeSeriesTags, withTag, type Tag, type TagGroup } from '../time-series-tags.js';
import { dateKindOf, dateTime64TypeName } from './civil-time.js';
import type { FunctionArgument, FunctionContext, FunctionEvaluator, ScalarFunction } from './registry.js';
import { bytesOf, integerType, isNativeNumber, isStringLike, plainBigInt, plainNumber, stringFromBytes } from './support.js';
import { checkArguments } from './typed-arguments.js';

const STRING_PAIRS = 'Array(Tuple(String, String))' as DataType;
const EXAMPLE_TAGS = '\'tag_name_2\', \'tag_value_2\', ...';

function badArgument(message: string): ClickHouseError { return new ClickHouseError('BAD_ARGUMENTS', message); }

function wrongType(context: FunctionContext, args: readonly FunctionArgument[], index: number, expected: string): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Argument #${index + 1} of function ${context.name} has wrong type ${args[index]!.type}, ${expected}`);
}

/** The type without LowCardinality and Nullable. */
function plainType(type: DataType): DataType {
  const element = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) as DataType : type;
  return isNullableDataType(element) ? element.slice('Nullable('.length, -1) as DataType : element;
}

function queryTags(context: FunctionContext): TimeSeriesTags {
  return context.shared('timeSeriesTags', () => new TimeSeriesTags());
}

// Tags hold one character for each byte; text that is only ASCII needs no conversion.
const ASCII = /^[\x00-\x7f]*$/;

function byteText(value: unknown): string {
  return typeof value === 'string' && ASCII.test(value) ? value : bytesOf(value).toString('latin1');
}

function textValue(text: string): string | Uint8Array {
  return ASCII.test(text) ? text : stringFromBytes(Buffer.from(text, 'latin1'));
}

function quoted(text: string, context: FunctionContext): string {
  const list = byteText(context.text([textValue(text)], 'Array(String)' as DataType));
  return Buffer.from(list, 'latin1').toString('utf8').slice(1, -1);
}

function tagsText(tags: TagGroup, context: FunctionContext): string {
  return `{${tags.map(([name, value]) => `${quoted(name, context)}: ${quoted(value, context)}`).join(', ')}}`;
}

function tagPairs(tags: TagGroup): [string | Uint8Array, string | Uint8Array][] {
  return tags.map(([name, value]) => [textValue(name), textValue(value)]);
}

function requireTagName(name: string, context: FunctionContext): string {
  if (name === '') throw badArgument(`Function ${context.name} must not be called with an empty tag name`);
  return name;
}

function isPairList(type: DataType): boolean {
  let pair: readonly DataType[];
  if (type === 'Array(Nothing)') return true;
  if (isMapDataType(type)) pair = mapKeyValueDataTypes(type);
  else {
    const element = isArrayDataType(type) ? arrayElementDataType(type) : undefined;
    if (element === undefined || !isTupleDataType(element)) return false;
    pair = tupleFields(element).map((field) => field.type);
  }
  return pair.length === 2 && pair.every((part) => isStringLike(plainType(part)));
}

/** Checks the arguments that describe a set of tags: an array of pairs, then names and values. */
function checkTagArguments(args: readonly FunctionArgument[], context: FunctionContext, first: number, tooFew: string): void {
  if (args.length <= first) {
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Function ${context.name} must be called with ${tooFew}`);
  }
  const pairs = plainType(args[first]!.type);
  if (pairs !== 'Nothing' && !isPairList(args[first]!.type)) throw wrongType(context, args, first, `it must be ${STRING_PAIRS}`);
  if ((args.length - first) % 2 === 0) {
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
      `Expected ${first === 0 ? 'odd' : 'even'} number of arguments of function ${context.name}`);
  }
  for (let index = first + 1; index < args.length; index++) {
    const type = plainType(args[index]!.type);
    if (type !== 'Nothing' && !isStringLike(type)) throw wrongType(context, args, index, 'it must be String or FixedString');
  }
}

/** Reads a tag name or value; the padding of a FixedString does not belong to it. */
function tagText(value: unknown): string {
  return value === null ? '' : byteText(value).replace(/\0+$/, '');
}

function tagReader(context: FunctionContext, first: number): (values: readonly unknown[]) => TagGroup {
  return (values) => {
    const tags: Tag[] = [];
    for (const [name, value] of (values[first] ?? []) as (readonly [unknown, unknown])[]) {
      tags.push([requireTagName(tagText(name), context), tagText(value)]);
    }
    for (let index = first + 1; index < values.length; index += 2) {
      tags.push([requireTagName(tagText(values[index]), context), tagText(values[index + 1])]);
    }
    return sortedTags(tags, context.name, (text) => quoted(text, context));
  };
}

function isComparable(type: DataType): boolean {
  const plain = plainType(type);
  if (isArrayDataType(plain)) return arrayElementDataType(plain) === 'Nothing' || isComparable(arrayElementDataType(plain));
  if (isTupleDataType(plain)) return tupleFields(plain).every((field) => isComparable(field.type));
  return !isMapDataType(plain) && !isVariantDataType(plain) && !isJsonDataType(plain) && !isAggregateFunctionDataType(plain) &&
    plain !== 'Dynamic';
}

/** Types with the same column in memory share their identifiers. */
function identifierKind(type: DataType): string {
  const plain = plainType(type);
  if (isArrayDataType(plain)) return `Array(${identifierKind(arrayElementDataType(plain))})`;
  if (isTupleDataType(plain)) return `Tuple(${tupleFields(plain).map((field) => identifierKind(field.type)).join()})`;
  if (plain === 'Bool') return 'UInt8';
  if (plain === 'Date') return 'UInt16';
  if (plain === 'Date32') return 'Int32';
  if (isEnumDataType(plain)) return plain.startsWith('Enum8') ? 'Int8' : 'Int16';
  if (dateKindOf(plain) === 'DateTime') return 'UInt32';
  return plain.startsWith('Interval') ? 'Int64' : plain;
}

function identifierKey(value: unknown): string {
  if (value === null) return 'N';
  if (Array.isArray(value)) return `[${value.map(identifierKey).join()}]`;
  if (typeof value === 'string' || value instanceof Uint8Array) {
    const text = byteText(value);
    return `${text.length}:${text}`;
  }
  return String(typeof value === 'boolean' ? Number(value) : value);
}

function identifierText(value: unknown, type: DataType, context: FunctionContext): string {
  if (value === null) return 'NULL';
  const plain = plainType(type);
  if (isArrayDataType(plain)) {
    const element = arrayElementDataType(plain);
    return `[${(value as unknown[]).map((item) => identifierText(item, element, context)).join(', ')}]`;
  }
  if (isTupleDataType(plain)) {
    const fields = tupleFields(plain);
    return `(${(value as unknown[]).map((item, index) => identifierText(item, fields[index]!.type, context)).join(', ')})`;
  }
  if (isStringLike(plain)) return quoted(byteText(value), context);
  if (plain === 'Bool') return String(Number(value));
  const precision = dateTime64PrecisionOf(plain);
  const shown = precision === undefined || precision === 0 ? plain : `Decimal(18, ${precision})` as DataType;
  if (precision === undefined) {
    if (isEnumDataType(plain)) {
      const kind = identifierKind(plain) as DataType;
      return String(context.cast(plain, kind)(value));
    }
    if (dateKindOf(plain) !== undefined || plain.startsWith('Interval')) return String(value);
    const text = String(context.text(value, plain));
    return isNativeNumber(plain) ? text : `'${text}'`;
  }
  return `'${precision === 0 ? String(value) : String(context.text(value, shown))}'`;
}

function requireIdentifier(args: readonly FunctionArgument[], context: FunctionContext): void {
  if (plainType(args[0]!.type) === 'Nothing' || !isComparable(args[0]!.type)) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Argument #1 of function ${context.name} has wrong type ` +
      `${args[0]!.declaredType}, it must be a comparable non-Nullable type`);
  }
}

/** Finds the group of an identifier that timeSeriesStoreTags has stored earlier in the query. */
function identifierLookup(args: readonly FunctionArgument[], context: FunctionContext): (value: unknown) => number {
  const { type } = args[0]!;
  const tags = queryTags(context), kind = identifierKind(type);
  return (value) => tags.find(kind + identifierKey(value), () => identifierText(value, type, context));
}

type TagArgument = 'group' | 'name' | 'names' | 'text';

/**
 * A function that reads groups of tags. `name` and `names` are constant tag names and `text` is another constant.
 * The constants are read when the first row is computed, because the server also checks them only then.
 */
function groupFunction(
  name: string, signature: readonly TagArgument[], result: DataType,
  compute: (constants: readonly unknown[], context: FunctionContext) => (groups: readonly bigint[], tags: TimeSeriesTags) => unknown,
): ScalarFunction {
  return {
    name,
    arguments: signature.length,
    result(args, context) {
      signature.forEach((kind, index) => {
        const { type } = args[index]!;
        if (kind === 'group') {
          if (type !== 'UInt64') throw wrongType(context, args, index, 'it must be UInt64');
        } else if (kind === 'names') {
          const element = isArrayDataType(type) ? arrayElementDataType(type) : undefined;
          const valid = element === 'Nothing' || element !== undefined && !isNullableDataType(element) &&
            plainType(element) === 'String';
          if (!valid) throw wrongType(context, args, index, 'it must be Array(String)');
        } else if (type !== 'String') throw wrongType(context, args, index, 'it must be String');
      });
      return result;
    },
    prepare(args, context): FunctionEvaluator {
      const tags = queryTags(context);
      const groupCount = signature.filter((kind) => kind === 'group').length;
      let operation: ReturnType<typeof compute> | undefined;
      const start = (): ReturnType<typeof compute> => {
        const position = signature.findIndex((kind, index) => (kind === 'name' || kind === 'names') && index < 3 && !args[index]!.constant);
        if (position >= 0) {
          throw new ClickHouseError('ILLEGAL_COLUMN', `Argument at index ${position} for function ${context.name} must be constant`);
        }
        const other = args.findIndex((argument, index) => signature[index] !== 'group' && !argument.constant);
        if (other >= 0) {
          throw new ClickHouseError('ILLEGAL_COLUMN', `Argument #${other + 1} of function ${context.name} must be a constant string`);
        }
        return compute(signature.flatMap((kind, index): (string | string[])[] => {
          const { value } = args[index]!;
          if (kind === 'group') return [];
          if (kind === 'names') return [(value as unknown[]).map((item) => requireTagName(byteText(item), context))];
          return [kind === 'name' ? requireTagName(byteText(value), context) : byteText(value)];
        }), context);
      };
      return (values) => (operation ??= start())(values.slice(0, groupCount) as bigint[], tags);
    },
  };
}

/** A function that turns one group of tags into another one. */
function groupChange(
  name: string, signature: readonly TagArgument[],
  compute: (constants: readonly unknown[], context: FunctionContext) => (tags: TagGroup, others: readonly TagGroup[]) => TagGroup,
): ScalarFunction {
  return groupFunction(name, signature, 'UInt64', (constants, context) => {
    const change = compute(constants, context);
    const known = new Map<string, bigint>();
    return (groups, store) => {
      const key = groups.join();
      let result = known.get(key);
      if (result === undefined) {
        const [first, ...others] = groups.map((group) => store.tags(group)) as [TagGroup, ...TagGroup[]];
        result = BigInt(store.add(change(first, others)));
        known.set(key, result);
      }
      return result;
    };
  });
}

function copyTags(names: readonly string[]): (tags: TagGroup, others: readonly TagGroup[]) => TagGroup {
  return (tags, others) => names.reduce((result, name) => withTag(result, name, tagValue(others[0]!, name)), tags);
}

interface Matcher { readonly regex: RegularExpression; readonly names: ReadonlyMap<string, number> }

/** Compiles a pattern that has to match a whole value. Names of groups may repeat, so they are resolved here. */
function matcher(pattern: string, context: FunctionContext): Matcher {
  const names = new Map<string, number>();
  let plain = '', inClass = false, groups = 0;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    plain += char;
    if (char === '\\') plain += pattern[++index] ?? '';
    else if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '(' && !inClass) {
      const group = /^\?P?<(\w+)>/.exec(pattern.slice(index + 1, index + 1000));
      if (group === null && pattern[index + 1] === '?') continue;
      groups++;
      if (group === null) continue;
      if (!names.has(group[1]!)) names.set(group[1]!, groups);
      index += group[0].length;
    }
  }
  try {
    new RegularExpression(pattern).release();
  } catch (error) {
    const message = (error as Error).message;
    if (!message.startsWith('Duplicate capture group name')) {
      throw badArgument(`Invalid regular expression ${quoted(Buffer.from(pattern).toString('latin1'), context)}: ${message}`);
    }
  }
  return { regex: new RegularExpression(`^(?:${plain})$`), names };
}

/** Splits a replacement into literal text and the numbers of groups, by the rules of Go's `Regexp.Expand`. */
function replacementParts(replacement: string, names: ReadonlyMap<string, number>): (string | number)[] {
  return replacement.split(/(\$\$|\$\w+|\$\{\w+\})/).filter((part) => part !== '').map((part) => {
    if (part === '$$') return '$';
    const reference = /^\$(?:(\w+)|\{(\w+)\})$/.exec(part);
    if (reference === null) return part;
    const name = reference[1] ?? reference[2]!;
    return /^(?:0|[1-9]\d*)$/.test(name) ? Number(name) : names.get(name) ?? '';
  });
}

function replaceTag(constants: readonly unknown[], context: FunctionContext): (tags: TagGroup) => TagGroup {
  const [target, replacement, source, pattern] = constants as [string, string, string, string];
  const { regex, names } = matcher(Buffer.from(pattern, 'latin1').toString('utf8'), context);
  const parts = replacementParts(replacement, names);
  return (tags) => {
    const value = Buffer.from(tagValue(tags, source), 'latin1');
    // RE2 does not match text that is not UTF-8
    const match = isUtf8(value) ? regex.exec(value.toString('utf8')) : null;
    if (match === null) return tags;
    return withTag(tags, target, parts.map((part) =>
      typeof part === 'string' ? part : Buffer.from(match.groups[part] ?? '').toString('latin1')).join(''));
  };
}

interface Grid {
  readonly type: DataType;
  /** The start, the step and the number of timestamps, in units of the result type. */
  readonly read: (values: readonly unknown[]) => { readonly start: bigint; readonly step: bigint; readonly count: number };
  readonly timestamp: (value: bigint) => number | bigint;
}

function timestampScale(type: DataType): number | undefined {
  return dateTime64PrecisionOf(type) ?? (type === 'UInt32' || dateKindOf(type) === 'DateTime' ? 0 : undefined);
}

function stepScale(type: DataType): number | undefined {
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return decimal.precision <= 18 ? decimal.scale : undefined;
  return (integerType(type)?.bits ?? 128) <= 64 ? 0 : undefined;
}

/** The regular grid of timestamps that the first three arguments describe. */
function gridOf(args: readonly FunctionArgument[], context: FunctionContext): Grid {
  const scales = args.slice(0, 3).map(({ type }, index) => {
    const scale = index < 2 ? timestampScale(type) : stepScale(type);
    if (scale !== undefined) return scale;
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Argument #${index + 1} ` +
      `(${['start_timestamp', 'end_timestamp', 'step'][index]}) of function ${context.name} has wrong type ${type}, it must be ` +
      (index < 2 ? 'DateTime64 or DateTime or UInt32' : 'a number'));
  });
  const scale = Math.max(...scales);
  if (scale > 9) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
      `Scale ${scale} is too large for DateTime64. Maximum is up to nanoseconds (9)`);
  }
  const first = args[0]!.type;
  const type = scale === 0 ? first : dateTime64TypeName(scale, timeZoneOf(first));
  const factors = scales.map((own) => 10n ** BigInt(scale - own));
  return {
    type,
    read(values) {
      const [start, end, step] = factors.map((factor, index) => plainBigInt(values[index]) * factor) as [bigint, bigint, bigint];
      if (end < start) throw badArgument('End timestamp is less than start timestamp');
      if (end === start) return { start, step, count: 1 };
      if (step <= 0n) throw badArgument('Step should be greater than zero');
      return { start, step, count: Number((end - start) / step) + 1 };
    },
    timestamp: dateTime64PrecisionOf(type) === undefined ? Number : (value) => value,
  };
}

const METRIC_SUFFIXES: Readonly<Record<string, readonly string[]>> = {
  counter: ['', '_total'], gaugehistogram: ['_bucket', '_gcount', '_gsum'], histogram: ['_bucket', '_count', '_sum'],
  info: ['', '_info'], summary: ['', '_count', '_sum'],
};

/** The shortest decimal notation without an exponent. */
function fixedNotation(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (!Number.isFinite(value)) return value > 0 ? '+Inf' : '-Inf';
  const sign = value < 0 || Object.is(value, -0) ? '-' : '';
  const [mantissa, exponent] = Math.abs(value).toExponential().split('e') as [string, string];
  const digits = mantissa.replace('.', '');
  const whole = Number(exponent) + 1;
  if (whole <= 0) return `${sign}${Number(digits) === 0 ? '0' : `0.${'0'.repeat(-whole)}${digits}`}`;
  return `${sign}${digits.slice(0, whole).padEnd(whole, '0')}${digits.length > whole ? `.${digits.slice(whole)}` : ''}`;
}

export const TIME_SERIES_FUNCTIONS: readonly ScalarFunction[] = [
  {
    name: 'timeSeriesRange',
    arguments: 3,
    result: (args, context) => `Array(${gridOf(args, context).type})` as DataType,
    prepare(args, context) {
      const grid = gridOf(args, context);
      const limit = Number(context.setting('function_range_max_elements_in_block'));
      return (values) => {
        const { start, step, count } = grid.read(values);
        if (count > limit) {
          throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `A call to function ${context.name} would produce ${count} array ` +
            `elements, which is greater than the allowed maximum of ${limit} (setting 'function_range_max_elements_in_block')`);
        }
        const result = new Array<number | bigint>(count);
        for (let index = 0, value = start; index < count; index++, value += step) result[index] = grid.timestamp(value);
        return result;
      };
    },
  },
  {
    name: 'timeSeriesFromGrid',
    arguments: 4,
    result(args, context) {
      const grid = gridOf(args, context), { type } = args[3]!;
      if (!isArrayDataType(type)) throw wrongType(context, args, 3, 'it must be an array of values');
      const element = arrayElementDataType(type);
      const value: string = isNullableDataType(element) ? element.slice('Nullable('.length, -1) : element;
      return `Array(Tuple(${grid.type}, ${value}))` as DataType;
    },
    prepare(args, context) {
      const grid = gridOf(args, context);
      const element = arrayElementDataType(args[3]!.type as Parameters<typeof arrayElementDataType>[0]);
      const skipsNulls = isNullableDataType(element);
      return (values) => {
        const { start, step, count } = grid.read(values);
        const samples = values[3] as readonly unknown[];
        if (samples.length !== count) {
          throw badArgument(`Number of values (${samples.length}) doesn't match number of steps (${count})`);
        }
        const result: [number | bigint, unknown][] = [];
        samples.forEach((sample, index) => {
          if (sample !== null || !skipsNulls) result.push([grid.timestamp(start + step * BigInt(index)), sample]);
        });
        return result;
      };
    },
  },
  {
    name: 'timeSeriesPrometheusValueToString',
    arguments: 1,
    result(args, context) {
      const { type } = args[0]!;
      if (type !== 'Float32' && type !== 'Float64') throw wrongType(context, args, 0, 'expected Float32 or Float64');
      return 'String';
    },
    prepare: () => ([value]) => fixedNotation(value as number),
  },
  {
    name: 'timeSeriesMetricTypeToSuffixes',
    arguments: 1,
    result(args, context) {
      checkArguments(args, context, [{ name: 'type', expected: 'String', accepts: (type) => type === 'String' }]);
      return 'Array(String)' as DataType;
    },
    prepare: () => ([value]) => {
      const type = byteText(value);
      return [...Object.hasOwn(METRIC_SUFFIXES, type) ? METRIC_SUFFIXES[type]! : ['']];
    },
  },
  {
    name: 'timeSeriesTagsToGroup',
    arguments: [0, Infinity],
    nulls: 'custom',
    result(args, context) {
      checkTagArguments(args, context, 0,
        `at least 1 arguments: timeSeriesTagsToGroup([('tag_name_1', 'tag_value_1), ...], ${EXAMPLE_TAGS})`);
      return 'UInt64';
    },
    prepare(_args, context) {
      const store = queryTags(context), read = tagReader(context, 0);
      return (values) => BigInt(store.add(read(values)));
    },
  },
  {
    name: 'timeSeriesTagsToMap',
    arguments: [0, Infinity],
    nulls: 'custom',
    result(args, context) {
      checkTagArguments(args, context, 0,
        `at least one argument: timeSeriesTagsToMap([('tag_name_1', 'tag_value_1'), ...], ${EXAMPLE_TAGS})`);
      return 'Map(String, String)' as DataType;
    },
    prepare(_args, context) {
      const read = tagReader(context, 0);
      return (values) => tagPairs(read(values));
    },
  },
  {
    name: 'timeSeriesStoreTags',
    arguments: [0, Infinity],
    nulls: 'custom',
    lowCardinality: 'keep',
    result(args, context) {
      checkTagArguments([...args], context, 1,
        `at least 2 arguments: timeSeriesStoreTags(id, [('tag_name_1', 'tag_value_1), ...], ${EXAMPLE_TAGS})`);
      requireIdentifier(args, context);
      return args[0]!.declaredType;
    },
    prepare(args, context) {
      const { type } = args[0]!;
      const store = queryTags(context), read = tagReader(context, 1), kind = identifierKind(type);
      return (values) => {
        const tags = read(values), id = values[0];
        if (id !== null) {
          store.store(kind + identifierKey(id), tags, () => identifierText(id, type, context), (shown) => tagsText(shown, context));
        }
        return id;
      };
    },
  },
  {
    name: 'timeSeriesIdToGroup',
    arguments: 1,
    lowCardinality: 'full',
    result(args, context) {
      requireIdentifier(args, context);
      return 'UInt64';
    },
    prepare(args, context) {
      const find = identifierLookup(args, context);
      return ([value]) => BigInt(find(value));
    },
  },
  {
    name: 'timeSeriesIdToTags',
    arguments: 1,
    nulls: 'custom',
    result(args, context) {
      if (args[0]!.type === 'Nullable(Nothing)') return args[0]!.type;
      requireIdentifier(args, context);
      return STRING_PAIRS;
    },
    prepare(args, context) {
      const { type } = args[0]!;
      if (type === 'Nullable(Nothing)') return () => null;
      const store = queryTags(context), find = identifierLookup(args, context);
      // The result cannot be NULL, so NULL stands for the default value of the type
      const missing = context.defaultValue(plainType(type));
      return ([value]) => tagPairs(store.tags(BigInt(find(value ?? missing))));
    },
  },
  groupFunction('timeSeriesGroupToTags', ['group'], STRING_PAIRS, () => ([group], store) => tagPairs(store.tags(group!))),
  groupFunction('timeSeriesGroupToSamplingKey', ['group'], 'UInt64', (_constants, context) => ([group], store) => {
    if (store.tags(group!).length === 0) return 0n;
    throw new ClickHouseError('NOT_IMPLEMENTED', `Function ${context.name} is not supported for a group that has tags`);
  }),
  groupFunction('timeSeriesExtractTag', ['group', 'name'], 'Nullable(String)', ([name]) => ([group], store) => {
    const value = tagValue(store.tags(group!), name as string);
    return value === '' ? null : textValue(value);
  }),
  groupChange('timeSeriesCopyTag', ['group', 'group', 'name'], ([name]) => copyTags([name as string])),
  groupChange('timeSeriesCopyTags', ['group', 'group', 'names'], ([names]) => copyTags(names as string[])),
  groupChange('timeSeriesRemoveTag', ['group', 'name'], ([name]) => (tags) => withTag(tags, name as string, '')),
  groupChange('timeSeriesRemoveTags', ['group', 'names'], ([names]) => {
    const removed = new Set(names as string[]);
    return (tags) => tags.filter((tag) => !removed.has(tag[0]));
  }),
  groupChange('timeSeriesRemoveAllTagsExcept', ['group', 'names'], ([names]) => {
    const kept = new Set(names as string[]);
    return (tags) => tags.filter((tag) => kept.has(tag[0]));
  }),
  groupChange('timeSeriesJoinTags', ['group', 'name', 'text', 'names'], (constants) => {
    const [target, separator, sources] = constants as [string, string, string[]];
    return (tags) => withTag(tags, target, sources.map((source) => tagValue(tags, source)).join(separator));
  }),
  groupChange('timeSeriesReplaceTag', ['group', 'name', 'text', 'text', 'text'], replaceTag),
  {
    name: 'timeSeriesThrowDuplicateSeriesIf',
    arguments: 2,
    result(args, context) {
      const { type } = args[0]!;
      if (!isNativeNumber(type) || type === 'BFloat16') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `First argument of function ${context.name} must be a number (passed: ${type})`);
      }
      if (args[1]!.type !== 'UInt64') throw wrongType(context, args, 1, 'it must be UInt64');
      return 'UInt8';
    },
    prepare(_args, context) {
      const store = queryTags(context);
      return ([condition, group]) => {
        if (plainNumber(condition) === 0) return 0;
        throw new ClickHouseError('CANNOT_EXECUTE_PROMQL_QUERY', 'Multiple series have the same tags ' +
          `${tagsText(store.tags(group as bigint), context)}, duplicate series in the same result set are not allowed`);
      };
    },
  },
];
