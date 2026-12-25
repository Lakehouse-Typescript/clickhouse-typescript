import { ClickHouseError } from '../error-definitions.js';
import { formatClickHouseText } from '../storage/clickhouse-text.js';
import type { DataType } from '../storage/types.js';
import type { Expression, SelectStatement } from './ast.js';

/** A view with parameters as the source of a query, such as `v(id = 1)`. */
export interface ViewTableFunction {
  readonly kind: 'view';
  readonly database?: string;
  readonly name: string;
  readonly parameters: readonly { readonly name: string; readonly value: Expression }[];
}

export interface QueryParameter {
  readonly name: string;
  readonly type: DataType;
}

/** The parameters `{name:Type}` in a query, in the order of their first use. */
export function queryParameters(query: SelectStatement): readonly QueryParameter[] {
  const parameters = new Map<string, DataType>();
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || seen.has(value)) return;
    seen.add(value);
    const node = value as Partial<Extract<Expression, { kind: 'queryParameter' }>>;
    if (node.kind === 'queryParameter' && node.name !== undefined && node.dataType !== undefined) {
      if (!parameters.has(node.name)) parameters.set(node.name, node.dataType);
    } else for (const child of Object.values(value)) visit(child);
  };
  visit(query);
  return [...parameters].map(([name, type]) => ({ name, type }));
}

/** Reads the arguments of a table function as parameters of a view. As in ClickHouse, arguments of another form are ignored. */
export function viewArguments(args: readonly Expression[]): ViewTableFunction['parameters'] {
  return args.flatMap((argument) => argument.kind === 'binary' && argument.operator === '=' && argument.left.kind === 'identifier'
    ? [{ name: argument.left.name, value: argument.right }] : []);
}

/** The text of a parameter value, as a client would send it. */
export function parameterText(value: unknown, type: DataType | undefined): string {
  if (value === null || value === undefined) return '\\N';
  const text = formatClickHouseText(value, type, false).toString('utf8');
  return typeof value === 'string' || value instanceof Uint8Array
    ? text.replace(/[\\\n\t]/g, (character) => ({ '\\': '\\\\', '\n': '\\n', '\t': '\\t' })[character]!) : text;
}

export function parameterizedViewWithoutParameters(): ClickHouseError {
  return new ClickHouseError('UNSUPPORTED_METHOD',
    'Cannot infer table schema for the parameterized view when no query parameters are provided.');
}
