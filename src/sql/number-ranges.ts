import type { Expression, NumbersTableFunction } from './ast.js';

const UINT64_SIZE = 1n << 64n;

export interface NumberRange {
  readonly start: bigint;
  readonly end: bigint;
}

export interface NumberRanges {
  readonly ranges: readonly NumberRange[];
  readonly exact: boolean;
  readonly bounded: boolean;
}

const universe: readonly NumberRange[] = [{ start: 0n, end: UINT64_SIZE }];
const unknown: NumberRanges = { ranges: universe, exact: false, bounded: false };

function integerLiteral(expression: Expression): bigint | undefined {
  if (expression.kind === 'literal' && expression.numericText === undefined) {
    if (expression.dataType !== undefined && !/^(?:U?Int(?:8|16|32|64|128|256|512))$/.test(expression.dataType)) {
      return undefined;
    }
    if (typeof expression.value === 'bigint') return expression.value;
    if (typeof expression.value === 'number' && Number.isSafeInteger(expression.value)) return BigInt(expression.value);
  }
  if (expression.kind === 'unary' && (expression.operator === '-' || expression.operator === '+')) {
    const value = integerLiteral(expression.operand);
    return value === undefined ? undefined : expression.operator === '-' ? -value : value;
  }
  return undefined;
}

function clippedRange(start: bigint, end: bigint): readonly NumberRange[] {
  start = start < 0n ? 0n : start;
  end = end > UINT64_SIZE ? UINT64_SIZE : end;
  return start < end ? [{ start, end }] : [];
}

function mergeRanges(ranges: readonly NumberRange[]): readonly NumberRange[] {
  const sorted = [...ranges].sort((left, right) => left.start < right.start ? -1 : left.start > right.start ? 1 : 0);
  const merged: NumberRange[] = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (previous !== undefined && range.start <= previous.end) {
      if (range.end > previous.end) merged[merged.length - 1] = { start: previous.start, end: range.end };
    } else merged.push(range);
  }
  return merged;
}

function intersectRanges(left: readonly NumberRange[], right: readonly NumberRange[]): readonly NumberRange[] {
  const result: NumberRange[] = [];
  let first = 0;
  let second = 0;
  while (first < left.length && second < right.length) {
    const a = left[first]!;
    const b = right[second]!;
    const start = a.start > b.start ? a.start : b.start;
    const end = a.end < b.end ? a.end : b.end;
    if (start < end) result.push({ start, end });
    if (a.end <= b.end) first += 1;
    if (b.end <= a.end) second += 1;
  }
  return result;
}

function complementRanges(ranges: readonly NumberRange[]): readonly NumberRange[] {
  const result: NumberRange[] = [];
  let start = 0n;
  for (const range of ranges) {
    if (start < range.start) result.push({ start, end: range.start });
    start = range.end;
  }
  if (start < UINT64_SIZE) result.push({ start, end: UINT64_SIZE });
  return result;
}

function isBounded(ranges: readonly NumberRange[]): boolean {
  const last = ranges.at(-1);
  return last === undefined || last.end < UINT64_SIZE || ranges.every((range) => range.end - range.start === 1n);
}

function comparisonRanges(operator: string, value: bigint): NumberRanges {
  let ranges: readonly NumberRange[];
  switch (operator) {
    case '=':
    case '==': ranges = clippedRange(value, value + 1n); break;
    case '!=':
    case '<>': ranges = complementRanges(clippedRange(value, value + 1n)); break;
    case '<': ranges = clippedRange(0n, value); break;
    case '<=': ranges = clippedRange(0n, value + 1n); break;
    case '>': ranges = clippedRange(value + 1n, UINT64_SIZE); break;
    case '>=': ranges = clippedRange(value, UINT64_SIZE); break;
    default: return unknown;
  }
  return { ranges, exact: true, bounded: isBounded(ranges) };
}

export function extractNumberRanges(expression: Expression, isColumn: (name: string) => boolean): NumberRanges {
  if (expression.kind === 'literal' && (typeof expression.value === 'boolean' ||
      typeof expression.value === 'number' && Number.isFinite(expression.value) || typeof expression.value === 'bigint')) {
    const truth = expression.value !== false && expression.value !== 0 && expression.value !== 0n;
    return { ranges: truth ? universe : [], exact: true, bounded: !truth };
  }
  if (expression.kind === 'unary' && expression.operator === 'NOT') {
    const operand = extractNumberRanges(expression.operand, isColumn);
    if (!operand.exact) return unknown;
    const ranges = complementRanges(operand.ranges);
    return { ranges, exact: true, bounded: isBounded(ranges) };
  }
  if (expression.kind === 'membership' && expression.operand.kind === 'identifier' &&
      isColumn(expression.operand.name) && expression.shardValues === undefined && expression.preparedSet === undefined) {
    const values = expression.values.map(integerLiteral);
    if (values.some((value) => value === undefined || value < 0n || value >= UINT64_SIZE)) return unknown;
    const points = mergeRanges(values.map((value) => ({ start: value!, end: value! + 1n })));
    const ranges = expression.negated ? complementRanges(points) : points;
    return { ranges, exact: true, bounded: isBounded(ranges) };
  }
  if (expression.kind !== 'binary') return unknown;
  if (expression.operator === 'AND' || expression.operator === 'OR') {
    const left = extractNumberRanges(expression.left, isColumn);
    const right = extractNumberRanges(expression.right, isColumn);
    const and = expression.operator === 'AND';
    const ranges = and ? intersectRanges(left.ranges, right.ranges) : mergeRanges([...left.ranges, ...right.ranges]);
    return {
      ranges,
      exact: left.exact && right.exact,
      bounded: isBounded(ranges),
    };
  }
  if ((expression.operator === 'BETWEEN' || expression.operator === 'NOT BETWEEN') &&
      expression.left.kind === 'identifier' && isColumn(expression.left.name) && expression.right.kind === 'tuple') {
    const lower = expression.right.elements[0] === undefined ? undefined : integerLiteral(expression.right.elements[0]);
    const upper = expression.right.elements[1] === undefined ? undefined : integerLiteral(expression.right.elements[1]);
    if (lower === undefined || upper === undefined) return unknown;
    const inside = clippedRange(lower, upper + 1n);
    const ranges = expression.operator === 'BETWEEN' ? inside : complementRanges(inside);
    return { ranges, exact: true, bounded: isBounded(ranges) };
  }
  const leftColumn = expression.left.kind === 'identifier' && isColumn(expression.left.name);
  const rightColumn = expression.right.kind === 'identifier' && isColumn(expression.right.name);
  if (leftColumn === rightColumn) return unknown;
  const value = integerLiteral(leftColumn ? expression.right : expression.left);
  if (value === undefined) return unknown;
  const inverted: Readonly<Record<string, string>> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
  return comparisonRanges(leftColumn ? expression.operator : inverted[expression.operator] ?? expression.operator, value);
}

export function numberTableContainsZero(ranges: readonly NumberRange[]): boolean {
  return ranges.some((range) => range.start === 0n);
}

export function* numberTableSlices(
  table: NumbersTableFunction,
  ranges: readonly NumberRange[],
): Generator<NumbersTableFunction> {
  if (table.sourceName === 'zeros' || table.sourceName === 'zeros_mt') {
    if (numberTableContainsZero(ranges)) yield table;
    return;
  }
  if (table.step < 0n) {
    const step = -table.step;
    const minimum = (table.endExclusive ?? -1n) + 1n;
    for (const range of [...ranges].reverse()) {
      const low = range.start > minimum ? range.start : minimum;
      const high = range.end < table.start + 1n ? range.end : table.start + 1n;
      if (low >= high) continue;
      const first = table.start - (table.start - high + 1n + step - 1n) / step * step;
      if (first >= low) yield { ...table, start: first, endExclusive: low - 1n };
    }
    return;
  }
  const end = table.endExclusive ?? UINT64_SIZE;
  for (let offset = 0n; offset < end; offset += UINT64_SIZE) {
    const domainStart = table.start > offset ? table.start : offset;
    const domainEnd = end < offset + UINT64_SIZE ? end : offset + UINT64_SIZE;
    if (domainStart >= domainEnd) continue;
    for (const range of ranges) {
      const low = range.start + offset > domainStart ? range.start + offset : domainStart;
      const high = range.end + offset < domainEnd ? range.end + offset : domainEnd;
      if (low >= high) continue;
      const first = table.start + (low - table.start + table.step - 1n) / table.step * table.step;
      if (first < high) yield { ...table, start: first, endExclusive: high };
    }
  }
}

export interface NumberTableStatistics {
  readonly count: bigint;
  readonly sum: bigint;
  readonly min: bigint | undefined;
  readonly max: bigint | undefined;
}

export function numberTableStatistics(
  table: NumbersTableFunction,
  filter?: NumberRanges,
): NumberTableStatistics | undefined {
  if (filter !== undefined && !filter.exact) return undefined;
  const zeros = table.sourceName === 'zeros' || table.sourceName === 'zeros_mt';
  const empty: NumberTableStatistics = { count: 0n, sum: 0n, min: undefined, max: undefined };
  if (zeros && filter !== undefined && !numberTableContainsZero(filter.ranges)) return empty;
  if (table.endExclusive === undefined && (zeros || filter?.bounded !== true)) return undefined;

  const countSlice = (slice: NumbersTableFunction): bigint => {
    const end = slice.endExclusive!;
    const step = slice.step < 0n ? -slice.step : slice.step;
    const distance = slice.step < 0n ? slice.start - end : end - slice.start;
    return distance <= 0n ? 0n : (distance + step - 1n) / step;
  };
  let count = 0n;
  let sum = 0n;
  let min: bigint | undefined;
  let max: bigint | undefined;
  for (const slice of numberTableSlices(table, filter?.ranges ?? universe)) {
    const size = countSlice(slice);
    if (size === 0n) continue;
    count += size;
    if (zeros) {
      min = max = 0n;
      continue;
    }
    const first = BigInt.asUintN(64, slice.start);
    const last = BigInt.asUintN(64, slice.start + (size - 1n) * slice.step);
    sum += (first + last) * size / 2n;
    const lower = first < last ? first : last;
    const upper = first > last ? first : last;
    if (min === undefined || lower < min) min = lower;
    if (max === undefined || upper > max) max = upper;
  }
  return { count, sum: BigInt.asUintN(64, sum), min, max };
}
