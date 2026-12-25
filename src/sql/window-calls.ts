import { ClickHouseError } from '../error-definitions.js';
import { withoutLowCardinality } from '../storage/aggregates/registry.js';
import { plainType } from '../storage/aggregates/support.js';
import { arrayElementDataType, isArrayDataType, type DataType } from '../storage/types.js';
import type { Expression, WindowFrame, WindowFrameBound, WindowFrameUnit } from './ast.js';

export type WindowCall = Extract<Expression, { readonly kind: 'windowFunction' }>;

/** The parts of the engine that the checks of window functions need. */
export interface WindowEngine {
  typeOf(argument: Expression): DataType | undefined;
  isConstant(argument: Expression): boolean;
  setting(name: string): unknown;
}

/** Finds the common type of two types, or undefined when there is none. */
export type CommonType = (left: DataType, right: DataType) => DataType | undefined;

const MAX_OFFSET = 9_223_372_036_854_775_807n;
const MAX_FRAME_OFFSET = 2_147_483_647n;
const NAVIGATION = new Set(['lag', 'lead', 'laginframe', 'leadinframe']);

/** The window functions by lower-case name, with the names that need their exact letter case. */
const WINDOW_FUNCTIONS: ReadonlyMap<string, { readonly name: string; readonly exact?: true }> = new Map([
  ['row_number', { name: 'row_number' }], ['rank', { name: 'rank' }],
  ['dense_rank', { name: 'denseRank' }], ['denserank', { name: 'denseRank', exact: true }],
  ['percent_rank', { name: 'percentRank' }], ['percentrank', { name: 'percentRank', exact: true }],
  ['cume_dist', { name: 'cume_dist', exact: true }], ['ntile', { name: 'ntile' }], ['nth_value', { name: 'nth_value' }],
  ['lag', { name: 'lag' }], ['lead', { name: 'lead' }],
  ['laginframe', { name: 'lagInFrame', exact: true }], ['leadinframe', { name: 'leadInFrame', exact: true }],
]);

const badArguments = (message: string): ClickHouseError => new ClickHouseError('BAD_ARGUMENTS', message);

/** The name of a function that only works with OVER, in the spelling of ClickHouse. */
export function windowOnlyFunctionName(name: string): string | undefined {
  return WINDOW_FUNCTIONS.get(name.toLowerCase())?.name;
}

export function unknownWindowFunction(window: WindowCall): ClickHouseError {
  return new ClickHouseError('UNKNOWN_AGGREGATE_FUNCTION', `Aggregate function with name '${writtenName(window)}' does not exist`);
}

function writtenName({ displayName, name }: WindowCall): string {
  return /^\w+/.exec(displayName)?.[0] ?? name;
}

/** Checks the name, the arguments and the frame of a window function. Aggregates check their own arguments. */
export function checkWindowCall(window: WindowCall, engine: WindowEngine): void {
  const key = window.name.toLowerCase();
  const { arguments: args, frame } = window;
  if (key === 'first_value' || key === 'last_value') {
    if (args.length !== 1) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        `Aggregate function ${key === 'first_value' ? 'any' : 'anyLast'} requires single argument`);
    }
    return;
  }
  const known = WINDOW_FUNCTIONS.get(key);
  if (known === undefined) return;
  const { name } = known;
  // The parser writes some aliases in lower case, so only a name that differs in its letter case is wrong.
  const written = writtenName(window);
  if (known.exact === true && written.toLowerCase() === key && written !== name) throw unknownWindowFunction(window);
  if (name === 'rank' || name === 'denseRank') {
    if (args.length > 0 && engine.setting('allow_rank_dense_rank_arguments') !== true) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        `Number of arguments for window function ${name} doesn't match: passed ${args.length}, should be 0. ` +
        'Set `allow_rank_dense_rank_arguments = 1` to restore the legacy behavior of silently ignoring arguments');
    }
  } else if (name === 'percentRank' || name === 'cume_dist') {
    if (frame !== undefined && (frame.unit !== 'RANGE' || !isFullPartition(frame))) throw unsupportedFrame(name);
  } else if (name === 'ntile') {
    checkBucketCount(args, engine);
    if (window.orderBy.length === 0 || frame !== undefined && !isFullPartition(frame)) throw unsupportedFrame(name);
  } else if (name === 'nth_value') {
    if (args.length !== 2) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Function ${name} takes exactly two arguments`);
    }
    checkOffsetType(args[1]!, engine);
  } else if (NAVIGATION.has(key)) {
    if (args.length === 0) throw new ClickHouseError('TOO_FEW_ARGUMENTS_FOR_FUNCTION', `Function ${name} takes at least one argument`);
    if (args.length > 3) {
      throw new ClickHouseError('TOO_MANY_ARGUMENTS_FOR_FUNCTION', `Function '${name}' accepts at most 3 arguments, ${args.length} given`);
    }
    if ((name === 'lag' || name === 'lead') && frame !== undefined) {
      throw badArguments(`Window function '${name}' does not expect window frame to be explicitly specified`);
    }
    if (args.length > 1) checkOffsetType(args[1]!, engine);
  }
}

function isFullPartition({ start, end }: WindowFrame): boolean {
  return start.kind === 'unbounded' && end.kind === 'unbounded';
}

const unsupportedFrame = (name: string): ClickHouseError => badArguments(`Unsupported window frame type for function '${name}'`);

function checkBucketCount(args: readonly Expression[], engine: WindowEngine): void {
  if (args.length !== 1) throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function ntile takes exactly one argument');
  const type = engine.typeOf(args[0]!);
  if (type === undefined || !/^UInt(?:8|16|32|64)$/.test(type)) {
    throw badArguments(`'ntile' argument type must be an unsigned integer (not larger than 64-bit), got ${type}`);
  }
  if (!engine.isConstant(args[0]!)) throw badArguments("Argument of 'ntile' function must be a constant");
}

function checkOffsetType(argument: Expression, engine: WindowEngine): void {
  const type = engine.typeOf(argument);
  if (type === undefined || !/^(?:U?Int(?:8|16|32|64)|Bool|Date|Date32|DateTime(?:\('.*'\))?|Enum(?:8|16)\(.*)$/.test(withoutLowCardinality(type))) {
    throw badArguments(`Offset must be an integer, '${type}' given`);
  }
}

/** The value of the offset argument of `lag`, `lead` and `nth_value`, or of the argument of `ntile`. */
export function windowOffsetValue(windowName: string, value: unknown): number {
  const name = windowOnlyFunctionName(windowName) ?? windowName;
  const offset = BigInt.asIntN(64, typeof value === 'boolean' ? BigInt(Number(value)) : BigInt(value as number | bigint));
  if (name === 'ntile') {
    if (offset < 1n) throw badArguments(`Argument of 'ntile' function must be in [1, ${MAX_OFFSET}], ${value} given`);
  } else if (offset < (name === 'nth_value' ? 1n : 0n)) {
    throw badArguments(`The offset for function ${name} must be in (${name === 'nth_value' ? 1 : 0}, ${MAX_OFFSET}], ${offset} given`);
  }
  return offset > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(offset);
}

/** The result type of the functions that return a value of the frame. They remove LowCardinality like every aggregate. */
export function windowValueType(
  window: WindowCall, typeOf: (argument: Expression) => DataType | undefined, commonType: CommonType,
): DataType | undefined {
  const [value, , fallback] = window.arguments;
  const valueType = value === undefined ? undefined : typeOf(value);
  if (valueType === undefined) return undefined;
  const type = withoutLowCardinality(valueType);
  const fallbackType = fallback === undefined || !NAVIGATION.has(window.name) ? undefined : typeOf(fallback);
  if (fallbackType === undefined) return type;
  const other = withoutLowCardinality(fallbackType);
  return commonType(type, other) ?? noCommonType(type, other);
}

function noCommonType(left: DataType, right: DataType): never {
  if (isArrayDataType(left) && isArrayDataType(right)) return noCommonType(arrayElementDataType(left), arrayElementDataType(right));
  const types = [left, right].map(plainType);
  const every = (pattern: RegExp): boolean => types.every((type) => pattern.test(type));
  const some = (pattern: RegExp): boolean => types.some((type) => pattern.test(type));
  const numbers = every(/^(?:U?Int|B?Float)\d/);
  const reason = numbers && every(/Int/)
    ? 'signed integers and some are unsigned integers, but there is no signed integer type, ' +
      'that can exactly represent all required unsigned integer values'
    : numbers ? 'integers and some are floating point, but there is no floating point type, that can exactly represent all required integers'
      : some(/String|Enum/) ? 'String/FixedString/Enum and some of them are not'
        : some(/^(?:Date|Time)/) ? 'Date/Date32/DateTime/DateTime64/Time/Time64 and some of them are not'
          : some(/^Array\(/) ? 'Array and some of them are not' : undefined;
  throw new ClickHouseError('NO_COMMON_TYPE', `There is no supertype for types ${(numbers ? [...types].reverse() : types).join(', ')}` +
    (reason === undefined ? '' : ` because some of them are ${reason}`));
}

/** Checks the value of a frame offset, which the caller has found to be a constant number. */
export function frameOffsetValue(value: unknown, unit: WindowFrameUnit, side: 'start' | 'end', isFloat = false): number {
  const offset = isFloat || typeof value === 'number' && !Number.isInteger(value) ? undefined : BigInt(value as number | bigint | boolean);
  if (offset === undefined || offset < 0n || offset >= MAX_FRAME_OFFSET) {
    const type = offset === undefined ? 'Float64' : offset < 0n ? 'Int64' : 'UInt64';
    const text = offset ?? (Number.isInteger(value) ? `${value}.` : value);
    throw badArguments(`Frame ${side} offset for '${unit}' frame must be a nonnegative 32-bit integer, '${text}' of type '${type}' given`);
  }
  return Number(offset);
}

export function frameOffsetNotConstant(expression: Expression): ClickHouseError {
  const text = expression.kind === 'identifier' ? expression.name :
    expression.kind !== 'literal' ? undefined : expression.value === null ? 'NULL' : `'${String(expression.value)}'`;
  return badArguments('Window frame begin OFFSET expression must be constant with numeric type' + (text === undefined ? '' : `. Actual: ${text}`));
}

function boundText(bound: WindowFrameBound): string {
  if (bound.kind === 'currentRow') return 'CURRENT ROW';
  const amount = bound.kind === 'unbounded' ? 'UNBOUNDED' : bound.kind === 'interval' ? `INTERVAL ${bound.offset} ${bound.unit}` : bound.offset;
  return `${amount} ${bound.direction}`;
}

/** Checks the order of the frame bounds. The offsets must have their values already. */
export function checkFrameBounds({ unit, start, end }: WindowFrame): void {
  if (start.kind === 'unbounded' && start.direction === 'FOLLOWING') throw badArguments('Frame start cannot be UNBOUNDED FOLLOWING');
  if (end.kind === 'unbounded' && end.direction === 'PRECEDING') throw badArguments('Frame end cannot be UNBOUNDED PRECEDING');
  // The length of an interval depends on the row, so the engine compares these bounds later.
  if (start.kind === 'unbounded' || end.kind === 'unbounded' || start.kind === 'interval' || end.kind === 'interval') return;
  if (start.kind === 'offset' && end.kind === 'offset') {
    const from = start.direction === 'PRECEDING' ? -start.offset : start.offset;
    const to = end.direction === 'PRECEDING' ? -end.offset : end.offset;
    if (from > to || start.direction === 'FOLLOWING' && end.direction === 'PRECEDING') {
      throw badArguments(`Frame start offset ${boundText(start)} does not precede the frame end offset ${boundText(end)}`);
    }
  } else if (start.kind === 'offset' && start.direction === 'FOLLOWING' || end.kind === 'offset' && end.direction === 'PRECEDING') {
    throw badArguments(`Window frame '${unit} BETWEEN ${boundText(start)} AND ${boundText(end)}' is invalid`);
  }
}

export function rangeOffsetNeedsOneKey(count: number): ClickHouseError {
  return badArguments(`The RANGE OFFSET window frame requires exactly one ORDER BY column, ${count} given`);
}

export function rangeOffsetNotSupported(type: DataType): ClickHouseError {
  const decimal = /^Decimal\((\d+)/.exec(type)?.[1];
  const name = decimal !== undefined ? `Decimal${Number(decimal) <= 9 ? 32 : Number(decimal) <= 18 ? 64 : Number(decimal) <= 38 ? 128 : 256}`
    : type.startsWith('DateTime64') ? 'DateTime64' : type;
  return new ClickHouseError('NOT_IMPLEMENTED', `The RANGE OFFSET frame for '${name}' ORDER BY column is not implemented`);
}
