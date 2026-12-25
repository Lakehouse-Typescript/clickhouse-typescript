import { ClickHouseError } from '../../error-definitions.js';
import { mergeAggregateFunctionStates, finalizeAggregateFunctionState } from '../../storage/aggregate-state.js';
import { enumTypeInfo, isEnumDataType } from '../../storage/enums.js';
import { partitionKeyInfo } from '../../storage/partition-key.js';
import {
  aggregateFunctionInfo, isAggregateFunctionDataType, isLowCardinalityDataType, isNullableDataType, isVariantDataType,
  lowCardinalityElementDataType, type ColumnValue, type DataType,
} from '../../storage/types.js';
import { parseExpression } from '../parser.js';
import type { Expression } from '../ast.js';
import type { BlockEvaluator, FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { resolveSubcolumn } from './subcolumns.js';
import { integerType, isStringLike, textOf } from './support.js';
import { checkArguments, wrongArgumentCount, type ArgumentRule } from './typed-arguments.js';
import { dateKindOf } from './civil-time.js';

type BlockFunction = Pick<ScalarFunction, 'name' | 'arguments' | 'result' | 'lowCardinality'> & {
  readonly block: NonNullable<ScalarFunction['block']>;
};

/** A function whose value depends on the other rows of its block. */
function blockFunction(definition: BlockFunction): ScalarFunction {
  return {
    nulls: 'custom', volatile: true, ...definition,
    prepare: (_args, context) => () => {
      throw new ClickHouseError('NOT_IMPLEMENTED', `Function ${context.name} is not supported in this part of a query`);
    },
  };
}

function requireWindowSetting(context: FunctionContext): void {
  if (context.setting('allow_deprecated_error_prone_window_functions') === true) return;
  throw new ClickHouseError('DEPRECATED_FUNCTION',
    `Function ${context.name} is deprecated since its usage is error-prone (see docs). Please use proper window function ` +
    'or set `allow_deprecated_error_prone_window_functions` setting to enable it');
}

function requireCount(args: readonly unknown[], context: FunctionContext, minimum: number, maximum = minimum): void {
  if (args.length >= minimum && args.length <= maximum) return;
  throw wrongArgumentCount(context, args.length, minimum === maximum ? String(minimum) : `from ${minimum} to ${maximum}`);
}

function innerType(type: DataType): DataType {
  return isNullableDataType(type) ? type.slice('Nullable('.length, -1) as DataType : type;
}

function differenceType(type: DataType): DataType | undefined {
  if (type === 'Date') return 'Int32';
  if (type === 'Date32' || dateKindOf(type) === 'DateTime') return 'Int64';
  if (type === 'Float32' || type === 'Float64') return 'Float64';
  const integer = integerType(type);
  if (integer === undefined) return undefined;
  return integer.bits >= 128 ? `Int${integer.bits}` as DataType : `Int${Math.min(64, integer.bits * 2)}` as DataType;
}

function runningDifference(name: string, firstValue: boolean): ScalarFunction {
  return blockFunction({
    name, arguments: [0, Infinity],
    result: (args, context) => {
      requireWindowSetting(context);
      requireCount(args, context, 1);
      const type = differenceType(innerType(args[0]!.type));
      if (type === undefined) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Argument for function ${context.name} must have numeric type`);
      }
      return isNullableDataType(args[0]!.type) ? `Nullable(${type})` as DataType : type;
    },
    block: (args, _context, result) => {
      const wide = integerType(innerType(result));
      const bits = wide !== undefined && wide.bits >= 64 ? wide.bits : undefined;
      const zero = bits === undefined ? 0 : 0n;
      const difference = (value: unknown, previous: unknown) => bits === undefined
        ? Number(value) - Number(previous)
        : BigInt.asIntN(bits, BigInt(value as number | bigint) - BigInt(previous as number | bigint));
      return ([values]) => {
        if (args[0]!.constant) return values!.map(() => isNullableDataType(result) ? null : zero);
        let previous: unknown;
        return values!.map((value) => {
          if (value === null) return null;
          const change = previous === undefined ? firstValue ? difference(value, 0) : zero : difference(value, previous);
          previous = value;
          return change;
        });
      };
    },
  });
}

const MAX_NEIGHBOR_OFFSET = 1n << 30n;

/** The value 0 of a type. An Enum without a name for 0 has none, although it has another default value. */
function defaultInsertedValue(type: DataType, context: FunctionContext): () => unknown {
  const value = context.defaultValue(type);
  if (!isEnumDataType(type) || enumTypeInfo(type)!.byValue.has(0)) return () => value;
  return () => { throw new ClickHouseError('UNKNOWN_ELEMENT_OF_ENUM', 'Unexpected value 0 in enum'); };
}

const neighbor = blockFunction({
  name: 'neighbor', arguments: [0, Infinity], lowCardinality: 'keep',
  result: (args, context) => {
    requireWindowSetting(context);
    requireCount(args, context, 2, 3);
    if (integerType(args[1]!.type) === undefined) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${args[1]!.type} of second argument of function ${context.name} - should be an integer`);
    }
    const type = args[0]!.type;
    if (args[2] === undefined || args[2].type === type) return type;
    const plain = (item: DataType) => isLowCardinalityDataType(item) ? lowCardinalityElementDataType(item) as DataType : item;
    const types = [plain(type), plain(args[2].type)];
    const common = context.commonType(types);
    if (common === undefined || isVariantDataType(common) && !types.some(isVariantDataType)) {
      throw new ClickHouseError('NO_COMMON_TYPE', `There is no supertype for types ${type}, ${args[2].type}`);
    }
    return common;
  },
  block: (args, context, result) => {
    const convert = context.cast(args[0]!.type, result);
    const convertDefault = args[2] === undefined ? undefined : context.cast(args[2].type, result);
    const missing = convertDefault === undefined ? defaultInsertedValue(result, context) : () => undefined;
    return ([values, offsets, defaults]) => values!.map((_value, row) => {
      const offset = BigInt.asIntN(64, BigInt(offsets![row] as number | bigint | boolean));
      if (offset > MAX_NEIGHBOR_OFFSET || offset < -MAX_NEIGHBOR_OFFSET) {
        throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Too large offset: ${offset} in function ${context.name}`);
      }
      const source = row + Number(offset);
      if (source >= 0 && source < values!.length) return convert(values![source]);
      return convertDefault === undefined ? missing() : convertDefault(defaults![row]);
    });
  },
});

const runningConcurrency = blockFunction({
  name: 'runningConcurrency', arguments: [0, Infinity],
  result: (args, context) => {
    requireCount(args, context, 2);
    if (args[0]!.type !== args[1]!.type &&
        !(dateKindOf(args[0]!.type) === 'DateTime' && dateKindOf(args[1]!.type) === 'DateTime')) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Function ${context.name} must be called with two arguments having the same type`);
    }
    if (!['Date', 'DateTime', 'DateTime64'].includes(dateKindOf(args[0]!.type) ?? '')) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Arguments for function ${context.name} must be Date, DateTime, or DateTime64`);
    }
    return 'UInt32';
  },
  block: (args, context) => {
    const [startType, endType] = [args[0]!.type, args[1]!.type];
    const shown = (value: unknown, type: DataType) => `'${String(context.text(value, type))}'`;
    const constants = args.filter((argument) => argument.constant).length;
    return ([starts, ends]) => {
      if (constants === 1) throw new ClickHouseError('ILLEGAL_COLUMN', 'Constant columns are not supported at the moment');
      // Ends of the events that are still running, in ascending order.
      const running: (number | bigint)[] = [];
      const position = (value: number | bigint) => {
        let [low, high] = [0, running.length];
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (running[middle]! > value) high = middle;
          else low = middle + 1;
        }
        return low;
      };
      return starts!.map((value, row) => {
        const start = value as number | bigint;
        const end = ends![row] as number | bigint;
        if (start > end) {
          throw new ClickHouseError('INCORRECT_DATA', `Incorrect order of events: ${shown(start, startType)} > ${shown(end, endType)}`);
        }
        if (constants === 2) return start === end ? 0 : 1;
        running.splice(position(end), 0, end);
        running.splice(0, position(start));
        return running.length;
      });
    };
  },
});

function finalizer(type: DataType, context: FunctionContext): { readonly type: DataType; readonly finalize: (state: unknown) => unknown } {
  const call = context.expression({ kind: 'function', name: 'finalizeaggregation', arguments: [{ kind: 'identifier', name: 'state' }] },
    new Map([['state', type]]));
  return { type: call.type, finalize: (state) => finalizeAggregateFunctionState(type, state) };
}

const runningAccumulate = blockFunction({
  name: 'runningAccumulate', arguments: [0, Infinity],
  result: (args, context) => {
    requireWindowSetting(context);
    if (args.some((argument) => argument.type === 'Nullable(Nothing)')) return 'Nullable(Nothing)' as DataType;
    if (args.length < 1 || args.length > 2) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        `Incorrect number of arguments of function ${context.name}. Must be 1 or 2`);
    }
    if (!isAggregateFunctionDataType(args[0]!.type)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Argument for function ${context.name} must have type AggregateFunction - state of aggregate function`);
    }
    const { type } = finalizer(args[0]!.type, context);
    return args[1] !== undefined && isNullableDataType(args[1].type) && !isNullableDataType(type)
      ? `Nullable(${type})` as DataType : type;
  },
  block: (args, context, result) => {
    if (result === 'Nullable(Nothing)') return ([values]) => values!.map(() => null);
    const type = args[0]!.type;
    const { finalize } = finalizer(type, context);
    // NULL counts as the default value here, like the value under a NULL in ClickHouse's columns.
    const groupKey = (value: unknown) => String(context.text(value ?? context.defaultValue(innerType(args[1]!.type)), args[1]!.type));
    return ([states, groups]) => {
      if (args[0]!.constant) {
        throw new ClickHouseError('ILLEGAL_COLUMN',
          `Illegal column Const(AggregateFunction(${aggregateFunctionInfo(type)!.functionName})) ` +
          `of first argument of function ${context.name}`);
      }
      let accumulated: unknown;
      let previous: string | undefined;
      return states!.map((state, row) => {
        const group = groups === undefined ? '' : groupKey(groups[row]);
        accumulated = group === previous ? mergeAggregateFunctionStates(type, accumulated, state) : state;
        previous = group;
        return groups?.[row] === null ? null : finalize(accumulated);
      });
    };
  },
});

const LOW_CARDINALITY_RULE: ArgumentRule = { name: 'col', expected: 'LowCardinality', accepts: isLowCardinalityDataType };

/** The dictionary starts with NULL (for Nullable) and the default value, then lists the values in order of appearance. */
function lowCardinalityFunction(
  name: string, result: (element: DataType) => DataType,
  values: (dictionary: ReadonlyMap<string, unknown>, keys: readonly string[], missing: unknown) => readonly unknown[],
): ScalarFunction {
  return blockFunction({
    name, arguments: [0, Infinity], lowCardinality: 'keep',
    result: (args, context) => {
      requireCount(args, context, 1);
      checkArguments(args, context, [LOW_CARDINALITY_RULE]);
      return result(lowCardinalityElementDataType(args[0]!.type as `LowCardinality(${string})`) as DataType);
    },
    block: (args, context) => {
      const element = lowCardinalityElementDataType(args[0]!.type as `LowCardinality(${string})`) as DataType;
      const inner = innerType(element);
      const key = (value: unknown) => value === null ? '' : `=${Buffer.from(context.text(value, inner)).toString('latin1')}`;
      const evaluate: BlockEvaluator = ([column]) => {
        const dictionary = new Map<string, unknown>();
        const add = (value: unknown) => { const id = key(value); if (!dictionary.has(id)) dictionary.set(id, value); return id; };
        if (element !== inner) add(null);
        add(context.defaultValue(inner));
        const keys = column!.map(add);
        return values(dictionary, keys, element === inner ? context.defaultValue(inner) : null);
      };
      if (!args[0]!.constant) return evaluate;
      return ([column], rows) => { const [value] = evaluate([column!.slice(0, 1)], 1); return column!.slice(0, rows).map(() => value); };
    },
  });
}

const lowCardinalityIndices = lowCardinalityFunction('lowCardinalityIndices', () => 'UInt64', (dictionary, keys) => {
  const positions = new Map([...dictionary.keys()].map((key, index) => [key, BigInt(index)]));
  return keys.map((key) => positions.get(key)!);
});

const lowCardinalityKeys = lowCardinalityFunction('lowCardinalityKeys', (element) => element, (dictionary, keys, missing) => {
  const values = [...dictionary.values()];
  return keys.map((_key, index) => index < values.length ? values[index] : missing);
});

/** Splits an aggregate function name with optional parameters, such as `quantiles(0.5, 0.9)`. */
function parseAggregateName(text: string): { readonly name: string; readonly parameters?: readonly Expression[] } | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\([\s\S]*\))?$/.test(text)) return undefined;
  const parsed = parseExpression(text.endsWith(')') ? text : `${text}()`);
  if (parsed.kind !== 'function' || parsed.parameters !== undefined || !parsed.arguments.every((item) => item.kind === 'literal')) {
    return undefined;
  }
  return { name: parsed.name, ...(text.endsWith(')') ? { parameters: parsed.arguments } : {}) };
}

function initializedAggregate(args: readonly FunctionArgument[], context: FunctionContext) {
  if (args.length < 2) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Function ${context.name} requires at least 2 arguments`);
  }
  const name = args[0]!;
  if (!name.constant || name.type !== 'String') {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `First argument for function ${context.name} must be constant string: name of aggregate function`);
  }
  const text = textOf(name.value);
  if (text === '') {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `First argument for function ${context.name} (name of aggregate function) cannot be empty`);
  }
  const parsed = parseAggregateName(text);
  if (parsed === undefined || !context.isAggregate(parsed.name)) {
    throw new ClickHouseError('UNKNOWN_AGGREGATE_FUNCTION', `Unknown aggregate function ${text}`);
  }
  const columns = args.slice(1).map((argument, index) => [`argument_${index + 1}`, argument.type] as const);
  return context.expression({
    kind: 'function', ...parsed, arguments: columns.map(([column]) => ({ kind: 'identifier', name: column })),
  }, new Map(columns));
}

const initializeAggregation: ScalarFunction = {
  name: 'initializeAggregation', arguments: [0, Infinity], nulls: 'custom',
  result: (args, context) => initializedAggregate(args, context).type,
  prepare: (args, context) => {
    const call = initializedAggregate(args, context);
    return (values) => call.evaluate([Object.fromEntries(values.slice(1).map((value, index) => [`argument_${index + 1}`, value]))]);
  },
};

const getSubcolumn: ScalarFunction = {
  name: 'getSubcolumn', arguments: [0, Infinity], nulls: 'custom', lowCardinality: 'keep',
  result: (args, context) => {
    requireCount(args, context, 2);
    if (!args[1]!.constant || !isStringLike(args[1]!.type)) {
      throw new ClickHouseError('ILLEGAL_COLUMN',
        `The second argument of function ${context.name} should be a constant string with the name of a subcolumn`);
    }
    const name = textOf(args[1]!.value);
    const subcolumn = resolveSubcolumn(args[0]!.type, name, context);
    if (subcolumn === undefined) {
      throw new ClickHouseError('ILLEGAL_COLUMN', `There is no subcolumn ${name} in type ${args[0]!.type}`);
    }
    return subcolumn.type;
  },
  prepare: (args, context) => {
    const { read } = resolveSubcolumn(args[0]!.type, textOf(args[1]!.value), context)!;
    return ([value]) => read(value);
  },
};

interface PartInfo {
  readonly partition: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly minimum: bigint;
  readonly maximum: bigint;
  readonly level: bigint;
  readonly mutation: bigint;
}

const MAX_LEVEL = 999_999_999n;
const MAX_UINT32 = 0xffff_ffffn;

/** Reads block numbers like ClickHouse, which takes a missing number in front of a separator as 0. */
function partNumbers(tokens: readonly string[]): Pick<PartInfo, 'partition' | 'minimum' | 'maximum' | 'level' | 'mutation'> | undefined {
  const [partition, ...numbers] = tokens;
  if (partition === undefined || partition === '' || numbers.at(-1) === '') return undefined;
  if (!numbers.every((text, index) => (index < 2 ? /^(?:[+-]?[0-9]+)?$/ : /^(?:\+?[0-9]+)?$/).test(text))) return undefined;
  const [minimum, maximum, level, mutation = 0n] = numbers.map((text) => BigInt(text.replace('+', '')));
  if (BigInt.asIntN(64, minimum!) !== minimum || BigInt.asIntN(64, maximum!) !== maximum || minimum > maximum! ||
      level! > MAX_UINT32 || mutation > MAX_UINT32) return undefined;
  return { partition, minimum, maximum: maximum!, level: level === MAX_UINT32 ? MAX_LEVEL : level!, mutation };
}

function parsePartName(name: string): PartInfo {
  const tokens = name.split('_');
  let suffix = '';
  if (tokens.length > 1 && tokens.at(-1)!.startsWith('try')) suffix = tokens.pop()!;
  const whole = tokens.length === 4 || tokens.length === 5 ? partNumbers(tokens) : undefined;
  if (whole !== undefined) return { ...whole, prefix: '', suffix };
  const detached = tokens.length === 5 || tokens.length === 6 ? partNumbers(tokens.slice(1)) : undefined;
  if (detached !== undefined) return { ...detached, prefix: tokens[0]!, suffix };
  const shown = tokens.length === 4 ? tokens.join('_') : tokens.length === 6 ? tokens.slice(1).join('_') : name;
  throw new ClickHouseError('BAD_ARGUMENTS', `Invalid MergeTree part name: '${shown}'`);
}

const partNameRule = (name: string): ArgumentRule => ({
  name, expected: 'String or FixedString or LowCardinality String', accepts: isStringLike,
});

const PART_INFO_TYPE = ('Tuple(partition_id String, prefix String, suffix String, min_block Int64, max_block Int64, ' +
  'level Int64, mutation Int64)') as DataType;

const mergeTreePartInfo: ScalarFunction = {
  name: 'mergeTreePartInfo', arguments: [0, Infinity], lowCardinality: 'full',
  result: (args, context) => {
    requireCount(args, context, 1);
    checkArguments(args, context, [partNameRule('part_name')]);
    return PART_INFO_TYPE;
  },
  prepare: () => ([value]) => {
    const part = parsePartName(textOf(value));
    return [part.partition, part.prefix, part.suffix, part.minimum, part.maximum, part.level, part.mutation];
  },
};

const isMergeTreePartCoveredBy: ScalarFunction = {
  name: 'isMergeTreePartCoveredBy', arguments: [0, Infinity], lowCardinality: 'full',
  result: (args, context) => {
    requireCount(args, context, 2);
    checkArguments(args, context, [partNameRule('nested_part'), partNameRule('covering_part')]);
    return 'UInt8';
  },
  prepare: () => ([first, second]) => {
    const nested = parsePartName(textOf(first));
    const covering = parsePartName(textOf(second));
    // Parts of the same level cover each other only when their block ranges are equal.
    return Number(covering.partition === nested.partition && covering.minimum <= nested.minimum &&
      covering.maximum >= nested.maximum && covering.level >= nested.level && covering.mutation >= nested.mutation &&
      (covering.minimum === nested.minimum && covering.maximum === nested.maximum || covering.level > nested.level ||
        covering.level === MAX_LEVEL));
  },
};

const partitionId: ScalarFunction = {
  name: 'partitionId', arguments: [0, Infinity],
  result: (args, context) => {
    if (args.length === 0) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Function ${context.name} requires at least one argument`);
    }
    return 'String';
  },
  prepare: (args) => (values) => partitionKeyInfo(args.map((argument, index) =>
    ({ type: argument.type, value: values[index] as ColumnValue }))).partitionName,
};

export const WINDOW_ROW_FUNCTIONS: readonly ScalarFunction[] = [
  runningDifference('runningDifference', false), runningDifference('runningDifferenceStartingWithFirstValue', true),
  neighbor, runningConcurrency, runningAccumulate, initializeAggregation, lowCardinalityIndices, lowCardinalityKeys,
  getSubcolumn, mergeTreePartInfo, isMergeTreePartCoveredBy, partitionId,
];
