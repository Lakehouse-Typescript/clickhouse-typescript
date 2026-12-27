import { isDynamicValue, type ColumnValue, type DataType } from '../storage/types.js';
import type { Expression } from './ast.js';

export type ExpressionRow = Readonly<Record<string, unknown>>;
export type Evaluator = (row: ExpressionRow, groupRows: readonly ExpressionRow[]) => unknown;
type BinaryExpression = Extract<Expression, { kind: 'binary' }>;
type FunctionExpression = Extract<Expression, { kind: 'function' }>;
type CaseExpression = Extract<Expression, { kind: 'case' }>;
type MembershipExpression = Extract<Expression, { kind: 'membership' }>;

/** What the compiler needs from the interpreter, which stays the reference for every rule that is not handled here. */
export interface CompileContext {
  typeOf(expression: Expression): DataType | undefined;
  interpret(expression: Expression, row: ExpressionRow, groupRows: readonly ExpressionRow[]): unknown;
  /** Evaluates an expression whose only varying input is a value that is already known. */
  interpretWith(expression: Expression, name: string, type: DataType, value: unknown): unknown;
  /** The result of a comparison or of + - * / for two operands that are already evaluated. */
  applyBinary(expression: BinaryExpression, left: unknown, right: unknown,
    row: ExpressionRow, groupRows: readonly ExpressionRow[]): unknown;
  /** Throws when AND, OR or NOT does not accept the types of its arguments. */
  checkLogical(name: string, args: readonly Expression[]): void;
  /** Looks a value up in a constant IN list. Undefined when the list needs the general comparison. */
  constantMembership(expression: MembershipExpression): ((value: unknown) => boolean | null) | undefined;
  convertBranch(value: unknown, type: DataType | undefined, source: Expression): unknown;
  /** Reads text as a value of a date type, as a comparison with a string literal does. */
  readDate(type: DataType, text: string): ColumnValue;
  prepareLike(pattern: string, caseInsensitive: boolean): (value: string) => boolean;
  /** Whether equal arguments always give equal results within a query. */
  isPure(expression: FunctionExpression): boolean;
  /** What calculates a call from the values of its arguments. It throws when the call is wrong. */
  directCall(expression: FunctionExpression): ((values: readonly unknown[], row: ExpressionRow) => unknown) | undefined;
  /** Evaluates a call without the checks that decide how the interpreter handles a function. */
  commonCall(expression: FunctionExpression): Evaluator | undefined;
}

type Scalar = 'small' | 'big' | 'float' | 'bool' | 'string' | 'date' | 'datetime' | 'datetime64';

const ARGUMENT = '__compiled_argument';
export const MAX_LIKE_PATTERN_LENGTH = 65_536;
const MAX_REMEMBERED = 20_000;
/** After this many lookups the results are dropped again if they were rarely useful. */
const TRIAL_LOOKUPS = 2_000;
const SURROGATE_OR_ABOVE = /[\ud800-\uffff]/;
// eslint-disable-next-line no-control-regex
const ASCII = /^[\x00-\x7f]*$/;

/**
 * Turns an expression into a function of the row, so that types and names are looked at once instead of for every row.
 * Returns undefined for an expression that only the interpreter handles.
 */
export function compileExpression(expression: Expression, context: CompileContext): Evaluator | undefined {
  switch (expression.kind) {
    case 'literal': {
      const { value } = expression;
      return () => value;
    }
    case 'identifier': {
      const { name } = expression;
      return (row, groupRows) => {
        const value = row[name];
        return value !== undefined ? value : context.interpret(expression, row, groupRows);
      };
    }
    case 'unary': return compileUnary(expression, context);
    case 'binary': return compileBinary(expression, context);
    case 'case': return compileCase(expression, context);
    case 'membership': return compileMembership(expression, context);
    case 'function': return compileFunction(expression, context);
    default: return undefined;
  }
}

function evaluatorOf(expression: Expression, context: CompileContext): Evaluator {
  return compileExpression(expression, context) ??
    ((row, groupRows) => context.interpret(expression, row, groupRows));
}

/** An operand of arithmetic or a comparison. Integer literals are stored as bigint, but small types are numbers in rows. */
function numericLiteral(value: unknown, kind: Scalar): unknown {
  return kind === 'small' && typeof value === 'bigint' ? Number(value) :
    kind === 'big' && typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value;
}

function operandOf(expression: Expression, kind: Scalar, context: CompileContext): Evaluator {
  if (expression.kind !== 'literal') return evaluatorOf(expression, context);
  const value = numericLiteral(expression.value, kind);
  return () => value;
}

function plainType(type: DataType | undefined): string | undefined {
  if (type === undefined) return undefined;
  let plain: string = type;
  if (plain.startsWith('LowCardinality(')) plain = plain.slice(15, -1);
  if (plain.startsWith('Nullable(')) plain = plain.slice(9, -1);
  return plain;
}

function scalarOf(type: DataType | undefined): Scalar | undefined {
  const plain = plainType(type);
  switch (plain) {
    case undefined: return undefined;
    case 'UInt8': case 'UInt16': case 'UInt32': case 'Int8': case 'Int16': case 'Int32': return 'small';
    case 'UInt64': case 'Int64': return 'big';
    case 'Float32': case 'Float64': return 'float';
    case 'Bool': return 'bool';
    case 'String': return 'string';
    case 'Date': case 'Date32': return 'date';
    case 'DateTime': return 'datetime';
    default:
      return plain.startsWith('DateTime(') ? 'datetime' : plain.startsWith('DateTime64(') ? 'datetime64' : undefined;
  }
}

function isTrue(value: unknown): boolean {
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value !== 0n;
  return value !== null && value !== undefined && value !== '';
}

function isNull(value: unknown): boolean {
  return value === null || isDynamicValue(value) && value.value === null;
}

function compileUnary(expression: Extract<Expression, { kind: 'unary' }>, context: CompileContext): Evaluator | undefined {
  const { operator, operand } = expression;
  if (operator === 'IS NULL' || operator === 'IS NOT NULL') {
    const evaluate = evaluatorOf(operand, context);
    const expected = operator === 'IS NULL';
    return (row, groupRows) => isNull(evaluate(row, groupRows)) === expected ? 1 : 0;
  }
  if (operator === 'NOT') {
    context.checkLogical('not', [operand]);
    const evaluate = evaluatorOf(operand, context);
    return (row, groupRows) => {
      const value = evaluate(row, groupRows);
      return value === null ? null : isTrue(value) ? 0 : 1;
    };
  }
  return undefined;
}

function hasConstantList(expression: MembershipExpression): expression is MembershipExpression & { constants: readonly Expression[] } {
  return expression.constants !== undefined && expression.preparedSet === undefined && expression.shardValues === undefined &&
    expression.subquery === undefined;
}

function compileMembership(expression: MembershipExpression, context: CompileContext): Evaluator | undefined {
  if (!hasConstantList(expression)) return undefined;
  const operand = evaluatorOf(expression.operand, context);
  const { negated } = expression;
  // The list is only read when there is a row, because a query without rows does not report a wrong constant.
  let contains: ((value: unknown) => boolean | null) | undefined;
  let prepared = false;
  return (row, groupRows) => {
    if (!prepared) {
      contains = context.constantMembership(expression);
      prepared = true;
    }
    if (contains === undefined) return context.interpret(expression, row, groupRows);
    const match = contains(operand(row, groupRows));
    return match === null ? null : match === negated ? 0 : 1;
  };
}

function compileBinary(expression: BinaryExpression, context: CompileContext): Evaluator | undefined {
  const { operator, left, right } = expression;
  switch (operator) {
    case 'AND': case 'OR': {
      context.checkLogical(operator.toLowerCase(), [left, right]);
      const first = evaluatorOf(left, context);
      const second = evaluatorOf(right, context);
      const decisive = operator === 'OR';
      return (row, groupRows) => {
        const a = first(row, groupRows);
        if (a !== null && isTrue(a) === decisive) return decisive ? 1 : 0;
        const b = second(row, groupRows);
        if (b !== null && isTrue(b) === decisive) return decisive ? 1 : 0;
        return a === null || b === null ? null : decisive ? 0 : 1;
      };
    }
    case 'BETWEEN': case 'NOT BETWEEN': {
      if (right.kind !== 'tuple' || right.elements.length !== 2) return undefined;
      const lower = evaluatorOf({ kind: 'binary', operator: '>=', left, right: right.elements[0]! }, context);
      const upper = evaluatorOf({ kind: 'binary', operator: '<=', left, right: right.elements[1]! }, context);
      const negated = operator === 'NOT BETWEEN';
      return (row, groupRows) => {
        const a = lower(row, groupRows);
        const b = upper(row, groupRows);
        if (a !== null && !isTrue(a) || b !== null && !isTrue(b)) return negated ? 1 : 0;
        return a === null || b === null ? null : negated ? 0 : 1;
      };
    }
    case 'LIKE': case 'ILIKE': case 'NOT LIKE': case 'NOT ILIKE': return compileLike(expression, context);
    case '=': case '==': case '!=': case '<>': case '<': case '<=': case '>': case '>=':
      return compileComparison(expression, context);
    case '+': case '-': case '*': case '/': case '%': return compileArithmetic(expression, context);
    default: return undefined;
  }
}

function likeTest(expression: BinaryExpression, context: CompileContext): ((value: unknown) => 0 | 1 | null | undefined) | undefined {
  const { operator, left, right } = expression;
  if (scalarOf(context.typeOf(left)) !== 'string') return undefined;
  if (right.kind !== 'literal' || typeof right.value !== 'string' || right.value.length > MAX_LIKE_PATTERN_LENGTH) return undefined;
  const pattern = right.value;
  const caseInsensitive = operator.endsWith('ILIKE');
  const negated = operator.startsWith('NOT ');
  const matches = likeMatcher(pattern, caseInsensitive, context);
  return (value) => {
    if (value === null) return null;
    const text = typeof value === 'string' ? value : value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : undefined;
    if (text === undefined) return undefined;
    return matches(text) === negated ? 0 : 1;
  };
}

function compileLike(expression: BinaryExpression, context: CompileContext): Evaluator | undefined {
  const test = likeTest(expression, context);
  if (!test) return undefined;
  const evaluate = evaluatorOf(expression.left, context);
  return (row, groupRows) => {
    const result = test(evaluate(row, groupRows));
    return result === undefined ? context.interpret(expression, row, groupRows) : result;
  };
}

/** Patterns that only use % are answered by searching for the text between the wildcards. */
function likeMatcher(pattern: string, caseInsensitive: boolean, context: CompileContext): (value: string) => boolean {
  let prepared: ((value: string) => boolean) | undefined;
  const general = (value: string) => (prepared ??= context.prepareLike(pattern, caseInsensitive))(value);
  if (/[_\\]/.test(pattern) || caseInsensitive && !ASCII.test(pattern)) return general;
  const parts = (caseInsensitive ? pattern.toLowerCase() : pattern).split('%');
  const search = (value: string): boolean => {
    const first = parts[0]!;
    if (parts.length === 1) return value === first;
    const last = parts.at(-1)!;
    if (value.length < first.length + last.length || !value.startsWith(first) || !value.endsWith(last)) return false;
    let position = first.length;
    const end = value.length - last.length;
    for (let index = 1; index < parts.length - 1; index += 1) {
      const part = parts[index]!;
      const found = value.indexOf(part, position);
      if (found < 0 || found + part.length > end) return false;
      position = found + part.length;
    }
    return true;
  };
  if (!caseInsensitive) return search;
  return (value) => ASCII.test(value) ? search(value.toLowerCase()) : general(value);
}

function compare(operator: string): (left: number | bigint, right: number | bigint) => 0 | 1 {
  switch (operator) {
    // The two sides can be a number and a bigint, which === never treats as equal.
    // eslint-disable-next-line eqeqeq
    case '=': case '==': return (left, right) => left == right ? 1 : 0;
    // eslint-disable-next-line eqeqeq
    case '!=': case '<>': return (left, right) => left != right ? 1 : 0;
    case '<': return (left, right) => left < right ? 1 : 0;
    case '<=': return (left, right) => left <= right ? 1 : 0;
    case '>': return (left, right) => left > right ? 1 : 0;
    default: return (left, right) => left >= right ? 1 : 0;
  }
}

/** UTF-16 order can differ from byte order. Leave those comparisons to the byte comparator. */
function compareText(operator: string): (a: string, b: string) => 0 | 1 | undefined {
  if (operator === '=' || operator === '==') return (a, b) => a === b ? 1 : 0;
  if (operator === '!=' || operator === '<>') return (a, b) => a === b ? 0 : 1;
  const test = compare(operator);
  return (a, b) => SURROGATE_OR_ABOVE.test(a) || SURROGATE_OR_ABOVE.test(b)
    ? undefined : test(a < b ? -1 : a === b ? 0 : 1, 0);
}

/** Only compare stored date and time values directly when they use the same units. */
function comparableAsNumbers(
  left: Scalar, right: Scalar, leftType: DataType | undefined, rightType: DataType | undefined,
): boolean {
  const numeric = (kind: Scalar) => isInteger(kind) || kind === 'float' || kind === 'bool';
  return numeric(left) && numeric(right) ||
    left === 'datetime' && right === 'datetime' ||
    left === 'date' && plainType(leftType) === plainType(rightType) ||
    left === 'datetime64' && leftType === rightType;
}

function bindStringComparison(
  operator: string, values: readonly unknown[], other: readonly unknown[] | string | Uint8Array,
): (index: number) => boolean {
  const text = compareText(operator);
  const test = compare(operator);
  const literal = typeof other === 'string' || other instanceof Uint8Array ? other : undefined;
  const bytes = typeof literal === 'string' ? Buffer.from(literal) : literal;
  return (i) => {
    const a = values[i] as string | Uint8Array | null;
    const b = (literal ?? other[i]) as string | Uint8Array | null;
    if (a === null || b === null) return false;
    if (typeof a === 'string' && typeof b === 'string') {
      const match = text(a, b);
      if (match !== undefined) return match === 1;
    }
    const left = typeof a === 'string' ? Buffer.from(a) : a;
    const right = bytes ?? (typeof b === 'string' ? Buffer.from(b) : b);
    return test(Buffer.compare(left, right), 0) === 1;
  };
}

type ColumnTest = (value: unknown) => boolean;
export type ColumnTestLookup = (expression: MembershipExpression | BinaryExpression) => ColumnTest | undefined;

/** Reuse the set or pattern across granules, without keeping any decoded columns alive. */
export function createColumnTestLookup(context: CompileContext): ColumnTestLookup {
  const tests = new WeakMap<Expression, ColumnTest | undefined>();
  const prepare: ColumnTestLookup = (expression) => {
    if (expression.kind === 'membership') {
      // Only prepare literals early. Functions and conversion errors must still follow row evaluation order.
      if (!hasConstantList(expression) || !expression.constants.every((item) => item.kind === 'literal')) return undefined;
      const contains = context.constantMembership(expression);
      // NULL matches neither IN nor NOT IN unless the query's set explicitly handles it.
      const expected = !expression.negated;
      return contains && ((value) => contains(value) === expected);
    }
    const test = likeTest(expression, context);
    return test && ((value) => test(value) === 1);
  };
  return (expression) => {
    if (!tests.has(expression)) {
      try {
        tests.set(expression, prepare(expression));
      } catch {
        // The interpreter reports errors only if this condition is reached.
        tests.set(expression, undefined);
      }
    }
    return tests.get(expression);
  };
}

/**
 * PREWHERE, WHERE and conditional aggregates only need to know whether a predicate is true.
 * NULL can therefore fail a test inside AND/OR, but NOT must stay on the row evaluator.
 */
export function bindColumnPredicate(
  expression: Expression, typeOf: (column: Extract<Expression, { kind: 'identifier' }>) => DataType | undefined,
  columns: ReadonlyMap<string, readonly unknown[]>, lookup?: ColumnTestLookup,
): ((index: number) => boolean) | undefined {
  if (expression.kind === 'identifier') {
    const type = scalarOf(typeOf(expression));
    if (type !== 'bool' && type !== 'small' && type !== 'big' && type !== 'float') return undefined;
    const flags = columns.get(expression.name);
    return flags && ((i) => isTrue(flags[i]));
  }
  if (expression.kind === 'unary' && expression.operand.kind === 'identifier' &&
      (expression.operator === 'IS NULL' || expression.operator === 'IS NOT NULL')) {
    const values = columns.get(expression.operand.name);
    const expected = expression.operator === 'IS NULL';
    return values && ((i) => isNull(values[i]) === expected);
  }
  if (expression.kind === 'membership' || expression.kind === 'binary' &&
      ['LIKE', 'NOT LIKE', 'ILIKE', 'NOT ILIKE'].includes(expression.operator)) {
    const operand = expression.kind === 'membership' ? expression.operand : expression.left;
    if (operand.kind !== 'identifier' || scalarOf(typeOf(operand)) === undefined) return undefined;
    const values = columns.get(operand.name);
    if (!values) return undefined;
    const test = lookup?.(expression);
    return test && ((i) => test(values[i]));
  }
  if (expression.kind !== 'binary') return undefined;
  const { operator, left, right } = expression;
  if (operator === 'AND' || operator === 'OR') {
    const first = bindColumnPredicate(left, typeOf, columns, lookup);
    const second = bindColumnPredicate(right, typeOf, columns, lookup);
    if (!first || !second) return undefined;
    return operator === 'AND' ? (i) => first(i) && second(i) : (i) => first(i) || second(i);
  }
  if (operator === 'BETWEEN' || operator === 'NOT BETWEEN') {
    if (left.kind !== 'identifier' || right.kind !== 'tuple' || right.elements.length !== 2 ||
        !right.elements.every((bound) => bound.kind === 'literal')) return undefined;
    const values = columns.get(left.name);
    const lower = bindColumnPredicate({ kind: 'binary', operator: '>=', left, right: right.elements[0]! }, typeOf, columns);
    const upper = bindColumnPredicate({ kind: 'binary', operator: '<=', left, right: right.elements[1]! }, typeOf, columns);
    if (!values || !lower || !upper) return undefined;
    // Both bounds are non-null literals. Negating the range must still reject NULL inputs.
    return operator === 'BETWEEN' ? (i) => lower(i) && upper(i) : (i) => values[i] !== null && !(lower(i) && upper(i));
  }
  if (!['=', '==', '!=', '<>', '<', '<=', '>', '>='].includes(operator) || left.kind !== 'identifier') return undefined;
  const values = columns.get(left.name);
  const columnType = typeOf(left);
  if (!values || !columnType) return undefined;
  const type = scalarOf(columnType);
  if (right.kind === 'identifier') {
    const other = columns.get(right.name);
    const otherType = typeOf(right);
    const otherScalar = scalarOf(otherType);
    if (!other || !type || !otherScalar) return undefined;
    if (type === 'string' && otherScalar === 'string') return bindStringComparison(operator, values, other);
    if (!comparableAsNumbers(type, otherScalar, columnType, otherType)) return undefined;
    const test = compare(operator);
    return (i) => {
      const a = values[i] as number | bigint | boolean | null;
      const b = other[i] as number | bigint | boolean | null;
      if (a === null || b === null) return false;
      return test(typeof a === 'boolean' ? Number(a) : a, typeof b === 'boolean' ? Number(b) : b) === 1;
    };
  }
  if (right.kind !== 'literal' || right.dataType !== undefined) return undefined;
  const value = right.value;
  if (type === 'string' && (typeof value === 'string' || value instanceof Uint8Array)) {
    return bindStringComparison(operator, values, value);
  }
  if (type !== 'small' && type !== 'big' && type !== 'float') return undefined;
  if (type === 'float') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  } else if (typeof value !== 'bigint' && !(typeof value === 'number' && Number.isSafeInteger(value))) return undefined;
  const limit = type === 'big' ? BigInt(value) : value;
  const test = compare(operator);
  if (!columnType.includes('Nullable(')) return (i) => test(values[i] as number | bigint, limit) === 1;
  return (i) => {
    const item = values[i] as number | bigint | null;
    return item !== null && test(item, limit) === 1;
  };
}

function compileComparison(expression: BinaryExpression, context: CompileContext): Evaluator | undefined {
  const { operator } = expression;
  const leftType = context.typeOf(expression.left);
  const rightType = context.typeOf(expression.right);
  const leftScalar = scalarOf(leftType);
  const rightScalar = scalarOf(rightType);
  if (leftScalar === undefined || rightScalar === undefined) return undefined;
  const left = operandOf(expression.left, leftScalar, context);
  const right = operandOf(expression.right, rightScalar, context);
  const numbers = compare(operator);
  if (comparableAsNumbers(leftScalar, rightScalar, leftType, rightType)) {
    return (row, groupRows) => {
      const a = left(row, groupRows);
      const b = right(row, groupRows);
      if (typeof a === 'number' && typeof b === 'number' || typeof a === 'bigint' && typeof b === 'bigint') return numbers(a, b);
      if (a === null || b === null) return null;
      const x = typeof a === 'boolean' ? Number(a) : a;
      const y = typeof b === 'boolean' ? Number(b) : b;
      if ((typeof x === 'number' || typeof x === 'bigint') && (typeof y === 'number' || typeof y === 'bigint')) return numbers(x, y);
      return context.applyBinary(expression, a, b, row, groupRows);
    };
  }

  if (leftScalar === 'string' && rightScalar === 'string') {
    const text = compareText(operator);
    return (row, groupRows) => {
      const a = left(row, groupRows);
      const b = right(row, groupRows);
      if (typeof a === 'string' && typeof b === 'string') {
        const match = text(a, b);
        if (match !== undefined) return match;
      }
      if (a === null || b === null) return null;
      return context.applyBinary(expression, a, b, row, groupRows);
    };
  }

  const isDate = (scalar: Scalar) => scalar === 'date' || scalar === 'datetime' || scalar === 'datetime64';
  const literal = isDate(leftScalar) && rightScalar === 'string' ? expression.right :
    isDate(rightScalar) && leftScalar === 'string' ? expression.left : undefined;
  if (literal?.kind === 'literal' && typeof literal.value === 'string') {
    const text = literal.value;
    const onLeft = literal === expression.left;
    const dates = onLeft ? right : left;
    let constant: ColumnValue;
    try {
      constant = context.readDate(onLeft ? rightType! : leftType!, text);
    } catch {
      return undefined;
    }
    if (typeof constant !== 'number' && typeof constant !== 'bigint') return undefined;
    const limit = constant;
    return (row, groupRows) => {
      const value = dates(row, groupRows);
      if (typeof value === typeof limit) return onLeft ? numbers(limit, value as number) : numbers(value as number, limit);
      if (value === null) return null;
      return onLeft ? context.applyBinary(expression, text, value, row, groupRows)
        : context.applyBinary(expression, value, text, row, groupRows);
    };
  }
  return undefined;
}

function isInteger(scalar: Scalar): boolean {
  return scalar === 'small' || scalar === 'big';
}

/** Share promotion, rounding and overflow rules between rows and columns. Undefined requests the interpreter. */
function numericOperation(
  operator: string, leftScalar: Scalar, rightScalar: Scalar, result: string, resultScalar: Scalar,
): ((a: unknown, b: unknown) => number | bigint | null | undefined) | undefined {
  if ((isInteger(leftScalar) || leftScalar === 'float') && (isInteger(rightScalar) || rightScalar === 'float') &&
      resultScalar === 'float') {
    const round = result === 'Float32';
    const calculate = operator === '+' ? (a: number, b: number) => a + b
      : operator === '-' ? (a: number, b: number) => a - b
      : operator === '*' ? (a: number, b: number) => a * b
      : operator === '/' ? (a: number, b: number) => a / b
      : (a: number, b: number) => a - Math.trunc(a / b) * b;
    return (a, b) => {
      if (a === null || b === null) return null;
      if (typeof a !== 'number' && typeof a !== 'bigint' || typeof b !== 'number' && typeof b !== 'bigint') {
        return undefined;
      }
      const value = calculate(Number(a), Number(b));
      return round ? Math.fround(value) : value;
    };
  }

  if (isInteger(leftScalar) && isInteger(rightScalar) && isInteger(resultScalar)) {
    if (operator === '/') return undefined;
    const wide = resultScalar === 'big';
    const wrap = result === 'UInt64' ? (value: bigint) => BigInt.asUintN(64, value) : (value: bigint) => BigInt.asIntN(64, value);
    if (operator === '%') {
      return (a, b) => {
        if (a === null || b === null) return null;
        if (typeof a === 'number' && typeof b === 'number' && b !== 0) {
          const value = a % b + 0;
          return wide ? BigInt(value) : value;
        }
        if ((typeof a === 'bigint' || typeof a === 'number') && (typeof b === 'bigint' || typeof b === 'number')) {
          const divisor = BigInt(b);
          if (divisor > 0n) {
            const value = BigInt(a) % divisor;
            return wide ? wrap(value) : Number(value);
          }
        }
        return undefined;
      };
    }
    const small = operator === '+' ? (a: number, b: number) => a + b
      : operator === '-' ? (a: number, b: number) => a - b : (a: number, b: number) => a * b;
    const big = operator === '+' ? (a: bigint, b: bigint) => a + b
      : operator === '-' ? (a: bigint, b: bigint) => a - b : (a: bigint, b: bigint) => a * b;
    return (a, b) => {
      if (typeof a === 'number' && typeof b === 'number') {
        const value = small(a, b);
        // Adding zero turns -0 into 0, which integers do not have.
        if (Number.isSafeInteger(value)) return wide ? BigInt(value) : value + 0;
        return wrap(big(BigInt(a), BigInt(b)));
      }
      if (a === null || b === null) return null;
      if (wide && (typeof a === 'bigint' || typeof a === 'number') && (typeof b === 'bigint' || typeof b === 'number')) {
        return wrap(big(BigInt(a), BigInt(b)));
      }
      return undefined;
    };
  }

  return undefined;
}

function arithmeticPlan(expression: BinaryExpression, typeOf: CompileContext['typeOf']) {
  const leftScalar = scalarOf(typeOf(expression.left));
  const rightScalar = scalarOf(typeOf(expression.right));
  const type = typeOf(expression);
  const result = plainType(type);
  const resultScalar = scalarOf(type);
  if (!leftScalar || !rightScalar || !result || !resultScalar) return undefined;
  const calculate = numericOperation(expression.operator, leftScalar, rightScalar, result, resultScalar);
  return { leftScalar, rightScalar, result, calculate };
}

/** Bind only numeric arithmetic over available columns and literals. A zero divisor still needs the row error path. */
export function bindColumnValue(
  expression: Expression, typeOf: CompileContext['typeOf'],
  columns: ReadonlyMap<string, readonly unknown[]>, fallback: (expression: Expression, index: number) => unknown,
): ((index: number) => unknown) | undefined {
  if (expression.kind === 'identifier') {
    const values = columns.get(expression.name);
    return values && ((index) => values[index]);
  }
  if (expression.kind !== 'binary' || !['+', '-', '*', '/', '%'].includes(expression.operator)) return undefined;
  const plan = arithmeticPlan(expression, typeOf);
  if (!plan?.calculate) return undefined;
  const { leftScalar, rightScalar, calculate } = plan;
  const operand = (item: Expression, kind: Scalar) => {
    if (item.kind !== 'literal') return bindColumnValue(item, typeOf, columns, fallback);
    const value = numericLiteral(item.value, kind);
    return () => value;
  };
  const left = operand(expression.left, leftScalar);
  const right = operand(expression.right, rightScalar);
  if (!left || !right) return undefined;
  return (index) => {
    const value = calculate(left(index), right(index));
    return value === undefined ? fallback(expression, index) : value;
  };
}

function compileArithmetic(expression: BinaryExpression, context: CompileContext): Evaluator | undefined {
  const { operator } = expression;
  const plan = arithmeticPlan(expression, (item) => context.typeOf(item));
  if (!plan) return undefined;
  const { leftScalar, rightScalar, result, calculate } = plan;
  const left = operandOf(expression.left, leftScalar, context);
  const right = operandOf(expression.right, rightScalar, context);
  if (calculate) {
    return (row, groupRows) => {
      const a = left(row, groupRows);
      const b = right(row, groupRows);
      const value = calculate(a, b);
      if (value !== undefined) return value;
      return operator === '%' ? context.interpret(expression, row, groupRows)
        : context.applyBinary(expression, a, b, row, groupRows);
    };
  }

  // A date or a time plus a whole number of days or seconds.
  if ((leftScalar === 'datetime' || result === 'Date') && context.typeOf(expression.left) === context.typeOf(expression) &&
      isInteger(rightScalar) && (operator === '+' || operator === '-')) {
    const maximum = result === 'Date' ? 0xffff : 0xffff_ffff;
    const sign = operator === '+' ? 1 : -1;
    return (row, groupRows) => {
      const a = left(row, groupRows);
      const b = right(row, groupRows);
      if (a === null || b === null) return null;
      if (typeof a === 'number' && (typeof b === 'number' || typeof b === 'bigint')) {
        const value = a + sign * Number(b);
        if (value >= 0 && value <= maximum) return value;
      }
      return context.applyBinary(expression, a, b, row, groupRows);
    };
  }
  return undefined;
}

/** Whether a branch value of the first type needs no conversion to become a value of the second. */
function sameRepresentation(source: DataType | undefined, target: DataType | undefined): boolean {
  if (source === undefined || target === undefined) return false;
  const scalar = scalarOf(target);
  return scalar !== undefined && scalar !== 'datetime64' && plainType(source) === plainType(target);
}

function compileBranch(expression: Expression, type: DataType | undefined, context: CompileContext): Evaluator {
  const evaluate = evaluatorOf(expression, context);
  if (expression.kind !== 'literal' && sameRepresentation(context.typeOf(expression), type)) return evaluate;
  return (row, groupRows) => context.convertBranch(evaluate(row, groupRows), type, expression);
}

function compileCase(expression: CaseExpression, context: CompileContext): Evaluator | undefined {
  const type = context.typeOf(expression);
  const { operand } = expression;
  const branches = expression.branches.map((branch) => ({
    condition: evaluatorOf(operand === undefined
      ? branch.condition : { kind: 'binary', operator: '=', left: operand, right: branch.condition }, context),
    result: compileBranch(branch.result, type, context),
  }));
  const otherwise = expression.elseExpression === undefined ? () => null : compileBranch(expression.elseExpression, type, context);
  return (row, groupRows) => {
    for (let index = 0; index < branches.length; index += 1) {
      const branch = branches[index]!;
      if (isTrue(branch.condition(row, groupRows))) return branch.result(row, groupRows);
    }
    return otherwise(row, groupRows);
  };
}

/** Whether an expression has the same value for every row, so that one evaluation is enough. */
function isConstant(expression: Expression, context: CompileContext): boolean {
  switch (expression.kind) {
    case 'literal': return true;
    case 'unary': return isConstant(expression.operand, context);
    case 'binary': return isConstant(expression.left, context) && isConstant(expression.right, context);
    case 'tuple': return expression.elements.every((element) => isConstant(element, context));
    case 'function': return isPlainCall(expression) && context.isPure(expression) &&
      expression.arguments.every((argument) => isConstant(argument, context));
    default: return false;
  }
}

function isPlainCall(expression: FunctionExpression): boolean {
  return expression.parameters === undefined && expression.correlated === undefined;
}

function isPrimitive(value: unknown): boolean {
  return value === null || typeof value !== 'object' && value !== undefined;
}

function compileFunction(expression: FunctionExpression, context: CompileContext): Evaluator | undefined {
  if (!isPlainCall(expression)) return undefined;
  if (!context.isPure(expression)) return context.commonCall(expression);
  if (isConstant(expression, context)) {
    let known: unknown;
    return (row, groupRows) => {
      if (known !== undefined) return known;
      const value = context.interpret(expression, row, groupRows);
      if (isPrimitive(value)) known = value;
      return value;
    };
  }
  const direct = compileDirectCall(expression, context);
  if (direct !== undefined) return direct;
  const varying = expression.arguments.filter((argument) => !isConstant(argument, context));
  const plain = !expression.arguments.some((argument) => argument.kind === 'lambda' || argument.kind === 'star');
  const calculate = plain ? context.directCall(expression) : undefined;
  return (varying.length === 1 && plain ? compileRemembered(expression, varying[0]!, calculate, context) : undefined) ??
    (calculate === undefined ? context.commonCall(expression) : compileCall(expression, calculate, context));
}

function compileCall(
  expression: FunctionExpression, calculate: (values: readonly unknown[], row: ExpressionRow) => unknown, context: CompileContext,
): Evaluator {
  const evaluators = expression.arguments.map((argument) => evaluatorOf(argument, context));
  return (row, groupRows) => {
    const values = new Array<unknown>(evaluators.length);
    for (let index = 0; index < evaluators.length; index += 1) values[index] = evaluators[index]!(row, groupRows);
    return calculate(values, row);
  };
}

/** Functions of a time that only look at its date or its hour. */
const CALENDAR_FUNCTIONS: ReadonlySet<string> = new Set([
  'todate', 'todate32', 'toyyyymm', 'toyyyymmdd', 'toyear', 'toquarter', 'tomonth', 'todayofmonth', 'todayofweek', 'todayofyear',
  'toweek', 'toyearweek', 'toisoweek', 'toisoyear', 'tohour', 'tomonday', 'tostartofday', 'tostartofweek', 'tostartofmonth',
  'tostartofquarter', 'tostartofyear', 'tostartofisoyear', 'tostartofhour', 'tostartoffifteenminutes', 'tolastdayofmonth',
  'tolastdayofweek', 'monthname',
]);

/**
 * These functions give one result for a whole quarter of an hour, because clocks change at such times. A quarter in which
 * the first and the last second differ is an exception, and is calculated value by value.
 */
function compileCalendar(expression: FunctionExpression, argument: Expression, type: DataType, context: CompileContext): Evaluator {
  const seconds = 900;
  const evaluate = evaluatorOf(argument, context);
  const call: Expression = { ...expression, arguments: expression.arguments.map((item) =>
    item === argument ? { kind: 'identifier', name: ARGUMENT } : item) };
  const calculate = (value: unknown) => context.interpretWith(call, ARGUMENT, type, value);
  const quarters = new Map<number, unknown>();
  return (row, groupRows) => {
    const value = evaluate(row, groupRows);
    if (typeof value !== 'number') return calculate(value);
    const quarter = Math.floor(value / seconds);
    const known = quarters.get(quarter);
    if (known !== undefined) return known === null ? calculate(value) : known;
    const result = calculate(value);
    const first = calculate(quarter * seconds);
    const last = calculate(Math.min(quarter * seconds + seconds - 1, 0xffff_ffff));
    if (quarters.size >= MAX_REMEMBERED) quarters.clear();
    quarters.set(quarter, isPrimitive(result) && first === result && last === result ? result : null);
    return result;
  };
}

/**
 * A call that depends on one varying argument. Columns often repeat their values, for example names and dates, so results
 * are remembered by argument, as long as that pays off.
 */
function compileRemembered(
  expression: FunctionExpression, argument: Expression,
  direct: ((values: readonly unknown[], row: ExpressionRow) => unknown) | undefined, context: CompileContext,
): Evaluator | undefined {
  const type = context.typeOf(argument);
  if (type === undefined || scalarOf(type) === undefined) return undefined;
  if (scalarOf(type) === 'datetime' && CALENDAR_FUNCTIONS.has(expression.name)) {
    return compileCalendar(expression, argument, type, context);
  }
  const evaluate = evaluatorOf(argument, context);
  const call: Expression = { ...expression, arguments: expression.arguments.map((item) =>
    item === argument ? { kind: 'identifier', name: ARGUMENT } : item) };
  const others = direct === undefined ? [] : expression.arguments.map((item) => item === argument ? undefined : evaluatorOf(item, context));
  const calculate: (value: unknown, row: ExpressionRow, groupRows: readonly ExpressionRow[]) => unknown = direct !== undefined
    ? (value, row, groupRows) => direct(others.map((other) => other === undefined ? value : other(row, groupRows)), row)
    : argument.kind === 'identifier' ? (_value, row, groupRows) => context.interpret(expression, row, groupRows)
      : (value) => context.interpretWith(call, ARGUMENT, type, value);
  let results: Map<unknown, unknown> | undefined = new Map();
  let lookups = 0;
  let hits = 0;
  return (row, groupRows) => {
    const value = evaluate(row, groupRows);
    if (results === undefined || Object.is(value, -0) || value !== value || !isPrimitive(value)) return calculate(value, row, groupRows);
    lookups += 1;
    const known = results.get(value);
    if (known !== undefined) {
      hits += 1;
      return known;
    }
    const result = calculate(value, row, groupRows);
    if (lookups === TRIAL_LOOKUPS && hits < TRIAL_LOOKUPS / 4) results = undefined;
    else if (isPrimitive(result)) {
      if (results.size >= MAX_REMEMBERED) results.clear();
      results.set(value, result);
    }
    return result;
  };
}

/** Common functions that are cheaper to calculate than to look up. The first call checks the arguments. */
function compileDirectCall(expression: FunctionExpression, context: CompileContext): Evaluator | undefined {
  const args = expression.arguments;
  const scalars = args.map((argument) => scalarOf(context.typeOf(argument)));
  if (scalars.some((scalar) => scalar === undefined)) return undefined;
  const single = args.length === 1 ? args[0]! : undefined;
  const scalar = scalars[0]!;
  let calculate: ((value: unknown) => unknown) | undefined;
  if (single !== undefined) {
    if (expression.name === 'tostring' && (scalar === 'small' || scalar === 'big')) {
      calculate = (value) => typeof value === 'number' || typeof value === 'bigint' ? String(value) : undefined;
    } else if (expression.name === 'tostring' && scalar === 'string') {
      calculate = (value) => value;
    } else if (expression.name === 'length' && scalar === 'string') {
      calculate = (value) => typeof value === 'string' ? BigInt(Buffer.byteLength(value, 'utf8')) : undefined;
    } else if ((expression.name === 'lower' || expression.name === 'upper') && scalar === 'string') {
      const lower = expression.name === 'lower';
      calculate = (value) => typeof value === 'string' && ASCII.test(value)
        ? lower ? value.toLowerCase() : value.toUpperCase() : undefined;
    } else if ((expression.name === 'empty' || expression.name === 'notempty') && scalar === 'string') {
      const expected = expression.name === 'empty';
      calculate = (value) => typeof value === 'string' ? Number((value === '') === expected) : undefined;
    } else if (expression.name === 'tofloat64' && (scalar === 'small' || scalar === 'big' || scalar === 'float')) {
      // The interpreter decides which bits NaN has after the conversion.
      calculate = (value) => (typeof value === 'number' || typeof value === 'bigint') && value === value ? Number(value) : undefined;
    }
  }
  if (single !== undefined && calculate !== undefined) {
    const evaluate = evaluatorOf(single, context);
    let checked = false;
    return (row, groupRows) => {
      if (checked) {
        const value = evaluate(row, groupRows);
        if (value === null) return null;
        const result = calculate(value);
        if (result !== undefined) return result;
      }
      const result = context.interpret(expression, row, groupRows);
      checked = true;
      return result;
    };
  }
  if (expression.name === 'concat' && args.length > 1 && scalars.every((item) => item === 'string')) {
    const parts = args.map((argument) => evaluatorOf(argument, context));
    let checked = false;
    return (row, groupRows) => {
      if (checked) {
        let text = '';
        let index = 0;
        for (; index < parts.length; index += 1) {
          const value = parts[index]!(row, groupRows);
          if (value === null) return null;
          if (typeof value !== 'string') break;
          text += value;
        }
        if (index === parts.length) return text;
      }
      const result = context.interpret(expression, row, groupRows);
      checked = true;
      return result;
    };
  }
  if (expression.name === 'if' && args.length === 3) {
    const type = context.typeOf(expression);
    if ((scalar === 'small' || scalar === 'bool') && sameRepresentation(context.typeOf(args[1]!), type) &&
        sameRepresentation(context.typeOf(args[2]!), type) && args[1]!.kind !== 'literal' && args[2]!.kind !== 'literal') {
      const [condition, yes, no] = args.map((argument) => evaluatorOf(argument, context)) as [Evaluator, Evaluator, Evaluator];
      let checked = false;
      return (row, groupRows) => {
        if (checked) return isTrue(condition(row, groupRows)) ? yes(row, groupRows) : no(row, groupRows);
        const result = context.interpret(expression, row, groupRows);
        checked = true;
        return result;
      };
    }
  }
  return undefined;
}
