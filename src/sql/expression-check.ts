import { describeError } from '../error-classification.js';
import type { ColumnValue, DataType } from '../storage/types.js';
import type { Expression } from './ast.js';

type Types = ReadonlyMap<string, DataType>;
type Row = Readonly<Record<string, unknown>>;

export interface CheckTools {
  readonly mapChildren: (expression: Expression, map: (child: Expression) => Expression) => Expression;
  readonly evaluate: (expression: Expression, row: Row, group: readonly Row[], types: Types) => unknown;
  readonly typeOf: (expression: Expression, types: Types) => DataType | undefined;
  /** An ordinary value of a type, or `undefined` if values of the type say nothing about others. */
  readonly sample: (type: DataType) => ColumnValue | undefined;
  /** Converts a value to the type of a column, as an UPDATE does. */
  readonly convert: (value: unknown, from: DataType | undefined, to: DataType) => ColumnValue;
  readonly isConstant: (expression: Expression) => boolean;
  /** Whether a function can be called without a row. */
  readonly canCall: (name: string) => boolean;
  readonly isTrue: (value: unknown) => boolean;
}

/** Errors that come from the types of the arguments, or from which of them are constant. */
const TYPE_ERRORS = new Set(['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'ILLEGAL_TYPE_OF_ARGUMENT', 'ILLEGAL_COLUMN', 'UNKNOWN_FUNCTION',
  'UNKNOWN_AGGREGATE_FUNCTION', 'NO_COMMON_TYPE']);

const COMPARISONS = new Set(['=', '==', '!=', '<>', '<', '<=', '>', '>=']);

/** Refuses constants that no value of the Enum on the other side can equal. */
export function checkEnumLiterals(
  expression: Expression, types: Types, tools: Pick<CheckTools, 'mapChildren' | 'typeOf'>, checkElement: (type: DataType, value: string) => void,
): void {
  const compare = (value: Expression, literal: Expression): void => {
    if (literal.kind !== 'literal' || typeof literal.value !== 'string') return;
    const type = tools.typeOf(value, types);
    if (type !== undefined) checkElement(type, literal.value);
  };
  if (expression.kind === 'binary' && ['=', '==', '!=', '<>'].includes(expression.operator)) {
    compare(expression.left, expression.right);
    compare(expression.right, expression.left);
  } else if (expression.kind === 'membership') {
    for (const value of expression.values) compare(expression.operand, value);
  }
  tools.mapChildren(expression, (child) => {
    checkEnumLiterals(child, types, tools, checkElement);
    return child;
  });
}

interface Branch {
  readonly condition: Expression;
  readonly result: Expression;
}

const NULL_LITERAL: Expression = { kind: 'literal', value: null };

/** The parts of `if`, `multiIf` and CASE. */
function conditionalBranches(expression: Expression): { readonly branches: readonly Branch[]; readonly otherwise: Expression } | undefined {
  if (expression.kind === 'case') {
    return expression.operand === undefined
      ? { branches: expression.branches, otherwise: expression.elseExpression ?? NULL_LITERAL } : undefined;
  }
  if (expression.kind !== 'function' || expression.name !== 'if' && expression.name !== 'multiif') return undefined;
  const args = expression.arguments;
  if (args.length % 2 === 0 || args.length < 3 || expression.name === 'if' && args.length > 3) return undefined;
  const branches: Branch[] = [];
  for (let index = 0; index + 1 < args.length; index += 2) branches.push({ condition: args[index]!, result: args[index + 1]! });
  return { branches, otherwise: args.at(-1)! };
}

/** The comparisons that an expression makes one after the other, of which a sample may reach only the first. */
function comparisonsIn(expression: Expression): readonly Expression[] {
  if (expression.kind === 'case' && expression.operand !== undefined) {
    const { operand } = expression;
    return expression.branches.map(({ condition }) => ({ kind: 'binary', operator: '=', left: operand, right: condition }));
  }
  if (expression.kind !== 'binary' || !expression.operator.endsWith('BETWEEN') || expression.right.kind !== 'tuple') return [];
  const [lower, upper] = expression.right.elements;
  return [
    { kind: 'binary', operator: '>=', left: expression.left, right: lower! },
    { kind: 'binary', operator: '<=', left: expression.left, right: upper! },
  ];
}

/** What stands for an expression in the one around it. */
interface Known {
  readonly expression: Expression;
  readonly constant: boolean;
}

/**
 * Finds the errors that expressions have for every row. Usually the first row reports them.
 * Without rows, a query with a misspelled function would look like one that finds nothing.
 */
export class ExpressionCheck {
  private readonly row: Record<string, unknown> = {};
  private readonly types: Map<string, DataType>;
  private samples = 0;

  /** With the names of all columns, including those of unknown type, unknown names are errors as well. */
  constructor(private readonly tools: CheckTools, types: Types, private readonly columns?: ReadonlySet<string>) {
    this.types = new Map(types);
  }

  check(expression: Expression): void {
    this.visit(expression);
  }

  /** Also checks that the values can go into a column. */
  checkConversion(expression: Expression, type: DataType): void {
    const known = this.visit(expression);
    if (known === undefined) return;
    const value = this.tools.evaluate(known.expression, this.row, [this.row], this.types);
    try {
      this.tools.convert(value, this.tools.typeOf(known.expression, this.types), type);
    } catch (error) {
      if (known.constant || TYPE_ERRORS.has(describeError(error).name)) throw error;
    }
  }

  /** `undefined` means that nothing is known about the values of the expression. */
  private visit(expression: Expression): Known | undefined {
    switch (expression.kind) {
      case 'literal':
      case 'queryParameter': return { expression, constant: true };
      case 'star': return { expression, constant: false };
      case 'scalarSubquery':
      case 'existsSubquery': return undefined;
      case 'identifier':
        this.requireColumn(expression);
        return this.sampleOf(expression);
      case 'lambda': return this.bind(expression) ? { expression, constant: true } : undefined;
      default:
    }
    const taken = this.withoutUntaken(expression);
    if (taken !== expression) return this.visit(taken);
    for (const comparison of comparisonsIn(expression)) this.visit(comparison);
    let isKnown = true;
    let isTyped = true;
    let constant = this.tools.isConstant(expression);
    let hasConstant = false;
    const outline = this.tools.mapChildren(expression, (child) => {
      const known = this.visit(child);
      if (known === undefined) {
        isKnown = false;
        isTyped &&= child.kind === 'lambda' || this.tools.typeOf(child, this.types) !== undefined;
      }
      constant &&= known?.constant === true;
      hasConstant ||= known?.constant === true;
      return known?.expression ?? child;
    });
    if (!isTyped) {
      // The type of a subquery that has not run yet is not known.
      try {
        return this.sampleOf(expression);
      } catch (error) {
        if (!['ILLEGAL_TYPE_OF_ARGUMENT', 'NO_COMMON_TYPE'].includes(describeError(error).name)) throw error;
        return undefined;
      }
    }
    if (!isKnown || expression.kind === 'windowFunction' ||
        expression.kind === 'function' && (expression.correlated !== undefined || !this.tools.canCall(expression.name))) {
      return this.sampleOf(expression);
    }
    try {
      this.tools.evaluate(outline, this.row, [this.row], this.types);
    } catch (error) {
      // A comparison converts a constant to the type of the other side.
      const comparesConstant = hasConstant && expression.kind === 'binary' && COMPARISONS.has(expression.operator);
      if (constant || comparesConstant || TYPE_ERRORS.has(describeError(error).name)) throw error;
    }
    return constant ? { expression, constant } : this.sampleOf(expression);
  }

  private requireColumn(identifier: Extract<Expression, { kind: 'identifier' }>): void {
    const { name } = identifier;
    if (this.columns === undefined || this.columns.has(name) || this.types.has(name) || name.startsWith('__')) return;
    try {
      this.tools.evaluate(identifier, this.row, [this.row], this.types);
    } catch (error) {
      // Other errors come from the missing value of a column that has the subcolumn.
      if (describeError(error).name === 'UNKNOWN_IDENTIFIER') throw error;
    }
  }

  /** Leaves out the branches that constant conditions rule out. ClickHouse does not look at them either. */
  private withoutUntaken(expression: Expression): Expression {
    const branches = conditionalBranches(expression);
    if (branches === undefined) return expression;
    const kept: Branch[] = [];
    let last = branches.otherwise;
    for (const branch of branches.branches) {
      if (!this.tools.isConstant(branch.condition)) {
        kept.push(branch);
        continue;
      }
      this.visit(branch.condition);
      if (!this.tools.isTrue(this.tools.evaluate(branch.condition, this.row, [this.row], this.types))) continue;
      last = branch.result;
      break;
    }
    if (kept.length === branches.branches.length) return expression;
    return kept.length === 0 ? last : { kind: 'case', branches: kept, elseExpression: last, displayName: 'multiIf' };
  }

  private sampleOf(expression: Expression): Known | undefined {
    const type = this.tools.typeOf(expression, this.types);
    const value = type === undefined ? undefined : this.tools.sample(type);
    if (value === undefined) return undefined;
    const name = `__sample_${this.samples++}`;
    this.types.set(name, type!);
    this.row[name] = value;
    return { expression: { kind: 'identifier', name }, constant: false };
  }

  /** Gives values to the columns that a lambda uses. */
  private bind(lambda: Extract<Expression, { kind: 'lambda' }>): boolean {
    let isKnown = true;
    const visit = (expression: Expression, bound: ReadonlySet<string>): Expression => {
      if (expression.kind === 'identifier' && !bound.has(expression.name)) {
        const type = this.types.get(expression.name);
        const value = type === undefined ? undefined : this.tools.sample(type);
        if (value === undefined) isKnown = false;
        else this.row[expression.name] = value;
      } else if (expression.kind === 'scalarSubquery' || expression.kind === 'existsSubquery' ||
          expression.kind === 'function' && !this.tools.canCall(expression.name)) isKnown = false;
      const inner = expression.kind === 'lambda' ? new Set([...bound, ...expression.parameters]) : bound;
      return this.tools.mapChildren(expression, (child) => visit(child, inner));
    };
    visit(lambda, new Set());
    return isKnown;
  }
}
