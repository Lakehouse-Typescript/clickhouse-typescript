import type { Expression, OrderItem, WindowFrameBound } from './ast.js';

const OPERATOR_FUNCTIONS: Readonly<Record<string, string>> = {
  '+': 'plus', '-': 'minus', '*': 'multiply', '/': 'divide', '%': 'modulo',
  '=': 'equals', '==': 'equals', '!=': 'notEquals', '<>': 'notEquals',
  '<': 'less', '<=': 'lessOrEquals', '>': 'greater', '>=': 'greaterOrEquals',
  AND: 'and', OR: 'or', LIKE: 'like', 'NOT LIKE': 'notLike', ILIKE: 'ilike', 'NOT ILIKE': 'notILike',
};

/** Names of functions that ClickHouse prints differently from the way the query spells them. */
const PRINTED_NAMES: Readonly<Record<string, string>> = {
  cast: 'CAST', grouping: 'grouping', ltrim: 'trimLeft', rtrim: 'trimRight', trim: 'trimBoth',
};

/** Names that differ from the text of the expression tree, such as the original spelling of a type in CAST. */
const fixedNames = new WeakMap<Expression, string>();
/** Operators inside their own parentheses. They do not merge with an equal operator around them. */
const grouped = new WeakSet<Expression>();
/** Position of a subquery in the order in which ClickHouse resolves the query. */
const subqueryNumbers = new WeakMap<object, number>();

export function withColumnName<Node extends Expression>(expression: Node, name: string): Node {
  fixedNames.set(expression, name);
  return expression;
}

export function markGrouped(expression: Expression): void {
  grouped.add(expression);
}

export function isGrouped(expression: Expression): boolean {
  return grouped.has(expression);
}

export type IdentifierName = (name: string) => string;

function sameName(name: string): string {
  return name;
}

function subqueryName(query: object): string {
  return `_subquery_${subqueryNumbers.get(query) ?? 1}`;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !(value instanceof Uint8Array) && !(value instanceof Map);
}

/** Gives each subquery of a statement its number: tables first, then the rest in the order of the text. */
export function numberSubqueries(statement: unknown): void {
  let next = 1;
  const visitParts = (select: Readonly<Record<string, unknown>>): void => {
    const { subquery, joins, ...rest } = select;
    visit(subquery);
    visit(joins);
    for (const part of Object.values(rest)) visit(part);
  };
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (isRecord(value)) {
      if (value.kind !== 'select') {
        for (const item of Object.values(value)) visit(item);
      } else if (!subqueryNumbers.has(value)) {
        subqueryNumbers.set(value, next++);
        visitParts(value);
      }
    }
  };
  if (!isRecord(statement)) return;
  if (statement.kind === 'select') visitParts(statement);
  else visit(statement);
}

/** Text of a floating-point literal in a column name: always with a point or an exponent. */
function floatName(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  const text = Object.is(value, -0) ? '-0' : String(value).replace('e+', 'e');
  return /[.e]/.test(text) ? text : `${text}.`;
}

function bytesName(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('latin1');
}

/** A string literal as ClickHouse quotes it. */
export function stringLiteralName(value: string): string {
  let text = '';
  for (const character of value) {
    switch (character) {
      case '\\': text += '\\\\'; break;
      case '\'': text += '\\\''; break;
      case '\b': text += '\\b'; break;
      case '\f': text += '\\f'; break;
      case '\n': text += '\\n'; break;
      case '\r': text += '\\r'; break;
      case '\t': text += '\\t'; break;
      case '\0': text += '\\0'; break;
      default: text += character;
    }
  }
  return `'${text}'`;
}

function literalName(expression: Extract<Expression, { kind: 'literal' }>): string {
  const { value } = expression;
  if (value === null) return 'NULL';
  if (typeof value === 'string') return stringLiteralName(value);
  if (value instanceof Uint8Array) return stringLiteralName(bytesName(value));
  if (typeof value === 'number') {
    return expression.numericText !== undefined || expression.dataType === 'Float64' || !Number.isInteger(value) ||
      Math.abs(value) > Number.MAX_SAFE_INTEGER ? floatName(value) : String(value);
  }
  return String(value);
}

type LiteralKind = 'float' | 'bool' | 'other';

function literalKind(expression: Extract<Expression, { kind: 'literal' }>): LiteralKind {
  if (typeof expression.value === 'boolean') return 'bool';
  return typeof expression.value === 'number' && !/^-?\d+$/.test(literalName(expression)) ? 'float' : 'other';
}

/** The literals of an array and the arrays inside it, or undefined if it contains anything else. Tuples are one item. */
function arrayLiterals(expression: Expression, kinds: Set<LiteralKind>): boolean {
  if (expression.kind === 'unary' && expression.literalSign) return arrayLiterals(expression.operand, kinds);
  if (expression.kind === 'tuple') return expression.elements.every((element) => arrayLiterals(element, new Set()));
  if (expression.kind === 'literal') {
    kinds.add(literalKind(expression));
    return true;
  }
  return expression.kind === 'function' && expression.arrayLiteral === true &&
    expression.arguments.every((element) => arrayLiterals(element, kinds));
}

function commonLiteralName(expression: Expression, kind: LiteralKind): string {
  if (expression.kind === 'tuple') return `(${expression.elements.map((element) => tupleLiteralName(element)).join(', ')})`;
  if (expression.kind === 'function') return `[${expression.arguments.map((element) => commonLiteralName(element, kind)).join(', ')}]`;
  const negative = expression.kind === 'unary';
  const literal = negative ? expression.operand : expression;
  if (literal.kind !== 'literal' || literal.value === null || kind === 'other') return expressionColumnName(expression);
  const value = Number(literal.value);
  if (kind === 'bool') return value === 0 ? '0' : '1';
  return Number.isNaN(value) ? 'nan' : floatName(negative && (value !== 0 || literalKind(literal) === 'float') ? -value : value);
}

function tupleLiteralName(expression: Expression): string {
  if (expression.kind === 'literal' && typeof expression.value === 'boolean') return expression.value ? '1' : '0';
  return expression.kind === 'function' ? literalArrayName(expression) ?? expressionColumnName(expression)
    : expression.kind === 'tuple' ? commonLiteralName(expression, 'other') : expressionColumnName(expression);
}

/** ClickHouse prints true and false inside a constant tuple as 1 and 0. */
function literalTupleName(elements: readonly Expression[]): string | undefined {
  return elements.every((element) => arrayLiterals(element, new Set())) ? `(${elements.map(tupleLiteralName).join(', ')})` : undefined;
}

/** ClickHouse gives the values of a constant array one type before it prints them: [1, 1.5] becomes [1., 1.5]. */
function literalArrayName(expression: Expression): string | undefined {
  const kinds = new Set<LiteralKind>();
  if (!arrayLiterals(expression, kinds)) return undefined;
  return commonLiteralName(expression, kinds.has('float') ? 'float' : kinds.has('bool') ? 'bool' : 'other');
}

function boundName(bound: WindowFrameBound, identifier: IdentifierName): string {
  if (bound.kind === 'currentRow') return 'CURRENT ROW';
  if (bound.kind === 'unbounded') return `UNBOUNDED ${bound.direction}`;
  if (bound.kind === 'interval') {
    return `toInterval${bound.unit[0]}${bound.unit.slice(1).toLowerCase()}(${bound.offset}) ${bound.direction}`;
  }
  return `${bound.expression === undefined ? bound.offset : expressionColumnName(bound.expression, identifier)} ${bound.direction}`;
}

function orderName(item: OrderItem, identifier: IdentifierName): string {
  return `${expressionColumnName(item.expression, identifier)} ${item.direction}${item.nulls === undefined ? '' : ` NULLS ${item.nulls}`}` +
    (item.collation === undefined ? '' : ` COLLATE ${item.collation}`);
}

function mergedOperands(expression: Expression, operator: string): Expression[] {
  return expression.kind === 'binary' && expression.operator === operator && !grouped.has(expression)
    ? [...mergedOperands(expression.left, operator), expression.right] : [expression];
}

/** The name that ClickHouse gives to a SELECT column without an alias. */
export function expressionColumnName(expression: Expression, identifier: IdentifierName = sameName): string {
  const fixed = fixedNames.get(expression);
  if (fixed !== undefined) return fixed;
  const name = (item: Expression) => expressionColumnName(item, identifier);
  const list = (items: readonly Expression[]) => items.map(name).join(', ');
  switch (expression.kind) {
    case 'identifier': return identifier(expression.name);
    case 'queryParameter': return `{${expression.name}: ${expression.dataType}}`;
    case 'literal': return literalName(expression);
    case 'star': return expression.qualifier === undefined ? '*' : `${expression.qualifier}.*`;
    case 'scalarSubquery': return subqueryName(expression.query);
    case 'existsSubquery': return '1';
    case 'tuple': return literalTupleName(expression.elements) ?? `(${list(expression.elements)})`;
    case 'case': {
      const parts = expression.branches.flatMap((branch) => [branch.condition, branch.result]);
      const other = expression.elseExpression === undefined ? 'NULL' : name(expression.elseExpression);
      return expression.operand === undefined ? `multiIf(${list(parts)}, ${other})` :
        `caseWithExpression(${list([expression.operand, ...parts])}, ${other})`;
    }
    case 'unary': {
      if (expression.operator === 'IS NULL') return `isNull(${name(expression.operand)})`;
      if (expression.operator === 'IS NOT NULL') return `isNotNull(${name(expression.operand)})`;
      if (expression.operator === 'NOT') return `not(${name(expression.operand)})`;
      if (expression.operator === '+') return name(expression.operand);
      if (expression.literalSign && expression.operand.kind === 'literal') return `-${name(expression.operand)}`;
      return `negate(${name(expression.operand)})`;
    }
    case 'binary': {
      const { operator } = expression;
      if (operator === 'BETWEEN' || operator === 'NOT BETWEEN') {
        const bounds = expression.right.kind === 'tuple' ? expression.right.elements : [];
        const operand = name(expression.left);
        return operator === 'BETWEEN'
          ? `and(greaterOrEquals(${operand}, ${name(bounds[0]!)}), lessOrEquals(${operand}, ${name(bounds[1]!)}))`
          : `or(less(${operand}, ${name(bounds[0]!)}), greater(${operand}, ${name(bounds[1]!)}))`;
      }
      const operands = operator === 'AND' || operator === 'OR'
        ? [...mergedOperands(expression.left, operator), expression.right]
        : [expression.left, ...(operator.includes('LIKE') && expression.right.kind === 'tuple'
          ? expression.right.elements : [expression.right])];
      return `${OPERATOR_FUNCTIONS[operator] ?? operator}(${list(operands)})`;
    }
    case 'membership': {
      const operator = `${expression.global ? expression.negated ? 'globalNotIn' : 'globalIn' : expression.negated ? 'notIn' : 'in'}`;
      const operand = name(expression.operand);
      if (expression.subquery !== undefined) return `${operator}(${operand}, ${subqueryName(expression.subquery)})`;
      const values = expression.values.length === 1 && !expression.valueList ? name(expression.values[0]!)
        : literalTupleName(expression.values) ?? `(${list(expression.values)})`;
      return `${operator}(${operand}, ${values})`;
    }
    case 'lambda': return `lambda(tuple(${expression.parameters.join(', ')}), ${name(expression.body)})`;
    case 'windowFunction': {
      const parameters = expression.parameters === undefined ? '' : `(${list(expression.parameters)})`;
      const call = `${expression.originalName ?? expression.name}${parameters}(${
        list(expression.arguments.filter((argument) => argument.kind !== 'star'))})`;
      if (expression.windowName !== undefined) return `${call} OVER ${expression.windowName}`;
      const parts = [
        ...(expression.base === undefined ? [] : [expression.base]),
        ...(expression.partitionBy.length === 0 ? [] : [`PARTITION BY ${list(expression.partitionBy)}`]),
        ...(expression.orderBy.length === 0 ? [] : [`ORDER BY ${expression.orderBy.map((item) => orderName(item, identifier)).join(', ')}`]),
        ...(expression.frame === undefined ? [] :
          [`${expression.frame.unit} BETWEEN ${boundName(expression.frame.start, identifier)} AND ${boundName(expression.frame.end, identifier)}`]),
      ];
      return `${call} OVER (${parts.join(' ')})`;
    }
    case 'function': {
      if (expression.arrayLiteral || expression.name === 'array' && expression.parameters === undefined) {
        return (expression.arrayLiteral ? literalArrayName(expression) : undefined) ?? `[${list(expression.arguments)}]`;
      }
      if (expression.name === 'tuple' && expression.parameters === undefined) return `(${list(expression.arguments)})`;
      if (expression.name === 'cast' && expression.arguments[1]?.kind === 'literal' && typeof expression.arguments[1].value === 'string') {
        const [value, type] = expression.arguments as [Expression, Expression & { value: string }];
        const typeName = fixedNames.get(type) ?? stringLiteralName(type.value);
        const decimal = fixedNames.has(type) && /^'(?:Nullable\()?Dec/i.test(typeName) && !fixedNames.has(value) &&
          (value.kind === 'literal' && ['number', 'bigint'].includes(typeof value.value) ||
            value.kind === 'unary' && value.literalSign && value.operand.kind === 'literal');
        return `${expression.displayName === '_CAST' ? '_CAST' : 'CAST'}(${decimal ? stringLiteralName(name(value)) : name(value)}, ${typeName})`;
      }
      const shown = PRINTED_NAMES[expression.name] ?? expression.displayName ?? expression.originalName ?? expression.name;
      const parameters = expression.parameters === undefined ? '' : `(${list(expression.parameters)})`;
      const args = /^count/i.test(shown) ? expression.arguments.filter((argument) => argument.kind !== 'star') : expression.arguments;
      return `${shown}${parameters}(${list(args)})`;
    }
  }
}
