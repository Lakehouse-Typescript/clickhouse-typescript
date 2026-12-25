import { arrayElementDataType, isArrayDataType, isTupleDataType, tupleFields, type DataType } from '../storage/types.js';
import type { Expression, SelectItem, SelectStatement, Statement } from './ast.js';
import { quoteName } from './definition-text.js';

interface Source {
  readonly database: string;
  readonly table: string;
  readonly qualifier: string;
  /** Columns of table functions can have no type. */
  readonly columns: readonly { readonly name: string; readonly type?: DataType }[];
}

interface ExpressionTools {
  readonly itemName: (item: SelectItem) => string;
  readonly mapChildren: (expression: Expression, map: (child: Expression) => Expression) => Expression;
}

type NestedValue = (GroupedFields | TupleArrayField) & {
  /** The name without the name of the table. */
  readonly name: string;
  /** ARRAY JOIN has replaced the arrays by their elements. */
  readonly isElement?: true;
};

/** A field of an Array(Tuple(...)) column, which gives one array. */
interface TupleArrayField {
  readonly column: string;
  readonly index: number;
}

interface GroupedFields {
  readonly fields: readonly { readonly name: string; readonly column: string; readonly type: string }[];
}

/** The Nested columns whose fields are columns of their own, by the name that they have as a whole. */
function nestedValues(columns: Source['columns'], prefixes: readonly string[]): Map<string, NestedValue> {
  const values = new Map<string, NestedValue>();
  const names = new Set(columns.map((column) => column.name));
  for (const { name, type } of columns) {
    if (type === undefined || !isArrayDataType(type)) continue;
    const element = arrayElementDataType(type);
    if (isTupleDataType(element)) {
      for (const [index, field] of tupleFields(element).entries()) {
        if (field.name === undefined || names.has(`${name}.${field.name}`)) continue;
        for (const prefix of prefixes) {
          values.set(`${prefix}${name}.${field.name}`, { name: `${name}.${field.name}`, column: prefix + name, index: index + 1 });
        }
      }
    }
    const dot = name.indexOf('.');
    if (dot <= 0) continue;
    const nested = name.slice(0, dot);
    if (names.has(nested)) continue;
    for (const prefix of prefixes) {
      const other = values.get(prefix + nested);
      const field = { name: name.slice(dot + 1), column: prefix + name, type: element };
      values.set(prefix + nested, { name: nested, fields: [...other !== undefined && 'fields' in other ? other.fields : [], field] });
    }
  }
  return values;
}

function valueExpression(value: NestedValue): Expression {
  if ('index' in value) {
    const elementOf = (name: string): Expression => ({ kind: 'function', name: 'tupleelement', arguments: [
      { kind: 'identifier', name }, { kind: 'literal', value: value.index, dataType: 'UInt64' }] });
    return value.isElement === true ? elementOf(value.column) : { kind: 'function', name: 'arraymap', arguments: [
      { kind: 'lambda', parameters: ['__element'], body: elementOf('__element') }, { kind: 'identifier', name: value.column }] };
  }
  const { fields, isElement } = value;
  const columns = fields.map(({ column }): Expression => ({ kind: 'identifier', name: column }));
  const tuple = `Tuple(${fields.map(({ name, type }) => `${quoteName(name)} ${type}`).join(', ')})`;
  return { kind: 'function', name: 'cast', arguments: [
    { kind: 'function', name: isElement === true ? 'tuple' : 'arrayzip', arguments: columns },
    { kind: 'literal', value: isElement === true ? tuple : `Array(${tuple})`, dataType: 'String' },
  ] };
}

/** Replaces the names of whole Nested columns. Returns the same object if there are none. */
function replaced(
  expression: Expression, values: ReadonlyMap<string, NestedValue>, mapChildren: ExpressionTools['mapChildren'], hidden: ReadonlySet<string> = new Set(),
): Expression {
  let isChanged = false;
  const map = (bound: ReadonlySet<string>) => (item: Expression): Expression => {
    if (item.kind === 'lambda') return mapChildren(item, map(new Set([...bound, ...item.parameters])));
    const value = item.kind === 'identifier' && !bound.has(item.name) ? values.get(item.name) : undefined;
    if (value === undefined) return mapChildren(item, map(bound));
    isChanged = true;
    return valueExpression(value);
  };
  const result = map(hidden)(expression);
  return isChanged ? result : expression;
}

/** Lets an expression over the columns of a table read a Nested column as one value: an array of tuples with its fields. */
export function withNestedValues(expression: Expression, columns: Source['columns'], mapChildren: ExpressionTools['mapChildren']): Expression {
  const values = nestedValues(columns, ['']);
  return values.size === 0 ? expression : replaced(expression, values, mapChildren);
}

/** Lets ALTER TABLE ... UPDATE and DELETE read the Nested columns of the table as one value. */
export function mutationNestedValues<Mutation extends Pick<Extract<Statement, { kind: 'mutateTable' }>, 'where' | 'assignments'>>(
  mutation: Mutation, columns: Source['columns'], mapChildren: ExpressionTools['mapChildren'],
): Mutation {
  if (nestedValues(columns, ['']).size === 0) return mutation;
  const map = (expression: Expression) => withNestedValues(expression, columns, mapChildren);
  return { ...mutation, where: map(mutation.where), ...(mutation.assignments === undefined ? {} : {
    assignments: mutation.assignments.map((assignment) => ({ ...assignment, expression: map(assignment.expression) })),
  }) };
}

/** Lets a query read the Nested columns of its sources as one value, and the fields of arrays of tuples as arrays. */
export function selectNestedValues(statement: SelectStatement, sources: readonly Source[], { itemName, mapChildren }: ExpressionTools): SelectStatement {
  const values = new Map<string, NestedValue>();
  for (const { database, table, qualifier, columns } of sources) {
    for (const [name, value] of nestedValues(columns, ['', `${qualifier}.`, `${database}.${table}.`])) {
      if (!values.has(name) && !sources.some((source) => source.columns.some((column) => column.name === name))) values.set(name, value);
    }
  }
  if (values.size === 0) return statement;
  for (const { expression, alias } of statement.arrayJoin?.items ?? []) {
    if (expression.kind !== 'identifier') continue;
    for (const [name, value] of [...values]) {
      if (!('index' in value) || value.column !== expression.name) continue;
      const column = alias ?? value.column;
      const field = `${column}${name.slice(value.column.length)}`;
      values.set(field, { ...value, name: field, column, isElement: true });
    }
    const value = values.get(expression.name);
    if (value === undefined || 'index' in value) continue;
    values.set(alias ?? expression.name, { name: alias ?? value.name, isElement: true, fields: value.fields.map((field) =>
      ({ ...field, column: alias === undefined ? field.column : `${alias}.${field.name}` })) });
  }

  const aliases = new Set(statement.items.flatMap(({ alias }) => alias === undefined ? [] : [alias]));
  const map = (expression: Expression) => replaced(expression, values, mapChildren, aliases);
  const outputNames = new Set<string>();
  return {
    ...statement,
    items: statement.items.map((item): SelectItem => {
      const others = item.alias === undefined ? aliases : new Set([...aliases].filter((alias) => alias !== item.alias));
      const expression = replaced(item.expression, values, mapChildren, others);
      if (expression === item.expression) return item;
      if (item.alias !== undefined) return { ...item, expression };
      // Like other columns it loses the name of the table, if the name is still free.
      const name = itemName(item);
      const shortName = item.expression.kind === 'identifier' && item.expression.name === name ? values.get(name)!.name : name;
      const outputName = outputNames.has(shortName) ? name : shortName;
      outputNames.add(outputName);
      return { ...item, expression, outputName };
    }),
    joins: statement.joins.map((join) => join.on === undefined ? join : { ...join, on: map(join.on) }),
    ...(statement.arrayJoin === undefined ? {} : { arrayJoin: { ...statement.arrayJoin, items: statement.arrayJoin.items.map((item) =>
      // A whole Nested column stands for its fields here.
      item.expression.kind === 'identifier' && !('index' in (values.get(item.expression.name) ?? {})) ? item : { ...item, expression: replaced(item.expression, nestedArrays(values), mapChildren) }) } }),
    ...(statement.prewhere === undefined ? {} : { prewhere: map(statement.prewhere) }),
    ...(statement.where === undefined ? {} : { where: map(statement.where) }),
    groupBy: statement.groupBy.map(map),
    ...(statement.groupingSets === undefined ? {} : { groupingSets: statement.groupingSets.map((set) => set.map(map)) }),
    ...(statement.having === undefined ? {} : { having: map(statement.having) }),
    ...(statement.qualify === undefined ? {} : { qualify: map(statement.qualify) }),
    orderBy: statement.orderBy.map((item) => ({ ...item, expression: map(item.expression) })),
    ...(statement.limitBy === undefined ? {} : { limitBy: { ...statement.limitBy, expressions: statement.limitBy.expressions.map(map) } }),
  };
}

const nestedArrays = (values: ReadonlyMap<string, NestedValue>) => new Map([...values].filter(([, value]) => value.isElement !== true));
