import {
  aggregateIntegerLayout, aggregateIntegerValue, wrapAggregateInteger, type AggregateIntegerLayout,
} from '../storage/aggregate-sum.js';
import { decodeByteString } from '../storage/byte-string.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { createFloatBitArray, floatBitsKey } from '../storage/float-bits.js';
import { ByteKeyStates, FloatTotal } from '../storage/float-total.js';
import { decimalToFloat64, wideIntegerToFloat64 } from '../storage/integer-to-float.js';
import type { DataType } from '../storage/types.js';
import type { Expression } from './ast.js';
import { bindColumnPredicate, bindColumnValue, type ColumnTestLookup, type Evaluator, type ExpressionRow } from './compiled-expressions.js';

type AggregateCall = Extract<Expression, { kind: 'function' }>;

export interface StreamingContext {
  columnTest: ColumnTestLookup;
  typeOf(expression: Expression): DataType | undefined;
  evaluator(expression: Expression): Evaluator;
  /** The order that min and max use. The direction says which end wins, because NaN never does. */
  compare(type: DataType, left: unknown, right: unknown, direction: 1 | -1): number;
  defaultValue(type: DataType): unknown;
  /** A text that is equal for equal lists of values only. */
  keyOf(values: readonly unknown[]): string;
  /** The result of an aggregate function for all rows of a group. */
  aggregate(call: AggregateCall, rows: readonly ExpressionRow[], grouped: boolean): unknown;
}

/** One aggregate function over all groups. Groups are numbered in the order in which they appear. */
interface Accumulator {
  start(): void;
  add(group: number, row: ExpressionRow, rows: readonly ExpressionRow[]): void;
  addValue?(group: number, value: unknown): void;
  addPair?(group: number, argument: unknown, by: unknown): void;
  /** A reusable scratch tuple. The accumulator may normalize its entries in place. */
  addTuple?(group: number, values: unknown[]): void;
  result(group: number): unknown;
}

/** Row expressions and bound columns feed the same state in the same order. */
function valueAccumulator(evaluate: Evaluator, state: Required<Pick<Accumulator, 'start' | 'addValue' | 'result'>>): Accumulator {
  return { ...state, add: (group, row, rows) => state.addValue(group, evaluate(row, rows)) };
}

export interface StreamedGroup {
  readonly firstRow: ExpressionRow | undefined;
  /** The result of an aggregate function. It is calculated when it is asked for, because `toTypeName` never does. */
  readonly value: (index: number) => unknown;
}

export interface StreamingAggregation {
  add(row: ExpressionRow): void;
  /** Bind simple aggregates to column arrays. Only the first row of each group needs a row object. */
  bindColumns(columns: ReadonlyMap<string, readonly unknown[]>, rowAt: (index: number) => ExpressionRow):
    ((index: number) => void) | undefined;
  finish(): readonly StreamedGroup[];
}

const PENDING = Symbol('pending');
// Avoid a Map per row when the leading columns are nearly unique.
const MAX_GROUP_PREFIXES = 4096;
const COLUMN_AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max', 'uniqexact', 'any', 'anylast']);
const CONDITIONAL_AGGREGATES = new Set([
  'countif', 'sumif', 'avgif', 'minif', 'maxif', 'anyif', 'anylastif', 'argminif', 'argmaxif', 'uniqexactif',
]);

/** Totals are kept as numbers for as long as every integer in between is exact. */
const EXACT_LIMIT = 2 ** 52;
const SURROGATE_OR_ABOVE = /[\ud800-\uffff]/;

/**
 * Calculates aggregates while the rows are read, so that a query needs memory for its groups and not for its rows. Functions
 * that are not supported here get the rows of a group at the end. Without such a function there are no rows to keep.
 */
export function createStreamingAggregation(
  keys: readonly Expression[],
  calls: readonly AggregateCall[],
  context: StreamingContext,
): StreamingAggregation {
  const order = additionOrder(keys, context);
  const accumulators: Accumulator[] = [];
  /** The rows of every group, if a function needs them. */
  let groupRows: ExpressionRow[][] | undefined;
  for (const call of calls) {
    accumulators.push(createAccumulator(call, context, order) ?? overRows(call, groupRows ??= [], order !== 'block', context));
  }
  const firstRows: (ExpressionRow | undefined)[] = [];
  const start = (row?: ExpressionRow): number => {
    firstRows.push(row);
    groupRows?.push([]);
    for (const accumulator of accumulators) accumulator.start();
    return firstRows.length - 1;
  };
  const evaluators = keys.map((key) => context.evaluator(key));
  // Reuse one tuple while preserving the bits of floating point keys.
  const keyValues = createFloatBitArray<unknown>();
  const root = new Map<unknown, number>();
  const groupOf = groupFinder(root, context, start);
  if (keys.length === 0) start();
  return {
    bindColumns(columns, rowAt) {
      if (groupRows !== undefined) return undefined;
      const fallback = (expression: Expression, index: number) => {
        const row = rowAt(index);
        return context.evaluator(expression)(row, [row]);
      };
      const bind = (expression: Expression) => bindColumnValue(expression, (item) => context.typeOf(item), columns, fallback);
      const readKeys: Array<(index: number) => unknown> = [];
      for (const key of keys) {
        const read = bind(key);
        if (!read) return undefined;
        readKeys.push(read);
      }
      const inputs: Array<(group: number, index: number) => void> = [];
      for (const [i, call] of calls.entries()) {
        const { addValue: add, addPair, addTuple } = accumulators[i]!;
        const [arg, by] = call.arguments;
        const conditional = CONDITIONAL_AGGREGATES.has(call.name);
        const matches = conditional
          ? bindColumnPredicate(call.arguments.at(-1)!, (column) => context.typeOf(column), columns, context.columnTest) : undefined;
        if (conditional && !matches) return undefined;
        if (addTuple !== undefined) {
          const sources: (readonly unknown[])[] = [];
          const args = conditional ? call.arguments.slice(0, -1) : call.arguments;
          for (const argument of args) {
            if (argument.kind !== 'identifier') return undefined;
            const column = columns.get(argument.name);
            if (column === undefined) return undefined;
            sources.push(column);
          }
          const tuple = createFloatBitArray<unknown>();
          inputs.push((group, index) => {
            if (matches && !matches(index)) return;
            for (let j = 0; j < sources.length; j += 1) tuple[j] = sources[j]![index];
            addTuple(group, tuple);
          });
          continue;
        }
        if (addPair !== undefined) {
          if (arg?.kind === 'identifier' && by?.kind === 'identifier') {
            const values = columns.get(arg.name);
            const scores = columns.get(by.name);
            if (values === undefined || scores === undefined) return undefined;
            inputs.push(matches
              ? (group, index) => { if (matches(index)) addPair(group, values[index], scores[index]); }
              : (group, index) => addPair(group, values[index], scores[index]));
            continue;
          }
          const value = arg && bind(arg);
          const score = by && bind(by);
          if (!value || !score) return undefined;
          inputs.push((group, index) => {
            const item = value(index);
            const rank = score(index);
            if (!matches || matches(index)) addPair(group, item, rank);
          });
          continue;
        }
        if (add === undefined) return undefined;
        if (call.name === 'count' && (arg === undefined || arg.kind === 'star')) {
          inputs.push((group) => add(group, 1));
        } else if (call.name === 'countif' && call.arguments.length === 1 && matches) {
          inputs.push((group, index) => { if (matches(index)) add(group, 1); });
        } else {
          if (!conditional && !COLUMN_AGGREGATES.has(call.name)) return undefined;
          if (arg?.kind === 'identifier') {
            const values = columns.get(arg.name);
            if (!values) return undefined;
            inputs.push(matches
              ? (group, index) => add(group, matches(index) ? values[index] : null)
              : (group, index) => add(group, values[index]));
            continue;
          }
          const read = arg && bind(arg);
          if (!read) return undefined;
          inputs.push(matches ? (group, index) => {
            // Evaluate before the mask, even for rejected rows. They still occupy a lane in float sums.
            const item = read(index);
            add(group, matches(index) ? item : null);
          } : (group, index) => add(group, read(index)));
        }
      }
      // One integer key needs neither a tuple nor a per-value type check.
      const key = keys.length === 1 ? keys[0] : undefined;
      const integers = key?.kind === 'identifier' && /^U?Int(8|16|32|64)$/.test(context.typeOf(key) ?? '')
        ? columns.get(key.name) : undefined;
      return (index) => {
        let group = 0;
        if (integers !== undefined) {
          const value = integers[index];
          const found = root.get(value);
          if (found === undefined) root.set(value, group = start(rowAt(index)));
          else group = found;
        } else {
          for (let i = 0; i < readKeys.length; i += 1) keyValues[i] = readKeys[i]!(index);
          group = groupOf(keyValues);
          firstRows[group] ??= rowAt(index);
        }
        for (let i = 0; i < inputs.length; i += 1) inputs[i]!(group, index);
      };
    },
    add(row) {
      const rows = [row];
      for (let i = 0; i < evaluators.length; i += 1) keyValues[i] = evaluators[i]!(row, rows);
      const group = groupOf(keyValues);
      firstRows[group] ??= row;
      groupRows?.[group]!.push(row);
      for (let index = 0; index < accumulators.length; index += 1) accumulators[index]!.add(group, row, rows);
    },
    finish: () => firstRows.map((firstRow, group) => {
      const values: unknown[] = new Array(accumulators.length).fill(PENDING);
      const value = (index: number): unknown => {
        if (values[index] === PENDING) values[index] = accumulators[index]!.result(group);
        return values[index];
      };
      return { firstRow, value };
    }),
  };
}

/** Rows and column blocks use the same index. */
function groupFinder(
  root: Map<unknown, number>, context: StreamingContext, start: () => number,
): (values: readonly unknown[]) => number {
  const prefixes: Map<unknown, number>[] = [];
  const encoded = new Map<string, number>();
  const find = <Key>(groups: Map<Key, number>, key: Key): number => {
    let group = groups.get(key);
    if (group === undefined) groups.set(key, group = start());
    return group;
  };
  return (values) => {
    if (values.length === 0) return 0;
    const leaf = tupleLeaf(root, prefixes, values);
    return leaf ? find(leaf, values[values.length - 1]) : find(encoded, context.keyOf(values));
  };
}

/**
 * Follow one map per shared prefix so repeated tuples need no string encoding. Earlier maps
 * store indexes into the list of maps. Once full, keep existing paths and encode other tuples.
 */
function tupleLeaf(
  root: Map<unknown, number>, prefixes: Map<unknown, number>[], values: readonly unknown[],
): Map<unknown, number> | undefined {
  let node = root;
  for (let i = 0; i < values.length - 1; i += 1) {
    const value = values[i];
    if (!isPlainKey(value)) return undefined;
    let next = node.get(value);
    if (next === undefined) {
      if (prefixes.length >= MAX_GROUP_PREFIXES) return undefined;
      next = prefixes.length;
      node.set(value, next);
      prefixes.push(new Map());
    }
    node = prefixes[next]!;
  }
  return isPlainKey(values[values.length - 1]) ? node : undefined;
}

/** Map compares bytes by identity and merges distinct NaN payloads and signed zeros. */
function isPlainKey(value: unknown): boolean {
  if (typeof value === 'number') return value === value && !Object.is(value, -0);
  return value === null || typeof value === 'string' || typeof value === 'bigint' || typeof value === 'boolean';
}

/** `wide` stands for the numbers that are always bigint values, and `other` for types that are only counted or picked. */
export type AggregateKind = 'integer' | 'wide' | 'float' | 'text' | 'time' | 'id' | 'other';

export interface AggregateArgument {
  readonly kind: AggregateKind;
  readonly plain: string;
  readonly nullable: boolean;
}

export function aggregateArgument(type: DataType | undefined): AggregateArgument | undefined {
  if (type === undefined) return undefined;
  let plain: string = type;
  if (plain.startsWith('LowCardinality(')) plain = plain.slice(15, -1);
  const nullable = plain.startsWith('Nullable(');
  if (nullable) plain = plain.slice(9, -1);
  if (/^U?Int(?:8|16|32|64)$/.test(plain)) return { kind: 'integer', plain, nullable };
  if (plain === 'Float32' || plain === 'Float64') return { kind: 'float', plain, nullable };
  if (plain === 'String') return { kind: 'text', plain, nullable };
  if (plain === 'Date' || plain === 'Date32' || plain === 'DateTime' || /^DateTime(?:64)?\(/.test(plain)) {
    return { kind: 'time', plain, nullable };
  }
  if (/^U?Int(?:128|256)$/.test(plain) || decimalTypeInfo(plain as DataType) !== undefined) return { kind: 'wide', plain, nullable };
  if (plain === 'UUID' || plain === 'IPv4' || plain === 'IPv6') return { kind: 'id', plain, nullable };
  if (plain === 'Bool' || /^(?:Enum(?:8|16)|FixedString)\(/.test(plain)) return { kind: 'other', plain, nullable };
  return undefined;
}

function isTrue(value: unknown): boolean {
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value !== 0n;
  return value !== null && value !== undefined && value !== '';
}

/** How ClickHouse adds floating point numbers: without groups, for groups with a key of one byte, or row by row. */
type AdditionOrder = 'block' | 'byteKey' | 'rows';

function additionOrder(keys: readonly Expression[], context: StreamingContext): AdditionOrder {
  if (keys.length === 0) return 'block';
  const variable = keys.filter((key) => key.kind !== 'literal');
  if (variable.length !== 1) return 'rows';
  let key: Expression = variable[0]!;
  // ClickHouse groups by the argument instead, because different arguments give different texts.
  while (key.kind === 'function' && key.name === 'tostring' && key.arguments.length === 1) key = key.arguments[0]!;
  return /^(?:U?Int8$|Bool$|Enum8\()/.test(context.typeOf(key) ?? '') ? 'byteKey' : 'rows';
}

/** The result of a function that needs all rows of its group. The rows are kept once for all functions. */
function overRows(
  call: AggregateCall, groups: readonly (readonly ExpressionRow[])[], grouped: boolean, context: StreamingContext,
): Accumulator {
  return { start: () => undefined, add: () => undefined, result: (group) => context.aggregate(call, groups[group]!, grouped) };
}

function createAccumulator(call: AggregateCall, context: StreamingContext, order: AdditionOrder): Accumulator | undefined {
  if (call.parameters !== undefined || call.correlated !== undefined) return undefined;
  // This also refuses a name with the wrong letter case.
  context.typeOf(call);
  const { name, arguments: args } = call;
  if (args.some((argument) => argument.kind === 'literal' && argument.value === null)) return undefined;
  if (name === 'count') {
    if (args.length === 0 || args.length === 1 && args[0]!.kind === 'star') return countAccumulator(() => true);
    if (args.length !== 1 || aggregateArgument(context.typeOf(args[0]!)) === undefined) return undefined;
    const evaluate = context.evaluator(args[0]!);
    return countAccumulator((row, rows) => evaluate(row, rows) !== null);
  }
  const conditional = CONDITIONAL_AGGREGATES.has(name);
  let condition: Evaluator | undefined;
  if (conditional) {
    const expression = args.at(-1);
    const type = expression === undefined ? undefined : context.typeOf(expression)?.replace(/^Nullable\((.*)\)$/, '$1');
    if (expression === undefined || type !== 'UInt8' && type !== 'Bool') return undefined;
    condition = context.evaluator(expression);
    if (name === 'countif' && args.length === 1) {
      const evaluate = condition;
      return countAccumulator((row, rows) => isTrue(evaluate(row, rows)));
    }
  }
  const base = conditional ? name.slice(0, -2) : name;
  const inputCount = args.length - (conditional ? 1 : 0);
  if (base === 'argmin' || base === 'argmax') {
    if (inputCount !== 2) return undefined;
    return argumentAccumulator(args[0]!, args[1]!, context, base === 'argmin' ? 1 : -1, condition);
  }
  if (base === 'uniqexact' && inputCount > 1) {
    return distinctTuples(args.slice(0, inputCount), context, condition);
  }
  if (inputCount !== 1) return undefined;
  const argument = args[0]!;
  const type = context.typeOf(argument);
  const info = aggregateArgument(type);
  if (type === undefined || info === undefined || argument.kind === 'star') return undefined;
  const evaluate = context.evaluator(argument);
  // Only plain columns are added in lanes when there are groups.
  const floatOrder = order === 'byteKey' && (info.nullable || conditional) ? 'rows' : order;
  // ClickHouse evaluates aggregate inputs before applying the If mask.
  const value: Evaluator = condition === undefined ? evaluate : (row, rows) => {
    const item = evaluate(row, rows);
    return isTrue(condition(row, rows)) ? item : null;
  };
  switch (base) {
    case 'count': return countAccumulator((row, rows) => value(row, rows) !== null);
    case 'sum': return info.kind === 'integer' ? integerSum(value, info.plain, info.nullable)
      : info.kind === 'float' ? floatSum(value, info.nullable, floatOrder) : info.kind === 'wide' ? wideSum(value, type, info.nullable) : undefined;
    case 'avg': return info.kind === 'integer' ? integerAverage(value, info.plain, info.nullable)
      : info.kind === 'float' ? floatAverage(value, info.nullable, floatOrder)
        : info.kind === 'wide' ? wideAverage(value, type, info.nullable) : undefined;
    case 'min': case 'max':
      return info.kind === 'id' || info.kind === 'other' ? undefined : extreme(value, type, info.kind, info.nullable, base === 'min' ? 1 : -1, context);
    case 'any': case 'anylast': return order === 'byteKey' && !info.nullable && !conditional && isSmallValue(info)
      ? anyOfLanes(value, base === 'anylast') : anyValue(value, type, info.nullable, base === 'anylast', context);
    case 'uniqexact':
      if (info.kind === 'float') return argument.kind === 'identifier'
        ? distinct(value, info.plain === 'Float32' ? 32 : 64) : undefined;
      return info.kind === 'other' ? undefined : distinct(value);
    default: return undefined;
  }
}

function countAccumulator(matches: (row: ExpressionRow, rows: readonly ExpressionRow[]) => boolean): Accumulator {
  const counts: number[] = [];
  return {
    start: () => { counts.push(0); },
    addValue: (group, value) => { if (value !== null) counts[group]! += 1; },
    add: (group, row, rows) => { if (matches(row, rows)) counts[group]! += 1; },
    result: (group) => BigInt(counts[group]!),
  };
}

interface IntegerTotals {
  start(): void;
  /** Adds a value and returns whether there was one. */
  add(group: number, value: unknown): boolean;
  total(group: number): bigint;
}

function integerTotals(plain: string): IntegerTotals {
  const totals: number[] = [];
  const large: bigint[] = [];
  const signed = plain.startsWith('Int');
  return {
    start: () => {
      totals.push(0);
      large.push(0n);
    },
    add: (group, value) => {
      if (value === null) return false;
      const number = Number(value);
      if (number > EXACT_LIMIT || number < -EXACT_LIMIT) {
        large[group]! += BigInt(value as bigint);
        return true;
      }
      const total = totals[group]! + number;
      if (total > EXACT_LIMIT || total < -EXACT_LIMIT) {
        large[group]! += BigInt(total);
        totals[group] = 0;
      } else {
        totals[group] = total;
      }
      return true;
    },
    total: (group) => {
      const total = large[group]! + BigInt(totals[group]!);
      return signed ? BigInt.asIntN(64, total) : BigInt.asUintN(64, total);
    },
  };
}

function integerSum(value: Evaluator, plain: string, nullable: boolean): Accumulator {
  const totals = integerTotals(plain);
  const seen: boolean[] = [];
  return valueAccumulator(value, {
    start: () => {
      totals.start();
      seen.push(false);
    },
    addValue: (group, item) => { if (totals.add(group, item)) seen[group] = true; },
    result: (group) => nullable && !seen[group] ? null : totals.total(group),
  });
}

function integerAverage(value: Evaluator, plain: string, nullable: boolean): Accumulator {
  const totals = integerTotals(plain);
  const counts: number[] = [];
  return valueAccumulator(value, {
    start: () => {
      totals.start();
      counts.push(0);
    },
    addValue: (group, item) => { if (totals.add(group, item)) counts[group]! += 1; },
    result: (group) => counts[group] === 0 ? nullable ? null : NaN : Number(totals.total(group)) / counts[group]!,
  });
}

interface FloatTotals {
  start(): void;
  add(group: number, value: number): void;
  total(group: number): number;
}

function floatTotals(order: AdditionOrder): FloatTotals {
  if (order === 'byteKey') {
    const totals = new ByteKeyStates<number>(0, (total, value) => total + (value as number), (total, other) => total + other);
    return { start: () => { totals.start(); }, add: (group, value) => { totals.add(group, value); }, total: (group) => totals.state(group) };
  }
  if (order === 'block') {
    const totals: FloatTotal[] = [];
    return {
      start: () => { totals.push(new FloatTotal()); },
      add: (group, value) => { totals[group]!.add(value); },
      total: (group) => totals[group]!.value(),
    };
  }
  const totals: number[] = [];
  return {
    start: () => { totals.push(0); },
    add: (group, value) => { totals[group]! += value; },
    total: (group) => totals[group]!,
  };
}

function floatAccumulator(
  value: Evaluator, order: AdditionOrder, result: (total: number, count: number) => number | null,
): Accumulator {
  const totals = floatTotals(order);
  const counts: number[] = [];
  return valueAccumulator(value, {
    start: () => {
      totals.start();
      counts.push(0);
    },
    addValue: (group, number) => {
      totals.add(group, number === null ? 0 : Number(number));
      if (number !== null) counts[group]! += 1;
    },
    result: (group) => result(totals.total(group), counts[group]!),
  });
}

function floatSum(value: Evaluator, nullable: boolean, order: AdditionOrder): Accumulator {
  return floatAccumulator(value, order, (total, count) => nullable && count === 0 ? null : total);
}

function floatAverage(value: Evaluator, nullable: boolean, order: AdditionOrder): Accumulator {
  return floatAccumulator(value, order, (total, count) => nullable && count === 0 ? null : total / count);
}

/** The sum of the bigint values of Decimal and wide integer columns, with the layout that ClickHouse gives the total. */
function wideTotals(type: DataType): { readonly layout: AggregateIntegerLayout; readonly totals: bigint[]; readonly counts: number[] } {
  const layout = aggregateIntegerLayout(type);
  if (layout === undefined) throw new Error('Cannot sum values of type ' + type);
  return { layout, totals: [], counts: [] };
}

function wideAccumulator(value: Evaluator, type: DataType, result: (total: bigint, count: number) => unknown): Accumulator {
  const { layout, totals, counts } = wideTotals(type);
  return valueAccumulator(value, {
    start: () => {
      totals.push(0n);
      counts.push(0);
    },
    addValue: (group, number) => {
      if (number === null) return;
      totals[group]! += aggregateIntegerValue(number);
      counts[group]! += 1;
    },
    result: (group) => result(wrapAggregateInteger(totals[group]!, layout), counts[group]!),
  });
}

function wideSum(value: Evaluator, type: DataType, nullable: boolean): Accumulator {
  return wideAccumulator(value, type, (total, count) => nullable && count === 0 ? null : total);
}

function wideAverage(value: Evaluator, type: DataType, nullable: boolean): Accumulator {
  return wideAccumulator(value, type, (total, count) => averageOfTotal(total, count, type, nullable));
}

/** The average of integer or Decimal values from their total. */
export function averageOfTotal(total: bigint, count: number, type: DataType, nullable: boolean): number | null {
  if (count === 0) return nullable ? null : NaN;
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return decimalToFloat64(total, { width: Math.max(128, decimal.width), scale: decimal.scale }) / count;
  return (aggregateIntegerLayout(type)!.bits > 64 ? wideIntegerToFloat64(total) : Number(total)) / count;
}

/** Compares two values of one type for min and max, with short cuts for the types whose order JavaScript shares. */
export function aggregateComparison(
  type: DataType, kind: AggregateKind, direction: 1 | -1, context: StreamingContext,
): (value: unknown, best: unknown) => boolean {
  return (value, best) => {
    // Only NaN needs the direction-aware ordering for floating point values.
    if (typeof value === 'number' && typeof best === 'number' &&
        (kind !== 'float' || !Number.isNaN(value) && !Number.isNaN(best))) return direction === 1 ? value < best : value > best;
    if (typeof value === 'bigint' && typeof best === 'bigint') return direction === 1 ? value < best : value > best;
    if (typeof value === 'string' && typeof best === 'string' &&
        !SURROGATE_OR_ABOVE.test(value) && !SURROGATE_OR_ABOVE.test(best)) return direction === 1 ? value < best : value > best;
    const compared = context.compare(type, value, best, direction);
    return direction === 1 ? compared < 0 : compared > 0;
  };
}

function extreme(
  value: Evaluator, type: DataType, kind: AggregateKind, nullable: boolean, direction: 1 | -1, context: StreamingContext,
): Accumulator {
  const best: unknown[] = [null];
  best.pop();
  const wins = aggregateComparison(type, kind, direction, context);
  return valueAccumulator(value, {
    start: () => { best.push(null); },
    addValue: (group, candidate) => {
      if (candidate !== null && (best[group] === null || wins(candidate, best[group]))) best[group] = candidate;
    },
    result: (group) => best[group] ?? (nullable ? null : context.defaultValue(type)),
  });
}

/** Values of at most eight bytes, which ClickHouse keeps in one state per lane when the key of a group is one byte. */
function isSmallValue({ kind, plain }: AggregateArgument): boolean {
  return kind === 'integer' || kind === 'float' || kind === 'time' || plain.startsWith('Enum') || plain === 'Bool' ||
    kind === 'wide' && (decimalTypeInfo(plain)?.width ?? 128) <= 64;
}

function anyOfLanes(value: Evaluator, last: boolean): Accumulator {
  const merged = last ? (state: unknown, other: unknown): unknown => other ?? state : (state: unknown, other: unknown): unknown => state ?? other;
  const states = new ByteKeyStates<unknown>(null, merged, merged);
  return valueAccumulator(value, {
    start: () => { states.start(); },
    addValue: (group, item) => { states.add(group, item); },
    result: (group) => states.state(group),
  });
}

function anyValue(value: Evaluator, type: DataType, nullable: boolean, last: boolean, context: StreamingContext): Accumulator {
  const chosen: unknown[] = [null];
  chosen.pop();
  const addValue = (group: number, candidate: unknown) => {
    if (candidate !== null && (last || chosen[group] === null)) chosen[group] = candidate;
  };
  return valueAccumulator(value, {
    start: () => { chosen.push(null); },
    addValue,
    result: (group) => chosen[group] ?? (nullable ? null : context.defaultValue(type)),
  });
}

/** Use the GROUP BY key for scalar columns whose stored values identify an exact tuple. */
function distinctTuples(
  args: readonly Expression[], context: StreamingContext, condition?: Evaluator,
): Accumulator | undefined {
  for (const arg of args) {
    if (arg.kind !== 'identifier') return undefined;
    const info = aggregateArgument(context.typeOf(arg));
    if (!info || info.kind === 'id' || info.kind === 'other' && info.plain !== 'Bool') return undefined;
  }
  const read = args.map((arg) => context.evaluator(arg));
  const tuple = createFloatBitArray<unknown>();
  // Share the prefix budget across all groups, keeping the encoded fallback separate.
  const prefixes: Map<unknown, number>[] = [];
  const roots: Map<unknown, number>[] = [];
  const counts: number[] = [];
  const encoded: Set<string>[] = [];
  const addTuple = (group: number, values: unknown[]) => {
    for (let i = 0; i < values.length; i += 1) {
      const value = values[i];
      if (value === null) return;
      // Native input can carry the same String as UTF-8 bytes or text.
      if (value instanceof Uint8Array) values[i] = decodeByteString(value);
    }
    let root = roots[group];
    if (!root && prefixes.length < MAX_GROUP_PREFIXES) roots[group] = root = new Map();
    const leaf = root && tupleLeaf(root, prefixes, values);
    if (!leaf) {
      (encoded[group] ??= new Set()).add(context.keyOf(values));
      return;
    }
    const key = values[values.length - 1];
    if (!leaf.has(key)) {
      leaf.set(key, counts[group]!);
      counts[group]! += 1;
    }
  };
  return {
    start: () => { counts.push(0); },
    addTuple,
    add: (group, row, rows) => {
      if (condition && !isTrue(condition(row, rows))) return;
      for (let i = 0; i < read.length; i += 1) tuple[i] = read[i]!(row, rows);
      addTuple(group, tuple);
    },
    result: (group) => BigInt(counts[group]! + (encoded[group]?.size ?? 0)),
  };
}

function distinct(value: Evaluator, floatWidth?: 32 | 64): Accumulator {
  const sets: Set<unknown>[] = [];
  // A String can contain any text prefix, including one used to tag encoded bytes.
  const binary: Set<string>[] = [];
  return valueAccumulator(value, {
    start: () => { sets.push(new Set()); },
    addValue: (group, item) => {
      if (item === null) return;
      if (item instanceof Uint8Array) {
        const decoded = decodeByteString(item);
        if (typeof decoded !== 'string') {
          (binary[group] ??= new Set()).add(decoded.toString('hex'));
          return;
        }
        item = decoded;
      }
      // Set merges signed zeros and all NaNs. Only these keys need a bit representation.
      if (floatWidth && typeof item === 'number' && (Object.is(item, -0) || Number.isNaN(item))) {
        item = floatBitsKey(item, floatWidth);
      }
      sets[group]!.add(item);
    },
    result: (group) => BigInt(sets[group]!.size + (binary[group]?.size ?? 0)),
  });
}

function argumentAccumulator(
  argument: Expression, by: Expression, context: StreamingContext, direction: 1 | -1, condition?: Evaluator,
): Accumulator | undefined {
  const argumentType = context.typeOf(argument);
  const byType = context.typeOf(by);
  const argumentInfo = aggregateArgument(argumentType);
  const byInfo = aggregateArgument(byType);
  if (argumentType === undefined || byType === undefined || argumentInfo === undefined || byInfo === undefined ||
      byInfo.kind === 'id' || byInfo.kind === 'other') return undefined;
  const readArgument = context.evaluator(argument);
  const readBy = context.evaluator(by);
  const wins = aggregateComparison(byType, byInfo.kind, direction, context);
  const nullable = argumentInfo.nullable || byInfo.nullable;
  const best: unknown[] = [null];
  const chosen: unknown[] = [null];
  best.pop();
  chosen.pop();
  const addPair = (group: number, item: unknown, value: unknown) => {
    if (item === null || value === null || (best[group] !== null && !wins(value, best[group]))) return;
    best[group] = value;
    chosen[group] = item;
  };
  return {
    start: () => {
      best.push(null);
      chosen.push(null);
    },
    addPair,
    add: (group, row, rows) => {
      const item = readArgument(row, rows);
      const value = readBy(row, rows);
      if (!condition || isTrue(condition(row, rows))) addPair(group, item, value);
    },
    result: (group) => best[group] !== null ? chosen[group] : nullable ? null : context.defaultValue(argumentType),
  };
}
