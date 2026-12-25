import { ClickHouseError } from '../error-definitions.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import {
  baseDataType, dateTime64PrecisionOf, isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';
import type { Expression, OrderItem } from './ast.js';

/** Fill columns hold numbers, or bigints if their type has 64 bits or more. */
export type FillKey = number | bigint;

export interface FillTools {
  readonly typeOf: (expression: Expression) => DataType | undefined;
  readonly isConstant: (expression: Expression) => boolean;
  /** The value of a constant expression. */
  readonly evaluate: (expression: Expression) => unknown;
  readonly intervalUnit: (expression: Expression) => string | undefined;
  readonly addInterval: (value: FillKey, unit: string, count: number, type: DataType) => unknown;
  /** Converts a constant to a Decimal column. */
  readonly toDecimal: (value: unknown, expression: Expression, type: DataType) => bigint;
  readonly key: (expression: Expression) => string;
  readonly text: (expression: Expression) => string;
}

/** Goes a number of steps on from a value. `undefined` means that no such value exists. */
type Step = (value: FillKey, count: number) => FillKey | undefined;

export interface FillColumn {
  readonly orderIndex: number;
  readonly direction: 1 | -1;
  readonly nullsFirst: boolean;
  readonly type: DataType;
  readonly from?: FillKey;
  readonly to?: FillKey;
  readonly step: Step;
  /** Where filling after a row ends, if no other row follows sooner. */
  readonly staleness?: Step;
}

interface KeyRange {
  readonly kind: 'integer' | 'float' | 'date' | 'datetime' | 'datetime64' | 'decimal';
  readonly wide: boolean;
  readonly minimum: FillKey;
  readonly maximum: FillKey;
}

const invalidFill = (message: string): ClickHouseError => new ClickHouseError('INVALID_WITH_FILL_EXPRESSION', message);
const incompatible = (type: DataType): ClickHouseError =>
  invalidFill(`Incompatible types of WITH FILL expression values with column type ${type}`);

function plainType(type: DataType): DataType {
  const element = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) as DataType : type;
  return isNullableDataType(element) ? element.slice('Nullable('.length, -1) as DataType : element;
}

function keyRange(type: DataType): KeyRange | undefined {
  const integer = /^(U?)Int(\d+)$/.exec(type);
  if (integer !== null) {
    const bits = BigInt(integer[2]!);
    const [minimum, maximum] = integer[1] === 'U' ? [0n, (1n << bits) - 1n] : [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n];
    return bits > 32n ? { kind: 'integer', wide: true, minimum, maximum }
      : { kind: 'integer', wide: false, minimum: Number(minimum), maximum: Number(maximum) };
  }
  if (/^(?:Float(?:32|64)|BFloat16)$/.test(type)) {
    return { kind: 'float', wide: false, minimum: -Number.MAX_VALUE, maximum: Number.MAX_VALUE };
  }
  switch (baseDataType(type)) {
    case 'Bool': return { kind: 'integer', wide: false, minimum: 0, maximum: 1 };
    case 'Date': return { kind: 'date', wide: false, minimum: 0, maximum: 65_535 };
    case 'Date32': return { kind: 'date', wide: false, minimum: -25_567, maximum: 120_529 };
    case 'DateTime': return { kind: 'datetime', wide: false, minimum: 0, maximum: 4_294_967_295 };
    case 'DateTime64': {
      const second = 10n ** BigInt(dateTime64PrecisionOf(type) ?? 3);
      const limit = (1n << 63n) - 1n;
      const last = 10_413_791_999n * second + second - 1n;
      return { kind: 'datetime64', wide: true, minimum: -2_208_988_800n * second, maximum: last < limit ? last : limit };
    }
    default:
  }
  const decimal = decimalTypeInfo(type);
  if (decimal === undefined) return undefined;
  const limit = 10n ** BigInt(decimal.precision);
  return { kind: 'decimal', wide: true, minimum: 1n - limit, maximum: limit - 1n };
}

const isWithin = (value: FillKey, range: KeyRange): boolean => value >= range.minimum && value <= range.maximum;

/** How many days or parts of a day one step of an interval unit has at least. */
const UNIT_SECONDS: Readonly<Record<string, number>> = {
  NANOSECOND: 1e-9, MICROSECOND: 1e-6, MILLISECOND: 1e-3, SECOND: 1, MINUTE: 60, HOUR: 3_600,
};

/** ClickHouse fills nothing when the unit of a step is finer than the column. */
function isFinerThan(unit: string, type: DataType, kind: KeyRange['kind']): boolean {
  const seconds = UNIT_SECONDS[unit];
  if (seconds === undefined) return false;
  if (kind === 'date') return true;
  return kind === 'datetime' ? seconds < 1 : seconds < 10 ** -(dateTime64PrecisionOf(type) ?? 3) * 0.999;
}

/** A step in the unit of the column, if it is always the same. Days with a time and months are not. */
function fixedStep(unit: string, amount: number, type: DataType, kind: KeyRange['kind']): FillKey | undefined {
  if (kind === 'date') return unit === 'DAY' ? amount : unit === 'WEEK' ? amount * 7 : undefined;
  const seconds = UNIT_SECONDS[unit];
  if (seconds === undefined) return undefined;
  return kind === 'datetime' ? amount * seconds : BigInt(amount) * BigInt(Math.round(seconds * 10 ** (dateTime64PrecisionOf(type) ?? 3)));
}

/** The amount of a step, or a bound, in the unit of the column. */
function constantKey(
  what: 'FROM' | 'TO' | 'STEP' | 'STALENESS', expression: Expression, column: DataType, type: DataType, range: KeyRange, tools: FillTools,
): FillKey {
  const isAmount = what === 'STEP' || what === 'STALENESS';
  const source = tools.isConstant(expression) ? tools.typeOf(expression) : undefined;
  const plain = source === undefined ? undefined : plainType(source);
  const from = plain === undefined ? undefined : keyRange(plain);
  const value = from === undefined ? undefined : tools.evaluate(expression);
  if (plain === undefined || from === undefined || value === null || value === undefined || from.kind === 'decimal' && range.kind !== 'decimal') {
    throw invalidFill(`Sort FILL ${what} expression must be constant with numeric${isAmount ? ' or interval' : ''} type. ` +
      `Actual: ${tools.text(expression)}`);
  }
  if (range.kind === 'decimal') {
    if (from.kind.startsWith('date')) throw incompatible(column);
    return tools.toDecimal(value, expression, type);
  }
  const key = typeof value === 'boolean' ? Number(value) : value as FillKey;
  if (from.kind === 'float' && !Number.isFinite(key as number)) throw invalidFill(`WITH FILL ${what} value must be finite`);
  if (!isAmount && from.kind.startsWith('date')) {
    const fits = range.kind === 'datetime64' || range.kind === from.kind && (range.kind !== 'date' || plain === type);
    if (!fits) throw incompatible(column);
  }
  if (range.kind === 'datetime64') return toTicks(key, plain, from, type);
  if (range.kind === 'float') return Number(key);
  if (from.kind === 'float' || from.kind === 'datetime64' || from.kind === 'integer' && /(?:128|256|512)$/.test(plain) &&
      !/(?:128|256|512)$/.test(type)) throw incompatible(column);
  if (!isAmount && range.minimum >= 0 && key < 0) {
    throw invalidFill(`WITH FILL bound values cannot be negative for unsigned type ${column}`);
  }
  return range.wide ? BigInt(key) : Number(key);
}

/** Plain numbers count seconds. */
function toTicks(key: FillKey, plain: DataType, from: KeyRange, type: DataType): bigint {
  const scale = dateTime64PrecisionOf(type) ?? 3;
  if (from.kind === 'datetime64') {
    const difference = scale - (dateTime64PrecisionOf(plain) ?? 3);
    return difference >= 0 ? (key as bigint) * 10n ** BigInt(difference) : (key as bigint) / 10n ** BigInt(-difference);
  }
  if (from.kind === 'float') return BigInt(Math.trunc(Number((Number(key) * 10 ** scale).toPrecision(15))));
  return BigInt(key) * (from.kind === 'date' ? 86_400n : 1n) * 10n ** BigInt(scale);
}

function readStep(
  what: 'STEP' | 'STALENESS', expression: Expression | undefined, direction: 1 | -1,
  column: DataType, type: DataType, range: KeyRange, tools: FillTools,
): Step {
  const unit = expression === undefined ? undefined : tools.intervalUnit(expression);
  let amount: FillKey;
  if (expression === undefined) {
    const one = range.kind === 'datetime64' ? 10n ** BigInt(dateTime64PrecisionOf(type) ?? 3)
      : range.kind === 'decimal' ? 10n ** BigInt(decimalTypeInfo(type)!.scale) : 1n;
    amount = range.wide ? one * BigInt(direction) : direction;
  } else if (unit !== undefined) {
    if (!range.kind.startsWith('date')) {
      throw invalidFill(`${what} of Interval type can be used only with Date/DateTime types, but got ${column}`);
    }
    const value = tools.isConstant(expression) ? tools.evaluate(expression) : undefined;
    if (value === null || value === undefined) {
      throw invalidFill(`Sort FILL ${what} expression must be constant with numeric or interval type. Actual: ${tools.text(expression)}`);
    }
    amount = Number(value);
    const seconds = Math.abs(amount) * (UNIT_SECONDS[unit] ?? 86_400);
    if (range.kind === 'date' && amount !== 0 && seconds < 86_400) {
      throw invalidFill(`Value of step is too low (${Math.trunc(seconds)} seconds). Must be >= 1 day`);
    }
  } else amount = constantKey(what, expression, column, type, range, tools);
  if (what === 'STEP' && Number(amount) === 0) {
    // A step can also be too small for the column.
    if (Number(tools.evaluate(expression!)) !== 0) return () => undefined;
    throw invalidFill('WITH FILL STEP value cannot be zero');
  }
  if (Number(amount) * direction < 0) {
    throw invalidFill(`WITH FILL ${what} value cannot be ${direction > 0 ? 'negative' : 'positive'} for sorting in ` +
      `${direction > 0 ? 'ascending' : 'descending'} direction`);
  }
  const inRange = (value: unknown): FillKey | undefined => isWithin(value as FillKey, range) ? value as FillKey : undefined;
  if (unit !== undefined) {
    if (isFinerThan(unit, type, range.kind)) return () => undefined;
    const fixed = fixedStep(unit, amount as number, type, range.kind);
    if (typeof fixed === 'bigint') return (value, count) => inRange((value as bigint) + fixed * BigInt(count));
    if (fixed !== undefined) return (value, count) => inRange(value as number + fixed * count);
    return (value, count) => inRange(tools.addInterval(value, unit, amount as number * count, type));
  }
  if (typeof amount === 'bigint') return (value, count) => inRange((value as bigint) + (amount as bigint) * BigInt(count));
  if (type === 'Float32') return (value, count) => inRange(Math.fround(value as number + (amount as number) * count));
  return (value, count) => inRange(value as number + (amount as number) * count);
}

/** Reads the WITH FILL parts of an ORDER BY clause and reports what is wrong with them before any row is read. */
export function readFillColumns(orderBy: readonly OrderItem[], tools: FillTools): readonly FillColumn[] {
  const seen = new Set<string>();
  return orderBy.flatMap(({ expression, direction: order, nulls, fill }, orderIndex): FillColumn[] => {
    if (fill === undefined) return [];
    const key = tools.key(expression);
    if (seen.has(key)) throw invalidFill('Multiple WITH FILL for identical expressions is not supported in ORDER BY');
    seen.add(key);
    const column = tools.typeOf(expression);
    const type = column === undefined ? undefined : plainType(column);
    const range = type === undefined ? undefined : keyRange(type);
    if (fill.from !== undefined && fill.staleness !== undefined) {
      throw invalidFill('WITH FILL STALENESS cannot be used together with WITH FILL FROM');
    }
    if (column === undefined || type === undefined || range === undefined) throw incompatible(column ?? 'Nothing');
    const direction = order === 'ASC' ? 1 : -1;
    const from = fill.from === undefined ? undefined : constantKey('FROM', fill.from, column, type, range, tools);
    const to = fill.to === undefined ? undefined : constantKey('TO', fill.to, column, type, range, tools);
    const step = readStep('STEP', fill.step, direction, column, type, range, tools);
    if (from !== undefined && to !== undefined && compareKeys(from, to) * direction > 0) {
      throw invalidFill(direction > 0 ? 'WITH FILL TO value cannot be less than FROM value for sorting in ascending direction'
        : 'WITH FILL FROM value cannot be less than TO value for sorting in descending direction');
    }
    const isStartable = from === undefined || isWithin(from, range);
    if (!isStartable && compareKeys(from, direction > 0 ? range.minimum : range.maximum) * direction < 0) {
      throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Cannot convert value '${from}': it cannot be represented as ${type}`);
    }
    return [{
      orderIndex, direction, type, nullsFirst: nulls === 'FIRST',
      // Behind the last value of the type there is nothing to fill in.
      step: isStartable ? step : () => undefined,
      ...(from === undefined || !isStartable ? {} : { from }), ...(to === undefined ? {} : { to }),
      ...(fill.staleness === undefined ? {} : { staleness: readStep('STALENESS', fill.staleness, direction, column, type, range, tools) }),
    }];
  });
}

const compareKeys = (left: FillKey, right: FillKey): number => left < right ? -1 : left > right ? 1 : 0;

type Position = (FillKey | undefined)[];

/**
 * Walks through the values of the fill columns like an odometer: the last column moves fastest, up to its TO value,
 * and starts again when a column before it moves on.
 */
class FillCursor {
  readonly current: Position;
  /** The end of each column: its TO value, or where the last row becomes stale. */
  private readonly limits: Position;
  /** The last row that the values moved to. */
  private target: Position | undefined;
  /** Whether the result has the current values, from an original or a filled row. */
  private isFilled = false;

  constructor(private readonly columns: readonly FillColumn[]) {
    this.current = columns.map((column) => column.from);
    this.limits = columns.map((column) => column.to);
  }

  /** Starts before the first row of a group. Returns whether the start itself is a value to fill in. */
  start(row: Position): boolean {
    this.columns.forEach((column, index) => { this.limits[index] = column.to; });
    this.target = undefined;
    this.isFilled = true;
    for (let index = 0; index < this.columns.length; index += 1) {
      const { from } = this.columns[index]!;
      if (from !== undefined && row[index] !== undefined && compareKeys(from, row[index]!) !== 0) {
        this.reset(index);
        this.isFilled = this.precedes(from, row[index]!, index);
        return this.isFilled;
      }
      this.current[index] = row[index] ?? from;
    }
    return false;
  }

  /** Whether the current values are between the row before and this one and still have to be filled in. */
  takePending(row: Position): boolean {
    if (!this.isPending() || this.compare(this.current, row) >= 0 || !this.isOpen(true)) return false;
    this.isFilled = true;
    return true;
  }

  /** After the last row: whether there is anything to fill in up to the limits, and whether the current values are the first of it. */
  finish(): { readonly isOpen: boolean; readonly takesCurrent: boolean } {
    const isOpen = this.isOpen(false);
    return { isOpen, takesCurrent: isOpen && this.isPending() };
  }

  /** Whether the values are before the limits, which the first column that has both a value and a limit decides. */
  private isOpen(withoutLimits: boolean): boolean {
    const { current, limits } = this;
    const decisive = current.findIndex((value, index) => value !== undefined && limits[index] !== undefined);
    if (decisive >= 0) return this.precedes(current[decisive]!, limits[decisive]!, decisive);
    return withoutLimits || limits.some((limit) => limit !== undefined) && current.some((value) => value !== undefined);
  }

  startWithoutRows(): boolean {
    this.reset(0);
    return this.finish().isOpen;
  }

  /** Moves to the next value before a row, or before the limits if there is no row. `clipped` is the row without values after TO. */
  next(clipped: Position = this.limits, row: Position = clipped): boolean {
    this.target = clipped;
    const isFilled = this.move(clipped, row);
    if (isFilled) this.isFilled = true;
    return isFilled;
  }

  private move(row: Position, original: Position): boolean {
    const { current, columns, limits } = this;
    const position = current.findIndex((value, index) => value !== undefined && row[index] !== undefined && compareKeys(value, row[index]!) !== 0);
    if (position < 0) return false;
    const { to } = columns[position]!;
    if (!this.precedes(current[position]!, row[position]!, position)) return false;
    for (let index = columns.length - 1; index > position; index -= 1) {
      if (limits[index] === undefined || current[index] === undefined) continue;
      const value = columns[index]!.step(current[index]!, 1);
      if (value === undefined || !this.precedes(value, limits[index]!, index)) continue;
      current[index] = value;
      this.reset(index + 1);
      return true;
    }
    const column = columns[position]!;
    const target = row[position]!;
    let value = column.step(current[position]!, 1);
    if (value === undefined || value === current[position] || this.precedes(target, value, position)) return false;
    const limit = limits[position];
    if (limit !== undefined && !this.precedes(value, limit, position)) {
      if (row === limits || to !== undefined && !this.precedes(value, to, position)) return false;
      value = this.jump(value, target, position);
      if (compareKeys(value, target) !== 0) {
        current[position] = value;
        this.isFilled = false;
        return false;
      }
    }
    current[position] = value;
    if (compareKeys(value, target) !== 0) {
      this.reset(position + 1);
      return true;
    }
    let isBefore = false;
    for (let index = position + 1; index < columns.length; index += 1) {
      current[index] = columns[index]!.from ?? original[index];
      isBefore ||= current[index] !== undefined && row[index] !== undefined && this.precedes(current[index]!, row[index]!, index);
    }
    this.isFilled = this.compare(current, original) === 0;
    return isBefore;
  }

  private isPending(): boolean {
    return !this.isFilled && this.target !== undefined && this.compare(this.current, this.target) > 0;
  }

  /** A row with the TO value of a column in place of any value that is not before it. */
  clip(row: Position): Position {
    return row.map((value, index) => {
      const { to } = this.columns[index]!;
      return to === undefined || value !== undefined && this.precedes(value, to, index) ? value : to;
    });
  }

  /** Sets where the values after a row end. */
  refresh(row: Position): void {
    this.columns.forEach(({ staleness, to }, index) => {
      if (staleness === undefined || row[index] === undefined) return;
      const end = staleness(row[index]!, 1);
      this.limits[index] = end === undefined || to !== undefined && this.precedes(to, end, index) ? to : end;
    });
  }

  /** The last step at or before a target. Stale values can span many steps, so the jumps grow. */
  private jump(value: FillKey, target: FillKey, index: number): FillKey {
    const { step } = this.columns[index]!;
    let reached = value;
    for (let count = 1; count >= 1;) {
      const next = step(reached, count);
      if (next === undefined || next === reached || this.precedes(target, next, index)) count = Math.floor(count / 2);
      else {
        reached = next;
        count *= 2;
      }
    }
    return reached;
  }

  private reset(from: number): void {
    for (let index = from; index < this.columns.length; index += 1) this.current[index] = this.columns[index]!.from;
  }

  private precedes(left: FillKey, right: FillKey, index: number): boolean {
    return compareKeys(left, right) * this.columns[index]!.direction < 0;
  }

  private compare(left: Position, right: Position): number {
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] === undefined || right[index] === undefined) continue;
      const order = compareKeys(left[index]!, right[index]!) * this.columns[index]!.direction;
      if (order !== 0) return order;
    }
    return 0;
  }
}

export interface FillSource<Row> {
  /** Sorted rows. */
  readonly rows: readonly Row[];
  /** The value of one of the fill columns. */
  readonly keyOf: (row: Row, column: FillColumn) => unknown;
  /** Whether two rows agree on the keys before the first fill column. Each such group is filled on its own. */
  readonly sameGroup: (left: Row, right: Row) => boolean;
  /** Creates a row from the values of the fill columns. Columns without a value get the default of their type. */
  readonly create: (keys: readonly (FillKey | undefined)[], group: Row | undefined, previous: Row | undefined) => Row;
}

function toKey(value: unknown): FillKey | undefined {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'boolean') return Number(value);
  return typeof value === 'number' && !Number.isNaN(value) ? value : undefined;
}

/** Yields sorted rows together with the ones that WITH FILL adds. */
export function* fillRows<Row>(columns: readonly FillColumn[], source: FillSource<Row>): Generator<Row, void, undefined> {
  const { rows } = source;
  const cursor = new FillCursor(columns);
  let previous: Row | undefined;
  const create = (group: Row | undefined): Row => previous = source.create(cursor.current, group, previous);
  if (rows.length === 0) {
    if (!cursor.startWithoutRows()) return;
    do yield create(undefined); while (cursor.next());
    return;
  }
  for (let index = 0; index < rows.length;) {
    const group = rows[index]!;
    let isStarted = false;
    for (; index < rows.length && (rows[index] === group || source.sameGroup(group, rows[index]!)); index += 1) {
      const row = rows[index]!;
      const keys = columns.map((column) => toKey(source.keyOf(row, column)));
      const isLeadingNull = keys.some((key, position) => key === undefined && columns[position]!.nullsFirst);
      if (!isLeadingNull) {
        if (!isStarted && cursor.start(keys)) yield create(group);
        const clipped = cursor.clip(keys);
        if (isStarted && cursor.takePending(clipped)) yield create(group);
        isStarted = true;
        while (cursor.next(clipped, keys)) yield create(group);
      }
      previous = row;
      yield row;
      if (!isLeadingNull) cursor.refresh(keys);
    }
    const { isOpen, takesCurrent } = isStarted ? cursor.finish() : { isOpen: false, takesCurrent: false };
    if (!isOpen) continue;
    if (takesCurrent) yield create(group);
    while (cursor.next()) yield create(group);
  }
}
