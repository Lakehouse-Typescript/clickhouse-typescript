import { ClickHouseError } from '../error-definitions.js';
import { provideBuiltInResultTypes } from '../storage/aggregates/built-in.js';
import { provideRowFormatter } from '../storage/aggregates/group-format.js';
import { defaultValueOf } from '../storage/aggregates/support.js';
import {
  isExactAggregateName, registeredAggregate, resolveAggregate, rewriteOrNull, windowOnlyError, withoutLowCardinality,
  type AggregateInstance,
} from '../storage/aggregates/registry.js';
import { decimalTypeInfo, formatDecimalText } from '../storage/decimal.js';
import {
  arrayElementDataType, isArrayDataType, isLowCardinalityDataType, isNullableDataType, isTupleDataType, lowCardinalityElementDataType,
  simpleAggregateFunctionInfo, tupleFields, type AggregateFunctionParameter, type DataType,
} from '../storage/types.js';
import type { Expression } from './ast.js';
import { formatGroup } from './format-group.js';
import { groupsInTableOrder } from './group-order.js';

type Row = Readonly<Record<string, unknown>>;
type Columns = ReadonlyMap<string, DataType>;

/** The parts of the engine that calls of registered aggregates need. */
export interface AggregateEngine {
  typeOf(argument: Expression, columns: Columns): DataType | undefined;
  valueOf(argument: Expression, row: Row, columns: Columns): unknown;
  isConstant(argument: Expression): boolean;
  isNullLiteral(argument: Expression): boolean;
  /** The text that identifies an expression as a grouping key. */
  keyOf(expression: Expression): string;
  setting(name: string): unknown;
  /** The result type of an aggregate that the registry does not know, for its state type. */
  resultTypeOfState(stateType: DataType): DataType | undefined;
}

/** The rows of a frame: positions `start` to `end` of the partition, both included. */
export interface FrameBounds {
  readonly start: number;
  readonly end: number;
}

interface ResolvedCall {
  readonly name: string;
  readonly columns: Columns;
  readonly columnCount: number;
  readonly parameters: readonly AggregateFunctionParameter[] | undefined;
  readonly instance: AggregateInstance;
}

/** The functions that need a setting, with the older name of each setting. */
const GATED = [
  {
    names: /^timeseries/, settings: ['enable_time_series_aggregate_functions', 'allow_experimental_time_series_aggregate_functions'],
    message: 'is in private preview and disabled by default. Enable it with setting enable_time_series_aggregate_functions',
  },
  {
    names: /^sequencenextnode$/, settings: ['enable_funnel_functions', 'allow_experimental_funnel_functions'],
    message: 'is experimental. Set `enable_funnel_functions` setting to enable it',
  },
  { names: /^flamegraph$/, settings: ['allow_introspection_functions'] },
] as const;

/** Connects the aggregate registry with the expression engine. */
export class AggregateCalls {
  // The engine passes the same argument list for every group of a query.
  private readonly calls = new WeakMap<readonly Expression[], ResolvedCall>();
  /** For the rows of a total: the rows of the groups it consists of. */
  private readonly merged = new WeakMap<readonly Row[], readonly (readonly Row[])[]>();
  /** Finds the parts of the totals when a registered aggregate asks for them. Other queries do not pay for it. */
  private readonly plans = new WeakMap<readonly Row[], () => void>();

  constructor(private readonly engine: AggregateEngine) {
    provideBuiltInResultTypes((stateType) => engine.resultTypeOfState(stateType));
    provideRowFormatter(formatGroup);
  }

  /** Whether the registry evaluates this function. The name is in lower case. */
  handles(name: string): boolean {
    return registeredAggregate(name) !== undefined;
  }

  /** ClickHouse compares the combinators and most function names with their letter case. */
  validateName(name: string, written: string | undefined): void {
    const parsed = registeredAggregate(name);
    if (parsed === undefined) return;
    if (written !== undefined && !isExactAggregateName(parsed, written)) {
      throw new ClickHouseError('UNKNOWN_FUNCTION', `Function with name \`${written}\` does not exist`);
    }
    const gate = GATED.find(({ names }) => names.test(parsed.base));
    if (gate !== undefined && !gate.settings.some((setting) => this.engine.setting(setting) === true)) {
      if (!('message' in gate)) {
        throw new ClickHouseError('FUNCTION_NOT_ALLOWED',
          "Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0");
      }
      throw new ClickHouseError('UNKNOWN_AGGREGATE_FUNCTION', `Aggregate function ${parsed.definition?.name ?? name} ${gate.message}`);
    }
  }

  parameters(expressions: readonly Expression[] | undefined, columns: Columns): readonly AggregateFunctionParameter[] | undefined {
    return expressions?.map((expression) => {
      if (!this.engine.isConstant(expression)) {
        throw new ClickHouseError('BAD_ARGUMENTS', 'Parameters of aggregate functions must be constant');
      }
      const value = this.engine.valueOf(expression, {}, columns);
      return parameterValue(value, value === null ? undefined : this.engine.typeOf(expression, columns));
    });
  }

  resolve(
    name: string, args: readonly Expression[], columns: Columns, parameters: readonly AggregateFunctionParameter[] | undefined,
  ): AggregateInstance {
    const cached = this.calls.get(args);
    if (cached !== undefined && cached.name === name && cached.columns === columns && cached.columnCount === columns.size &&
        sameParameters(cached.parameters, parameters)) return cached.instance;
    const types = args.map((argument) => {
      if (argument.kind === 'star') throw new ClickHouseError('BAD_ARGUMENTS', `Aggregate function ${name} does not accept *`);
      const type = this.engine.isNullLiteral(argument) ? 'Nullable(Nothing)' as DataType :
        this.engine.typeOf(argument, columns) ?? intervalType(argument);
      if (type === undefined) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Unsupported argument of aggregate function ${name}`);
      }
      return simpleAggregateFunctionInfo(type)?.argumentType ?? type;
    });
    const instance = resolveAggregate(rewriteOrNull(registeredAggregate(name)!), types, parameters ?? []);
    this.calls.set(args, { name, columns, columnCount: columns.size, parameters, instance });
    return instance;
  }

  evaluate(
    name: string, args: readonly Expression[], rows: readonly Row[], columns: Columns,
    parameters: readonly AggregateFunctionParameter[] | undefined,
  ): unknown {
    const instance = this.resolve(name, args, columns, parameters);
    if (instance.definition.windowOnly === true) {
      throw windowOnlyError(instance.name);
    }
    return instance.finalize(this.stateOf(instance, args, rows, columns));
  }

  /** ClickHouse computes a total from the states of the groups, not from the rows. That matters when the order of the rows does. */
  mergeTotals(total: readonly Row[], groups: readonly (readonly Row[])[], keys: readonly Expression[], columns: Columns): void {
    if (total.length === 0) return;
    this.plans.set(total, () => {
      const types = this.keyTypes(keys, columns);
      if (types === undefined) return;
      this.merged.set(total, groupsInTableOrder(groups, types, (rows) => keys.map((key) => this.engine.valueOf(key, rows[0]!, columns))));
    });
  }

  /** WITH TOTALS and CUBE merge the state of each group into a new state first. A few functions lose something there. */
  mergeEachGroup(groups: readonly { readonly rows: readonly Row[] }[]): void {
    for (const { rows } of groups) this.merged.set(rows, [rows]);
  }

  /** Each level of a ROLLUP comes from the level before it, each set of a CUBE from the groups of all keys. */
  mergeGroupingSets(
    modifier: 'ROLLUP' | 'CUBE', keys: readonly Expression[],
    groups: readonly { readonly rows: readonly Row[]; readonly activeKeyExpressions: ReadonlySet<string> }[], columns: Columns,
  ): void {
    let planned = false;
    const plan = (): void => {
      if (!planned) this.findParts(modifier, keys, groups, columns);
      planned = true;
    };
    for (const { rows } of groups) this.plans.set(rows, plan);
  }

  private keyTypes(keys: readonly Expression[], columns: Columns): readonly DataType[] | undefined {
    const types = keys.map((key) => this.engine.typeOf(key, columns));
    return types.includes(undefined) ? undefined : (types as DataType[]).map(withoutLowCardinality);
  }

  private findParts(
    modifier: 'ROLLUP' | 'CUBE', keys: readonly Expression[],
    groups: readonly { readonly rows: readonly Row[]; readonly activeKeyExpressions: ReadonlySet<string> }[], columns: Columns,
  ): void {
    const types = this.keyTypes(keys, columns);
    if (types === undefined) return;
    const levels = new Map<ReadonlySet<string>, (readonly Row[])[]>();
    for (const { rows, activeKeyExpressions } of groups) {
      const level = levels.get(activeKeyExpressions);
      if (level === undefined) levels.set(activeKeyExpressions, [rows]);
      else level.push(rows);
    }
    let source: readonly (readonly Row[])[] | undefined;
    for (const [active, level] of levels) {
      if (source !== undefined) {
        const targets = new Map<Row, (readonly Row[])[]>();
        for (const rows of level) {
          const parts: (readonly Row[])[] = [];
          for (const row of rows) targets.set(row, parts);
          this.merged.set(rows, parts);
        }
        for (const part of source) targets.get(part[0]!)?.push(part);
      }
      if (modifier === 'CUBE') {
        if (source !== undefined) continue;
        this.mergeEachGroup(level.map((rows) => ({ rows })));
      }
      source = groupsInTableOrder(level, types, (rows) => keys.map((key, index) =>
        active.has(this.engine.keyOf(key)) ? this.engine.valueOf(key, rows[0]!, columns) : defaultValueOf(types[index]!)));
    }
  }

  private stateOf(instance: AggregateInstance, args: readonly Expression[], rows: readonly Row[], columns: Columns): unknown {
    const state = instance.create();
    this.plans.get(rows)?.();
    const parts = this.merged.get(rows);
    if (parts === undefined) this.addRows(instance, state, args, rows, columns);
    else {
      for (const part of parts) {
        const other = part === rows ? instance.create() : this.stateOf(instance, args, part, columns);
        if (part === rows) this.addRows(instance, other, args, rows, columns);
        instance.merge(state, other);
      }
    }
    return state;
  }

  /** Evaluates a call for the frames of one partition. A frame that only grows keeps its state. */
  evaluateFrames(
    name: string, args: readonly Expression[], rows: readonly Row[], frames: Iterable<FrameBounds>, columns: Columns,
    parameters: readonly AggregateFunctionParameter[] | undefined,
  ): unknown[] {
    const instance = this.resolve(name, args, columns, parameters);
    const inputs = rows.map((row) => args.map((argument) => this.engine.valueOf(argument, row, columns)));
    const output: unknown[] = [];
    let state = instance.create();
    let from = 0;
    let to = 0;
    const compute = instance.overPartition?.(inputs);
    for (const { start, end } of frames) {
      if (compute !== undefined) {
        output.push(compute(output.length, start, Math.max(start, end + 1)));
        continue;
      }
      const stop = Math.max(start, end + 1);
      if (start !== from || stop < to) {
        state = instance.create();
        from = to = start;
      }
      for (; to < stop; to += 1) instance.add(state, inputs[to]!);
      output.push(instance.finalize(state));
    }
    return output;
  }

  private addRows(instance: AggregateInstance, state: unknown, args: readonly Expression[], rows: readonly Row[], columns: Columns): void {
    const { engine } = this;
    const values: unknown[] = new Array(args.length).fill(null);
    for (const row of rows) {
      for (let index = 0; index < args.length; index += 1) values[index] = engine.valueOf(args[index]!, row, columns);
      instance.add(state, values);
    }
  }
}

/** The engine infers no type for intervals. */
function intervalType(argument: Expression): DataType | undefined {
  const unit = argument.kind === 'function' ? /^tointerval([a-z]+)$/.exec(argument.name)?.[1] : undefined;
  return unit === undefined ? undefined : `Interval${unit[0]!.toUpperCase()}${unit.slice(1)}` as DataType;
}

function sameParameters(
  left: readonly AggregateFunctionParameter[] | undefined, right: readonly AggregateFunctionParameter[] | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((value, index) => {
    const other = right[index];
    return Object.is(value, other) || typeof value === 'object' && typeof other === 'object' &&
      JSON.stringify(value, bigintText) === JSON.stringify(other, bigintText);
  });
}

function bigintText(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? `${value}n` : value;
}

/** Keeps integers and floats apart, because they print and validate differently. */
function parameterValue(value: unknown, declared: DataType | undefined): AggregateFunctionParameter {
  let type = declared;
  if (type !== undefined && isLowCardinalityDataType(type)) type = lowCardinalityElementDataType(type) as DataType;
  if (type !== undefined && isNullableDataType(type)) type = type.slice(9, -1) as DataType;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (Array.isArray(value)) {
    if (type !== undefined && isTupleDataType(type)) {
      const fields = tupleFields(type);
      return { tuple: value.map((item, index) => parameterValue(item, fields[index]?.type)) };
    }
    const element = type !== undefined && isArrayDataType(type) ? arrayElementDataType(type) : undefined;
    return value.map((item) => parameterValue(item, element));
  }
  if (type === 'Bool') return Boolean(value);
  if (typeof value === 'bigint') {
    const decimal = type === undefined ? undefined : decimalTypeInfo(type);
    if (decimal === undefined || decimal.width !== 32 && decimal.width !== 64) return value;
    return { decimal: formatDecimalText(value, decimal.scale), width: decimal.width, scale: decimal.scale };
  }
  if (typeof value === 'number') return type !== undefined && !/^(?:Float|BFloat)/.test(type) && Number.isInteger(value) ? BigInt(value) : value;
  throw new ClickHouseError('BAD_ARGUMENTS', 'Unsupported type of an aggregate function parameter');
}
