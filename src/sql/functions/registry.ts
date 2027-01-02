import { ClickHouseError } from '../../error-definitions.js';
import {
  isAggregateFunctionDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType,
  isVariantDataType, isDataType, lowCardinalityElementDataType, type DataType,
} from '../../storage/types.js';
import { lowCardinalityIfAllowed, removeLowCardinalityFromType } from '../../storage/low-cardinality.js';
import type { Expression } from '../ast.js';

/**
 * One argument of a function call.
 *
 * Values use the engine's representation: `string` for text (a `Uint8Array` when the bytes are not valid UTF-8),
 * `number` for integers up to 32 bits, floats, Date (days) and DateTime (seconds), `bigint` for wider integers,
 * DateTime64 ticks, scaled Decimals, UUID and IPv6, arrays for Array and Tuple, and `[key, value]` pairs for Map.
 */
export interface FunctionArgument {
  /** The type without the LowCardinality and Nullable wrappers that the default rules already handle. */
  readonly type: DataType;
  readonly declaredType: DataType;
  readonly constant: boolean;
  /** The value of a constant argument. */
  readonly value?: unknown;
  /** The name of the argument's column, for formats that write names. */
  readonly name?: string;
}

export interface FunctionContext {
  /** Name as the user wrote it, for error messages. */
  readonly name: string;
  readonly timeZone: string;
  readonly user: string;
  readonly database: string;
  readonly queryId: string;
  /** Start of the query in nanoseconds since the epoch. */
  readonly queryTime: bigint;
  readonly server: ServerInformation;
  /** The value of a query setting, or `undefined` when the setting does not exist. */
  setting(name: string): boolean | bigint | number | string | undefined;
  /** Text of a value as ClickHouse prints it in TabSeparated output without escaping. */
  text(value: unknown, type: DataType): string | Uint8Array;
  /** The text that toString gives, which some settings change. */
  convertedText(value: unknown, type: DataType): string | Uint8Array;
  /** Prepares a conversion that follows the rules of CAST. */
  cast(from: DataType, to: DataType): (value: unknown) => unknown;
  /** Prepares a reader of dates with times for conversion functions, which follow `cast_string_to_date_time_mode`. */
  dateTimeText(from: DataType, to: DataType): (value: unknown) => unknown;
  /** Prepares a conversion to Date or Date32, where a large number is a time in the given time zone. */
  dateInZone(from: DataType, to: 'Date' | 'Date32', zone: string): (value: unknown) => unknown;
  isAggregate(name: string): boolean;
  defaultValue(type: DataType): unknown;
  /** State that all calls in one query share. `create` makes it for the first call that asks for the key. */
  shared<T>(key: string, create: () => T): T;
  /** The least common supertype, or `undefined` when there is none. */
  commonType(types: readonly DataType[]): DataType | undefined;
  /** A shared element type for arrays, with the array rules for NULL and incompatible types. */
  commonElementType(left: DataType, right: DataType): DataType | undefined;
  elementConverter(from: DataType, to: DataType): (value: unknown) => unknown;
  /** Prepares an expression over named columns. Aggregate functions in it see all the given rows. */
  expression(expression: Expression, columns: ReadonlyMap<string, DataType>): PreparedExpression;
  /** Prepares a writer that turns one row into the text of an output format. */
  formatRow(format: string, columns: readonly { readonly name: string; readonly type: DataType }[]):
  (values: readonly unknown[]) => Buffer;
}

export interface PreparedExpression {
  readonly type: DataType;
  readonly evaluate: (rows: readonly Readonly<Record<string, unknown>>[]) => unknown;
}

export interface ServerInformation {
  readonly startedAt: number;
  readonly uuid: bigint;
  readonly ports: Readonly<Record<string, number>>;
  readonly userFilesPath?: string;
}

/** The current row. The object is only an identity, so an evaluator can count or remember rows. */
export type FunctionRow = object;

export type FunctionEvaluator = (values: readonly unknown[], row: FunctionRow) => unknown;

/** Computes the values of all rows in one block. `columns` has one array of values for each argument. */
export type BlockEvaluator = (columns: readonly (readonly unknown[])[], rows: number) => readonly unknown[];

export interface ScalarFunction {
  /** The canonical ClickHouse name. Aliases and case rules come from the function catalog. */
  readonly name: string;
  /** The exact argument count, or its bounds. */
  readonly arguments: number | readonly [minimum: number, maximum: number];
  /** Positions of arguments that must be constant. Negative positions count from the end. */
  readonly constants?: readonly number[];
  /**
   * `default` returns NULL as soon as an argument is NULL and makes the result Nullable, like most ClickHouse
   * functions. `custom` passes NULL through, and `type` keeps the Nullable wrapper.
   */
  readonly nulls?: 'default' | 'custom';
  /** `keep` leaves the LowCardinality wrapper on `type` and on the result. */
  readonly lowCardinality?: 'default' | 'keep' | 'full';
  /** The function converts a NULL in a Variant or Dynamic argument itself. */
  readonly convertsDynamic?: true;
  /** Marks a function whose result can differ for equal arguments, so it is never folded to a constant. */
  readonly volatile?: true;
  /** The result type. Throw `ClickHouseError` with ILLEGAL_TYPE_OF_ARGUMENT for argument types it rejects. */
  result(args: readonly FunctionArgument[], context: FunctionContext): DataType;
  /** Prepares one call. It runs once for each query, so parse constant arguments here. */
  prepare(args: readonly FunctionArgument[], context: FunctionContext, result: DataType): FunctionEvaluator;
  /** Replaces `prepare` for functions that read other rows. They need `nulls: 'custom'`. */
  block?(args: readonly FunctionArgument[], context: FunctionContext, result: DataType): BlockEvaluator;
}

export interface ResolvedScalarFunction {
  readonly type: DataType;
  readonly evaluate: FunctionEvaluator;
  readonly evaluateBlock?: BlockEvaluator;
}

const definitions = new Map<string, ScalarFunction>();

export function registerScalarFunctions(functions: readonly ScalarFunction[]): void {
  for (const definition of functions) {
    const key = definition.name.toLowerCase();
    if (definitions.has(key)) throw new Error(`Function ${definition.name} is registered twice`);
    definitions.set(key, definition);
  }
}

/** Finds a function by its lower-case canonical name. */
export function scalarFunction(name: string): ScalarFunction | undefined {
  return definitions.get(name);
}

export function scalarFunctionNames(): readonly string[] {
  return [...definitions.values()].map((definition) => definition.name);
}

export function illegalType(context: FunctionContext, type: DataType, position?: number, expected?: string): ClickHouseError {
  const argument = position === undefined ? 'argument' : `argument ${position + 1}`;
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Illegal type ${type} of ${argument} of function ${context.name}${expected === undefined ? '' : `, expected ${expected}`}`);
}

function argumentBounds(definition: ScalarFunction): readonly [number, number] {
  return typeof definition.arguments === 'number' ? [definition.arguments, definition.arguments] : definition.arguments;
}

export function withoutNullable(type: DataType): DataType {
  return isNullableDataType(type) ? type.slice('Nullable('.length, -1) as DataType : type;
}

/** Whether ClickHouse can wrap the type in Nullable. */
export function canBeNullable(type: DataType): boolean {
  return !isNullableDataType(type) && !isArrayDataType(type) && !isMapDataType(type) && !isVariantDataType(type) &&
    !isAggregateFunctionDataType(type) && !isLowCardinalityDataType(type) && type !== 'Dynamic' &&
    !/^JSON\b/.test(type);
}

export function nullable(type: DataType): DataType {
  return canBeNullable(type) ? `Nullable(${type})` as DataType : type;
}

/** A volatile call keeps its value for a row, so an alias shows the same value everywhere in the query. */
function rememberRows(evaluate: FunctionEvaluator): FunctionEvaluator {
  const values = new WeakMap<object, unknown>();
  return (args, row) => {
    if (values.has(row)) return values.get(row);
    const value = evaluate(args, row);
    values.set(row, value);
    return value;
  };
}

/** Applies ClickHouse's shared argument rules, then resolves the call for one query. */
export function resolveScalarFunction(
  definition: ScalarFunction,
  declared: readonly Omit<FunctionArgument, 'type'>[],
  context: FunctionContext,
  defaultValue: (type: DataType) => unknown,
): ResolvedScalarFunction {
  const [minimum, maximum] = argumentBounds(definition);
  if (declared.length < minimum || declared.length > maximum) {
    const expected = minimum === maximum ? String(minimum) :
      maximum === Infinity ? `at least ${minimum}` : `${minimum} to ${maximum}`;
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
      `Number of arguments for function ${context.name} doesn't match: passed ${declared.length}, should be ${expected}`);
  }
  for (const position of definition.constants ?? []) {
    const argument = declared[position < 0 ? declared.length + position : position];
    if (argument !== undefined && !argument.constant) {
      throw new ClickHouseError('ILLEGAL_COLUMN',
        `Argument at index ${position < 0 ? declared.length + position : position} for function ${context.name} must be constant`);
    }
  }

  const lowCardinalityMode = definition.lowCardinality ?? 'default';
  let lowCardinalityColumns = 0;
  let ordinaryColumns = 0;
  let hasLowCardinality = false;
  const plain = declared.map((argument) => {
    if (lowCardinalityMode === 'keep' || !isLowCardinalityDataType(argument.declaredType)) {
      if (!argument.constant) ordinaryColumns += 1;
      return lowCardinalityMode === 'default' && argument.declaredType.includes('LowCardinality(')
        ? removeLowCardinalityFromType(argument.declaredType) : argument.declaredType;
    }
    hasLowCardinality = true;
    if (!argument.constant) lowCardinalityColumns += 1;
    return lowCardinalityElementDataType(argument.declaredType) as DataType;
  });

  const defaultNulls = (definition.nulls ?? 'default') === 'default';
  if (defaultNulls && plain.includes('Nullable(Nothing)' as DataType)) {
    return { type: 'Nullable(Nothing)' as DataType, evaluate: () => null };
  }
  const hasNullable = defaultNulls && plain.some(isNullableDataType);
  const args: FunctionArgument[] = declared.map((argument, index) => ({
    ...argument, type: defaultNulls ? withoutNullable(plain[index]!) : plain[index]!,
  }));
  const isMissing = (argument: FunctionArgument): boolean => argument.constant && argument.value === null &&
    !(definition.convertsDynamic === true && (argument.type === 'Dynamic' || isVariantDataType(argument.type)));
  if (defaultNulls && args.some(isMissing)) {
    const type = nullable(definition.result(args.map((argument) => isMissing(argument)
      ? { ...argument, value: defaultValue(argument.type) } : argument), context));
    const value = isNullableDataType(type) ? null : defaultValue(type);
    return { type, evaluate: () => value };
  }

  const plainResult = definition.result(args, context);
  let type = hasNullable ? nullable(plainResult) : plainResult;
  if (lowCardinalityMode === 'default' && hasLowCardinality && lowCardinalityColumns <= 1 && ordinaryColumns === 0) {
    type = lowCardinalityIfAllowed(type);
  }
  const direct = definition.prepare(args, context, plainResult);
  const prepared = definition.volatile === true ? rememberRows(direct) : direct;
  if (definition.block !== undefined) return { type, evaluate: direct, evaluateBlock: definition.block(args, context, plainResult) };
  if (!hasNullable) return { type, evaluate: prepared };
  const missing = canBeNullable(plainResult) ? null : defaultValue(plainResult);
  return {
    type,
    evaluate: (values, row) => {
      for (let index = 0; index < values.length; index += 1) if (values[index] === null) return missing;
      return prepared(values, row);
    },
  };
}
