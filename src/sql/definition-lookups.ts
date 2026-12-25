import { AsyncLocalStorage } from 'node:async_hooks';
import { ClickHouseError } from '../error-definitions.js';
import type { TableName } from '../storage/table-moves.js';
import type { ColumnDefinition, TableMetadata } from '../storage/types.js';
import type { AlterCommand } from './alter-commands.js';
import type { Expression } from './ast.js';
import type { ColumnDeclaration, TableElements } from './create-table.js';
import { quoteName, quoteText } from './definition-text.js';
import { type Token, tokenize } from './lexer.js';

const LOOKUP_FUNCTION = /^(?:dict(?:Get|Has|IsIn)|joinGet)/i;
const MEMBERSHIP_FUNCTION = /^(?:global)?(?:not)?(?:null)?in(?:ignoreset)?$/i;
/** A fast test that finds everything that can be a lookup. */
const MAYBE_LOOKUP = /\b(?:dict[A-Za-z]+|joinGet\w*)\s*\(|\bIN\b|\w*in\s*\(/i;

/** The name of a dictionary or a table in an expression. */
export interface Lookup {
  readonly kind: 'dictionary' | 'join' | 'set';
  readonly database?: string;
  readonly name: string;
  /** The place of the name, with the parentheses around it. */
  readonly start: number;
  readonly end: number;
  readonly style: 'text' | 'name' | 'list';
}

const isName = (token: Token | undefined): token is Token => token?.kind === 'quotedIdentifier' ||
  token?.kind === 'word' && !/^(?:null|true|false|select|with|not|array|tuple|case|interval)$/i.test(token.text);
const isSymbol = (token: Token | undefined, text: string) => token?.kind === 'symbol' && token.text === text;

/** Reads `name` or `db.name`, but not the name of a function. */
function nameAt(tokens: readonly Token[], index: number): Pick<Lookup, 'database' | 'name' | 'start' | 'end'> & { readonly next: number } | undefined {
  const first = tokens[index];
  if (!isName(first)) return undefined;
  const second = isSymbol(tokens[index + 1], '.') ? tokens[index + 2] : undefined;
  const next = second === undefined ? index + 1 : index + 3;
  if (isSymbol(tokens[next], '(') || isSymbol(tokens[next], '.')) return undefined;
  if (second === undefined) return { name: first.text, start: first.position, end: first.end, next };
  return isName(second) ? { database: first.text, name: second.text, start: first.position, end: second.end, next } : undefined;
}

/** Finds `dictGet('db.name', ...)`, `joinGet(db.name, ...)`, `x IN db.name` and `in(x, db.name)`. */
export function lookupsOf(sql: string): readonly Lookup[] {
  if (!MAYBE_LOOKUP.test(sql)) return [];
  const tokens = tokenize(sql);
  return tokens.flatMap((token, index): readonly Lookup[] => {
    if (token.kind !== 'word') return [];
    const isCall = isSymbol(tokens[index + 1], '(');
    if (isCall && LOOKUP_FUNCTION.test(token.text)) {
      const kind = /^join/i.test(token.text) ? 'join' : 'dictionary';
      const argument = tokens[index + 2];
      if (argument?.kind !== 'string') {
        const name = nameAt(tokens, index + 2);
        return name === undefined ? [] : [{ ...name, kind, style: 'name' }];
      }
      const dot = argument.text.indexOf('.');
      return [{ kind, style: 'text', start: argument.position, end: argument.end, name: argument.text.slice(dot + 1),
        ...(dot < 0 ? {} : { database: argument.text.slice(0, dot) }) }];
    }
    if (isCall && MEMBERSHIP_FUNCTION.test(token.text) && token.text.toUpperCase() !== 'IN') {
      const name = lastArgument(tokens, index + 1);
      return name === undefined ? [] : [{ ...name, kind: 'set', style: 'name' }];
    }
    if (token.text.toUpperCase() !== 'IN') return [];
    const list = isCall ? nameAt(tokens, index + 2) : undefined;
    if (list !== undefined && isSymbol(tokens[list.next], ')')) {
      return [{ ...list, kind: 'set', style: 'list', start: tokens[index + 1]!.position, end: tokens[list.next]!.end }];
    }
    // `in(x, y)` is a function, `x IN (y, z)` is a list of values.
    const previous = tokens[index - 1];
    const isFunction = isCall && (previous === undefined || previous.kind === 'symbol' && !/^[)\]]$/.test(previous.text));
    const name = isFunction ? lastArgument(tokens, index + 1) : isCall ? undefined : nameAt(tokens, index + 1);
    return name === undefined ? [] : [{ ...name, kind: 'set', style: isFunction ? 'name' : 'list' }];
  });
}

/** The second of two arguments, if it is a name. */
function lastArgument(tokens: readonly Token[], open: number): ReturnType<typeof nameAt> {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'symbol') continue;
    if (token.text === '(' || token.text === '[') depth += 1;
    else if (token.text === ')' || token.text === ']') {
      if (--depth === 0) return undefined;
    } else if (token.text === ',' && depth === 1) {
      const name = nameAt(tokens, index + 1);
      return name !== undefined && isSymbol(tokens[name.next], ')') ? name : undefined;
    }
  }
  return undefined;
}

/** What the engine knows about the objects that expressions name. */
export interface QualificationTools {
  readonly database: string;
  isDictionary(table: TableName): Promise<boolean>;
  /** Adds the database to the tables of a query. */
  qualifyQuery(sql: string): string;
}

/** Writes the names of dictionaries and tables in an expression with their databases, as ClickHouse stores them. */
export async function qualifiedLookups(sql: string, tools: QualificationTools, isConstraint = false): Promise<string> {
  let result = '';
  let position = 0;
  for (const { kind, database = tools.database, name, start, end, style } of lookupsOf(sql)) {
    if (kind === 'dictionary' && !await tools.isDictionary({ database, name })) {
      // What a constraint looks up is only checked when rows are written.
      if (isConstraint) continue;
      throw new ClickHouseError('BAD_ARGUMENTS', `Dictionary (\`${sql.slice(start, end).replace(/^'|'$/g, '')}\`) not found.`);
    }
    const qualified = style === 'text' ? quoteText(`${database}.${name}`) : `${quoteName(database)}.${quoteName(name)}`;
    result += sql.slice(position, start) + (style === 'list' ? `(${qualified})` : qualified);
    position = end;
  }
  return result + sql.slice(position);
}

/** Qualifies the tables of the subqueries in a constraint. */
function qualifiedSubqueries(sql: string, tools: QualificationTools): string {
  if (!/\(\s*(?:SELECT|WITH)\b/i.test(sql)) return sql;
  const tokens = tokenize(sql);
  let result = '';
  let position = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const next = tokens[index + 1];
    if (!isSymbol(tokens[index], '(') || next?.kind !== 'word' || !/^(?:SELECT|WITH)$/i.test(next.text)) continue;
    let depth = 0;
    let last = index;
    for (; last < tokens.length; last += 1) {
      if (isSymbol(tokens[last], '(')) depth += 1;
      else if (isSymbol(tokens[last], ')') && --depth === 0) break;
    }
    const end = tokens[last]?.position ?? sql.length;
    result += sql.slice(position, next.position) + tools.qualifyQuery(sql.slice(next.position, end));
    position = end;
    index = last;
  }
  return result + sql.slice(position);
}

const constraintSql = async (sql: string, tools: QualificationTools) => qualifiedSubqueries(await qualifiedLookups(sql, tools, true), tools);

async function qualifiedColumn(column: ColumnDeclaration, tools: QualificationTools): Promise<ColumnDeclaration> {
  return column.defaultExpression === undefined ? column :
    { ...column, defaultExpression: await qualifiedLookups(column.defaultExpression, tools) };
}

export async function qualifiedElements(elements: TableElements, tools: QualificationTools): Promise<TableElements> {
  return {
    ...elements, columns: await Promise.all(elements.columns.map((column) => qualifiedColumn(column, tools))),
    constraints: await Promise.all(elements.constraints.map(async (constraint) =>
      ({ ...constraint, expression: await constraintSql(constraint.expression, tools) }))),
  };
}

export async function qualifiedCommands(commands: readonly AlterCommand[], tools: QualificationTools): Promise<readonly AlterCommand[]> {
  return Promise.all(commands.map(async (item): Promise<AlterCommand> => {
    if (item.group !== 'definition') return item;
    const { command } = item;
    switch (command.kind) {
      case 'ADD_COLUMN': case 'MODIFY_COLUMN':
        return { ...item, command: { ...command, column: await qualifiedColumn(command.column, tools) } };
      case 'ADD_CONSTRAINT': case 'MODIFY_CONSTRAINT':
        return { ...item, command: { ...command,
          constraint: { ...command.constraint, expression: await constraintSql(command.constraint.expression, tools) } } };
      default: return item;
    }
  }));
}

/** The expressions of a table definition that the server evaluates for rows. */
export function definitionExpressions(
  { columns, constraints = [] }: { readonly columns: readonly Pick<ColumnDefinition, 'defaultExpression'>[];
    readonly constraints?: readonly { readonly expression: string }[] },
): readonly string[] {
  return [...columns.flatMap((column) => column.defaultExpression ?? []), ...constraints.map((constraint) => constraint.expression)];
}

/** The declarations in ALTER TABLE with expressions that the server evaluates for rows. */
export function commandElements(commands: readonly AlterCommand[]): Pick<TableElements, 'columns' | 'constraints'> {
  const changes = commands.flatMap((item) => item.group === 'definition' ? item.command : []);
  return {
    columns: changes.flatMap((command) => command.kind === 'ADD_COLUMN' || command.kind === 'MODIFY_COLUMN' ? command.column : []),
    constraints: changes.flatMap((command) => command.kind === 'ADD_CONSTRAINT' || command.kind === 'MODIFY_CONSTRAINT' ? command.constraint : []),
  };
}

/** An expression whose lookups have their data, and the data that it was made with. */
export interface ResolvedExpression {
  readonly expression: Expression;
  readonly data: readonly unknown[];
  /** The first thing that could not be loaded. Rows that need it fail, but others do not. */
  readonly error?: Error;
}

const MAXIMUM_EXPRESSIONS = 10_000;

/**
 * Rows are evaluated without waiting, so the dictionaries and tables that default expressions read have to be loaded before.
 * This happens whenever the definition of the table is read. All names in stored definitions are qualified,
 * so the text of an expression identifies it.
 */
export class DefinitionLookups {
  private readonly known = new Map<string, boolean>();
  private readonly resolved = new Map<string, ResolvedExpression>();
  private readonly resolving = new AsyncLocalStorage<ReadonlySet<string>>();
  /** Changes when an expression has new data. */
  generation = 0;

  /** `resolve` gets the last result and returns it if the data is still the same. It does not fail for missing objects. */
  constructor(private readonly resolve: (sql: string, last: ResolvedExpression | undefined) => Promise<ResolvedExpression>) {}

  has(sql: string): boolean {
    let known = this.known.get(sql);
    if (known === undefined) {
      if (this.known.size >= MAXIMUM_EXPRESSIONS) this.known.clear();
      known = lookupsOf(sql).some((lookup) => lookup.database !== undefined);
      this.known.set(sql, known);
    }
    return known;
  }

  /** Loads the data of the lookups in the definition of a table. Returns nothing if there are none. */
  load(metadata: TableMetadata): Promise<void> | undefined {
    const { columns, description, ttlRules = [] } = metadata;
    const expressions = [...definitionExpressions({ columns, constraints: description?.constraints ?? [] }), ...ttlRules.flatMap((rule) => rule.condition ?? [])]
      .filter((sql) => this.has(sql));
    return expressions.length === 0 ? undefined : this.loadExpressions(expressions);
  }

  async loadExpressions(expressions: readonly string[]): Promise<void> {
    const active = this.resolving.getStore() ?? new Set<string>();
    for (const sql of new Set(expressions)) {
      // The source of a dictionary can read a table with this expression.
      if (!this.has(sql) || active.has(sql)) continue;
      const last = this.resolved.get(sql);
      const next = await this.resolving.run(new Set([...active, sql]), () => this.resolve(sql, last));
      if (next === last) continue;
      if (last === undefined && this.resolved.size >= MAXIMUM_EXPRESSIONS) this.resolved.delete(this.resolved.keys().next().value!);
      this.resolved.set(sql, next);
      this.generation += 1;
    }
  }

  /** Fails if something that a new expression looks up does not exist. */
  check(sql: string): void {
    const error = this.resolved.get(sql)?.error;
    if (error !== undefined) throw error;
  }

  /** The expression with its data, or nothing if it has no lookups. */
  expression(sql: string): Expression | undefined {
    if (!this.has(sql)) return undefined;
    const resolved = this.resolved.get(sql);
    if (resolved === undefined) throw new ClickHouseError('BAD_ARGUMENTS', `This expression cannot look up dictionaries or tables: ${sql}`);
    return resolved.expression;
  }
}
