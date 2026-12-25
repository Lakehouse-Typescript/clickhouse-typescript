import { ClickHouseError } from '../error-definitions.js';
import { tupleFields, type DataType, type TupleDataType } from '../storage/types.js';
import { expressionColumnName } from './column-names.js';
import type { Expression, SelectItem, SelectStatement } from './ast.js';
import { mapSelectExpressions } from './setting-rewrites.js';

type FunctionCall = Extract<Expression, { kind: 'function' }>;

interface UntupleTools {
  readonly mapChildren: (expression: Expression, map: (child: Expression) => Expression) => Expression;
  readonly typeOf: (expression: Expression) => DataType | undefined;
  /** Replaces `*` and COLUMNS(...) by the columns that they stand for. */
  readonly withColumns: (expressions: readonly Expression[]) => readonly Expression[];
  readonly tupleOf: (type: DataType) => TupleDataType | undefined;
}

const isFunction = (expression: Expression): expression is FunctionCall => expression.kind === 'function';

/** Not a type guard, for what is not untuple can still be another function. */
const isUntuple = (expression: Expression): boolean => isFunction(expression) && expression.name === 'untuple';

function refused(message: string): ClickHouseError {
  return new ClickHouseError('UNSUPPORTED_METHOD', message);
}

/** Whether a clause of the query calls untuple. Subqueries are queries of their own. */
export function usesUntuple(statement: SelectStatement, mapChildren: UntupleTools['mapChildren']): boolean {
  let found = false;
  const look = (expression: Expression): Expression => {
    if (found || isUntuple(expression)) found = true;
    else mapChildren(expression, look);
    return expression;
  };
  mapSelectExpressions(statement, look);
  return found;
}

/** Puts one tupleElement for each field in place of every untuple(tuple), in lists of expressions and arguments. */
export function expandUntuple(statement: SelectStatement, tools: UntupleTools): SelectStatement {
  const fieldsOf = (call: Expression): { readonly name: string; readonly expression: Expression }[] => {
    const args = isFunction(call) ? expandList(tools.withColumns(call.arguments)) : [];
    const [tuple] = args;
    if (args.length !== 1 || tuple === undefined) throw refused("Function 'untuple' must have 1 argument.");
    const type = tools.typeOf(tuple);
    const tupleType = type === undefined ? undefined : tools.tupleOf(type);
    if (tupleType === undefined) {
      throw refused(`Function 'untuple' argument must have compound type.${type === undefined ? '' : ` Actual type ${type}.`}`);
    }
    return tupleFields(tupleType).map((field, index) => {
      const name = field.name ?? String(index + 1);
      return { name, expression: {
        kind: 'function', name: 'tupleelement', originalName: 'tupleElement', arguments: [tuple, { kind: 'literal', value: name }],
      } };
    });
  };
  const expandList = (expressions: readonly Expression[]): Expression[] => expressions.flatMap((expression) =>
    isUntuple(expression) ? fieldsOf(expression).map((field) => field.expression) : [expand(expression)]);
  const expand = (expression: Expression): Expression => {
    if (isUntuple(expression)) {
      const fields = fieldsOf(expression);
      if (fields.length !== 1) throw refused(`Expression resolved into list with size ${fields.length}. Expected 1.`);
      return fields[0]!.expression;
    }
    const flat: Expression = expression.kind === 'tuple' ? { ...expression, elements: expandList(expression.elements) }
      : isFunction(expression) ? { ...expression, arguments: expandList(expression.arguments) } : expression;
    return tools.mapChildren(flat, expand);
  };
  const items = statement.items.flatMap((item): SelectItem[] => {
    if (!isUntuple(item.expression)) {
      const expression = expand(item.expression);
      const name = expressionColumnName(expression);
      return [name === expressionColumnName(item.expression) ? { ...item, expression } : { ...item, expression, columnName: () => name }];
    }
    const { alias, columnName: _columnName, ...others } = item;
    return fieldsOf(item.expression).map(({ name, expression }) => {
      const shown = alias === undefined ? expressionColumnName(expression) : `${alias}.${name}`;
      return { ...others, expression, columnName: () => shown };
    });
  });
  if (items.length === 0) throw new ClickHouseError('EMPTY_LIST_OF_COLUMNS_QUERIED', 'Empty list of columns in projection.');
  const { groupBy, groupingSets, limitBy } = statement;
  return mapSelectExpressions({
    ...statement, items, groupBy: expandList(groupBy),
    ...(groupingSets === undefined ? {} : { groupingSets: groupingSets.map(expandList) }),
    ...(limitBy === undefined ? {} : { limitBy: { ...limitBy, expressions: expandList(limitBy.expressions) } }),
  }, expand);
}
