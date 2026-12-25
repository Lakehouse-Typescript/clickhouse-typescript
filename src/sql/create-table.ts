import { ClickHouseError } from '../error-definitions.js';
import type { TableConstraint, TableProjection, TableSetting, TableTtl } from '../storage/table-description.js';
import type { ColumnDefaultKind, DataType, TableEngine } from '../storage/types.js';
import type { Expression, QuerySetting, SelectStatement } from './ast.js';
import { compileCodecs, parseCodecs, type CodecCall } from './codecs.js';
import { quoteName, quoteText } from './definition-text.js';
import type { QualifiedName, StatementCursor } from './statement-cursor.js';
import { catalogRows } from './system-catalog.js';
import { parseTableSettings, splitQuerySettings } from './table-settings.js';
import { parseTtlGroup } from './ttl-groups.js';

export interface SqlExpression {
  readonly expression: Expression;
  readonly sql: string;
}

/** A column as a statement declares it. */
export interface ColumnDeclaration {
  readonly name: string;
  /** Absent if the type follows from the default expression. */
  readonly type?: DataType;
  /** The columns of a Nested type. */
  readonly nested?: readonly { readonly name: string; readonly type: DataType }[];
  readonly defaultKind?: ColumnDefaultKind;
  readonly ephemeral?: true;
  readonly defaultExpression?: string;
  readonly codecs?: readonly CodecCall[];
  readonly comment?: string;
  readonly ttl?: string;
  readonly statistics?: readonly string[];
  readonly settings?: readonly TableSetting[];
  readonly primaryKey?: true;
  /** Words of MySQL that mean nothing here. Settings decide whether they are errors. */
  readonly collated?: true;
  readonly autoIncrement?: true;
}

export interface IndexDeclaration {
  readonly name: string;
  readonly key: SqlExpression;
  readonly type: string;
  readonly arguments: readonly SqlExpression[];
  readonly granularity?: number;
}

export interface TableElements {
  readonly columns: readonly ColumnDeclaration[];
  readonly indexes: readonly IndexDeclaration[];
  readonly constraints: readonly TableConstraint[];
  readonly projections: readonly TableProjection[];
  readonly primaryKey?: string;
}

export interface EngineDeclaration {
  readonly name: TableEngine;
  readonly arguments: readonly SqlExpression[];
}

/** The engine and the clauses after it. The keys are SQL. */
export interface StorageDeclaration {
  readonly engine?: EngineDeclaration;
  readonly partitionBy?: string;
  readonly primaryKey?: string;
  readonly orderBy?: string;
  readonly sampleBy?: string;
  readonly ttl?: readonly TableTtl[];
  readonly settings?: readonly TableSetting[];
}

export interface CreateTableStatement {
  readonly kind: 'createTable';
  readonly database?: string;
  readonly name: string;
  readonly ifNotExists: boolean;
  readonly temporary?: boolean;
  readonly orReplace?: boolean;
  /** REPLACE TABLE: the table has to exist. */
  readonly mustExist?: true;
  readonly uuid?: string;
  readonly onClusterName?: string;
  readonly clusterDefinitionSql?: string;
  readonly elements?: TableElements;
  readonly asTable?: QualifiedName;
  readonly clone?: true;
  readonly asFunction?: string;
  readonly asSelect?: SelectStatement;
  /** CREATE TABLE ... EMPTY AS SELECT creates only the columns. */
  readonly empty?: true;
  readonly storage: StorageDeclaration;
  readonly comment?: string;
}

const TABLE_ENGINES: readonly TableEngine[] = [
  'MergeTree', 'ReplacingMergeTree', 'SummingMergeTree', 'CollapsingMergeTree', 'VersionedCollapsingMergeTree', 'CoalescingMergeTree',
  'AggregatingMergeTree', 'ReplicatedMergeTree', 'Join', 'Set', 'Distributed', 'Merge', 'Null', 'Alias', 'GenerateRandom', 'Memory',
  'Log', 'TinyLog', 'StripeLog', 'Buffer',
];

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Reads a statement from the name of the table on. `prefix` is what the words before it say. */
export function parseCreateTable(
  cursor: StatementCursor, prefix: Pick<CreateTableStatement, 'ifNotExists' | 'temporary' | 'orReplace' | 'mustExist'>,
): CreateTableStatement & { readonly querySettings?: readonly QuerySetting[] } {
  const target = cursor.qualifiedName();
  if (prefix.temporary === true && target.database !== undefined) {
    throw new ClickHouseError('BAD_DATABASE_FOR_TEMPORARY_TABLE', 'Temporary objects (tables/views) cannot be inside a database. ' +
      'You should not specify a database for a temporary objects.');
  }
  const uuid = parseUuid(cursor);
  const onClusterName = parseCluster(cursor);
  if (prefix.temporary === true && onClusterName !== undefined) throw cursor.error('Temporary tables cannot use ON CLUSTER');
  const definitionStart = cursor.peek().position;
  const elements = cursor.symbol('(') ? parseTableElements(cursor) : undefined;
  let clone = false;
  let asTable: QualifiedName | undefined;
  let asFunction: string | undefined;
  if (cursor.word('CLONE')) {
    clone = true;
    cursor.expectWord('AS');
    asTable = cursor.qualifiedName();
  } else if (isAsSource(cursor)) {
    cursor.expectWord('AS');
    const start = cursor.peek().position;
    const name = cursor.qualifiedName();
    if (cursor.peek().kind === 'symbol' && cursor.peek().text === '(') {
      skipParentheses(cursor);
      asFunction = cursor.text(start);
    } else if (elements !== undefined) throw cursor.error('Expected a table function');
    else asTable = name;
  }
  const { storage, querySettings } = parseStorage(cursor);
  let comment = parseComment(cursor);
  const empty = cursor.word('EMPTY');
  let asSelect: SelectStatement | undefined;
  if (elements === undefined && asTable === undefined && asFunction === undefined && !empty && isAsSource(cursor)) {
    cursor.expectWord('AS');
    asTable = cursor.qualifiedName();
  } else if (asTable === undefined && asFunction === undefined && cursor.word('AS')) asSelect = cursor.select();
  else if (empty) throw cursor.error('Expected AS SELECT after EMPTY');
  comment ??= parseComment(cursor);
  if (elements === undefined && asTable === undefined && asFunction === undefined && asSelect === undefined &&
      storage.engine?.name !== 'Merge' && storage.engine?.name !== 'Alias' && storage.engine?.name !== 'Buffer' &&
      storage.engine?.name !== 'Distributed') {
    throw new ClickHouseError('INCORRECT_QUERY',
      'Incorrect CREATE query: required list of column descriptions or AS section or SELECT.');
  }
  return {
    kind: 'createTable', ...target, ...prefix,
    ...(uuid === undefined ? {} : { uuid }),
    ...(onClusterName === undefined ? {} : { onClusterName, clusterDefinitionSql: cursor.text(definitionStart) }),
    ...(elements === undefined ? {} : { elements }),
    ...(asTable === undefined ? {} : { asTable }),
    ...(clone ? { clone } : {}),
    ...(asFunction === undefined ? {} : { asFunction }),
    ...(asSelect === undefined ? {} : { asSelect }),
    ...(empty ? { empty } : {}),
    storage,
    ...(comment === undefined ? {} : { comment }),
    ...(querySettings.length === 0 ? {} : { querySettings }),
  };
}

export function parseUuid(cursor: StatementCursor): string | undefined {
  if (!cursor.word('UUID')) return undefined;
  const text = cursor.string();
  if (!UUID.test(text)) throw new ClickHouseError('CANNOT_PARSE_UUID', `Cannot parse uuid ${text}.`);
  return text.toLowerCase();
}

export function parseCluster(cursor: StatementCursor): string | undefined {
  if (!cursor.words('ON', 'CLUSTER')) return undefined;
  return cursor.peek().kind === 'string' ? cursor.string() : cursor.identifier();
}

export function parseComment(cursor: StatementCursor): string | undefined {
  return cursor.word('COMMENT') ? cursor.string() : undefined;
}

/** Whether AS is followed by a table or a table function and not by a query. */
function isAsSource(cursor: StatementCursor): boolean {
  const mark = cursor.mark();
  const found = cursor.word('AS') && cursor.peek().kind !== 'symbol' &&
    !['SELECT', 'WITH'].some((word) => cursor.peek().kind === 'word' && cursor.peek().text.toUpperCase() === word);
  cursor.reset(mark);
  return found;
}

function skipParentheses(cursor: StatementCursor): void {
  let depth = 0;
  do {
    const token = cursor.peek();
    if (token.kind === 'eof') throw cursor.error('Expected ")"');
    if (token.kind === 'symbol' && token.text === '(') depth += 1;
    if (token.kind === 'symbol' && token.text === ')') depth -= 1;
    cursor.reset(cursor.mark() + 1);
  } while (depth > 0);
}

/** Reads the list of columns, indexes, constraints and projections after its opening parenthesis. */
export function parseTableElements(cursor: StatementCursor): TableElements {
  const columns: ColumnDeclaration[] = [];
  const indexes: IndexDeclaration[] = [];
  const constraints: TableConstraint[] = [];
  const projections: TableProjection[] = [];
  let primaryKey: string | undefined;
  do {
    // The last element can have a comma after it.
    if ((columns.length > 0 || indexes.length > 0) && cursor.peek().kind === 'symbol' && cursor.peek().text === ')') break;
    const isElement = (...words: readonly string[]): boolean => {
      const mark = cursor.mark();
      // `index Int8` is a column with the name `index`.
      if (cursor.words(...words) && (words.length > 1 || startsElement(cursor, words[0]!))) return true;
      cursor.reset(mark);
      return false;
    };
    if (isElement('INDEX')) indexes.push(parseIndexDeclaration(cursor));
    else if (isElement('CONSTRAINT')) constraints.push(parseConstraint(cursor));
    else if (isElement('PROJECTION')) projections.push(parseProjection(cursor));
    else if (isElement('PRIMARY', 'KEY')) {
      if (primaryKey !== undefined) throw new ClickHouseError('BAD_ARGUMENTS', 'Multiple primary keys are not allowed.');
      primaryKey = parseKey(cursor);
    } else if (isElement('FOREIGN', 'KEY')) {
      skipParentheses(cursor);
      cursor.expectWord('REFERENCES');
      cursor.qualifiedName();
      skipParentheses(cursor);
      while (cursor.word('ON')) {
        if (!cursor.word('DELETE')) cursor.expectWord('UPDATE');
        if (!cursor.words('SET', 'NULL') && !cursor.words('SET', 'DEFAULT') && !cursor.words('NO', 'ACTION') && !cursor.word('CASCADE')) {
          cursor.expectWord('RESTRICT');
        }
      }
    } else columns.push(parseColumnDeclaration(cursor));
  } while (cursor.symbol(','));
  cursor.expectSymbol(')');
  return { columns, indexes, constraints, projections, ...(primaryKey === undefined ? {} : { primaryKey }) };
}

function startsElement(cursor: StatementCursor, word: string): boolean {
  const [name, next] = [cursor.peek(), cursor.peek(1)];
  if (name.kind !== 'word' && name.kind !== 'quotedIdentifier') return false;
  if (word === 'CONSTRAINT') return next.kind === 'word' && /^(?:CHECK|ASSUME)$/i.test(next.text);
  if (word === 'PROJECTION') return next.kind === 'symbol' && next.text === '(' || next.kind === 'word' && /^INDEX$/i.test(next.text);
  return next.kind !== 'symbol' || next.text === '(';
}

const DEFAULT_KINDS: Readonly<Record<string, ColumnDefaultKind>> = {
  DEFAULT: 'DEFAULT', MATERIALIZED: 'MATERIALIZED', ALIAS: 'ALIAS', EPHEMERAL: 'ALIAS',
};

export function matchesWord(cursor: StatementCursor, ...words: readonly string[]): boolean {
  const token = cursor.peek();
  return token.kind === 'word' && words.includes(token.text.toUpperCase());
}

export function parseColumnDeclaration(cursor: StatementCursor): ColumnDeclaration {
  let name = cursor.identifier();
  while (cursor.symbol('.')) name += '.' + cursor.identifier();
  return { name, ...parseColumnProperties(cursor) };
}

/** Reads what follows the name of a column: the type and the other properties, all of which can be absent. */
export function parseColumnProperties(cursor: StatementCursor): Omit<ColumnDeclaration, 'name'> {
  const result: { -readonly [Key in keyof ColumnDeclaration]?: ColumnDeclaration[Key] } = {};
  if (!matchesWord(cursor, 'NULL', 'NOT', 'DEFAULT', 'MATERIALIZED', 'EPHEMERAL', 'ALIAS', 'AUTO_INCREMENT', 'TTL', 'PRIMARY', 'COMMENT', 'CODEC',
    'STATISTICS', 'SETTINGS', 'FIRST', 'AFTER', 'REMOVE', 'MODIFY', 'RESET')) {
    if (matchesWord(cursor, 'NESTED') && cursor.peek(1).text === '(') {
      cursor.identifier();
      cursor.expectSymbol('(');
      const nested: { name: string; type: DataType }[] = [];
      do nested.push({ name: cursor.identifier(), type: cursor.dataType() }); while (cursor.symbol(','));
      cursor.expectSymbol(')');
      result.nested = nested;
    } else result.type = cursor.dataType();
  }
  // The collation can stand after the type or after the other properties.
  const hasCollation = () => result.collated !== true && parseCollation(cursor) && (result.collated = true);
  if (result.type !== undefined) hasCollation();
  const isNull = cursor.word('NULL');
  if (isNull || cursor.words('NOT', 'NULL')) {
    if (result.type === undefined) throw cursor.error('NULL requires a data type');
    if (/^Nullable\(/.test(result.type)) {
      throw new ClickHouseError('ILLEGAL_SYNTAX_FOR_DATA_TYPE', "Can't use [NOT] NULL modifier with Nullable type");
    }
    if (isNull) result.type = `Nullable(${result.type})` as DataType;
  }
  if (result.type !== undefined) hasCollation();
  for (const [word, kind] of Object.entries(DEFAULT_KINDS)) {
    if (!cursor.word(word)) continue;
    result.defaultKind = kind;
    if (word === 'EPHEMERAL') result.ephemeral = true;
    const next = cursor.peek();
    const omitted = word === 'EPHEMERAL' && (next.kind === 'eof' || next.kind === 'symbol' && (next.text === ',' || next.text === ')') ||
      matchesWord(cursor, 'COMMENT', 'CODEC', 'TTL', 'FIRST', 'AFTER', 'SETTINGS'));
    if (!omitted) result.defaultExpression = parseSql(cursor);
    break;
  }
  if (result.defaultKind === undefined && cursor.word('AUTO_INCREMENT')) result.autoIncrement = true;
  // The comment can stand before or after the codec.
  for (let clause = 0; clause < 2; clause += 1) {
    if (result.comment === undefined && cursor.word('COMMENT')) result.comment = cursor.string();
    if (result.codecs === undefined && cursor.word('CODEC')) result.codecs = parseCodecs(cursor);
  }
  if (cursor.word('STATISTICS')) {
    cursor.expectSymbol('(');
    const statistics: string[] = [];
    do statistics.push(cursor.identifier()); while (cursor.symbol(','));
    cursor.expectSymbol(')');
    result.statistics = statistics;
  }
  if (cursor.word('TTL')) result.ttl = parseSql(cursor);
  hasCollation();
  if (cursor.words('PRIMARY', 'KEY')) result.primaryKey = true;
  if (matchesWord(cursor, 'SETTINGS') && cursor.peek(1).text === '(') {
    cursor.word('SETTINGS');
    cursor.expectSymbol('(');
    const settings = parseTableSettings(cursor);
    cursor.expectSymbol(')');
    checkColumnSettings(settings);
    result.settings = settings;
  }
  return result;
}

/** Reads a collation as MySQL names it. */
function parseCollation(cursor: StatementCursor): boolean {
  if (!cursor.word('COLLATE')) return false;
  const name = cursor.peek().text;
  if (!/^(?:binary|\w+_(?:ci|bin))$/.test(cursor.identifier())) throw cursor.error(`Expected a collation instead of ${name}`);
  return true;
}

export function checkColumnSettings(settings: readonly { readonly name: string }[]): void {
  for (const { name } of settings) {
    if (name !== 'max_compress_block_size' && name !== 'min_compress_block_size') {
      throw new ClickHouseError('UNKNOWN_SETTING',
        `Setting ${name} is unknown or not supported at column level, supported settings: max_compress_block_size, min_compress_block_size.`);
    }
  }
}

/** Reads an expression and returns its text. */
export function parseSql(cursor: StatementCursor): string {
  return parseSqlExpression(cursor).sql;
}

function parseSqlExpression(cursor: StatementCursor): SqlExpression {
  const start = cursor.peek().position;
  const expression = cursor.expression();
  return { expression, sql: cursor.text(start).trim() };
}

export function parseIndexDeclaration(cursor: StatementCursor): IndexDeclaration {
  return parseIndexBody(cursor, cursor.identifier());
}

/** Reads the definition of an index after its name. */
export function parseIndexBody(cursor: StatementCursor, name: string, inParentheses = false): IndexDeclaration {
  if (inParentheses) cursor.expectSymbol('(');
  const key = parseSqlExpression(cursor);
  if (inParentheses) cursor.expectSymbol(')');
  cursor.expectWord('TYPE');
  const type = cursor.identifier();
  const args: SqlExpression[] = [];
  if (cursor.symbol('(') && !cursor.symbol(')')) {
    do args.push(parseSqlExpression(cursor)); while (cursor.symbol(','));
    cursor.expectSymbol(')');
  }
  const granularity = cursor.word('GRANULARITY') ? cursor.number() : undefined;
  if (granularity !== undefined && (!Number.isSafeInteger(granularity) || granularity < 1)) {
    throw new ClickHouseError('BAD_ARGUMENTS', 'Index GRANULARITY must be a positive integer.');
  }
  return { name, key, type, arguments: args, ...(granularity === undefined ? {} : { granularity }) };
}

export function parseConstraint(cursor: StatementCursor): TableConstraint {
  const name = cursor.identifier();
  const assume = cursor.word('ASSUME');
  if (!assume) cursor.expectWord('CHECK');
  return { name, kind: assume ? 'ASSUME' : 'CHECK', expression: parseSql(cursor) };
}

export function parseProjection(cursor: StatementCursor): TableProjection {
  const name = cursor.identifier();
  if (cursor.word('INDEX')) throw new ClickHouseError('NOT_IMPLEMENTED', 'Projections of the kind INDEX are not supported');
  cursor.expectSymbol('(');
  const start = cursor.peek().position;
  cursor.select();
  const query = cursor.text(start).trim();
  cursor.expectSymbol(')');
  let settings: readonly TableSetting[] | undefined;
  if (cursor.words('WITH', 'SETTINGS')) {
    cursor.expectSymbol('(');
    settings = parseTableSettings(cursor);
    cursor.expectSymbol(')');
  }
  return { name, query, ...(settings === undefined ? {} : { settings }) };
}

/** Reads a key: an expression, or a list in parentheses whose elements can have a direction. */
export function parseKey(cursor: StatementCursor): string {
  const start = cursor.peek().position;
  const mark = cursor.mark();
  const isTuple = matchesWord(cursor, 'TUPLE') && cursor.peek(1).text === '(';
  if (isTuple) cursor.identifier();
  if (cursor.peek().kind === 'symbol' && cursor.peek().text === '(') {
    skipParentheses(cursor);
    const next = cursor.peek();
    const ends = next.kind === 'eof' || next.kind === 'symbol' && (next.text === ',' || next.text === ')') || matchesWord(cursor, 'PARTITION',
      'PRIMARY', 'ORDER', 'UNIQUE', 'SAMPLE', 'TTL', 'SETTINGS', 'EMPTY', 'CLONE', 'DEFINER', 'SQL', 'COMMENT', 'AS', 'POPULATE', 'FORMAT', 'INTO',
      'ENGINE');
    if (ends) return cursor.text(start).trim();
  }
  cursor.reset(mark);
  cursor.expression();
  if (!cursor.word('DESCENDING') && !cursor.word('DESC') && !cursor.word('ASCENDING')) cursor.word('ASC');
  return cursor.text(start).trim();
}

/** Reads the engine and its clauses, which can stand in any order. The settings of the query are returned separately. */
export function parseStorage(cursor: StatementCursor): { storage: StorageDeclaration; querySettings: readonly QuerySetting[] } {
  const result: { -readonly [Key in keyof StorageDeclaration]?: StorageDeclaration[Key] } = {};
  const clause = <Key extends keyof StorageDeclaration>(key: Key, words: readonly string[], read: () => NonNullable<StorageDeclaration[Key]>) => {
    if (result[key] !== undefined || !cursor.words(...words)) return false;
    result[key] = read();
    return true;
  };
  clause('engine', ['ENGINE'], () => parseEngine(cursor));
  const clauses = () => clause('partitionBy', ['PARTITION', 'BY'], () => parseKey(cursor)) ||
    clause('primaryKey', ['PRIMARY', 'KEY'], () => parseKey(cursor)) || clause('orderBy', ['ORDER', 'BY'], () => parseKey(cursor)) ||
    clause('sampleBy', ['SAMPLE', 'BY'], () => parseKey(cursor)) || clause('ttl', ['TTL'], () => parseTableTtl(cursor)) ||
    clause('engine', ['ENGINE'], () => parseEngine(cursor));
  while (clauses());
  if (matchesWord(cursor, 'UNIQUE')) throw new ClickHouseError('NOT_IMPLEMENTED', 'UNIQUE KEY is not supported');
  if (clause('settings', ['SETTINGS'], () => parseTableSettings(cursor))) {
    const { table, query } = splitQuerySettings(result.engine?.name ?? 'MergeTree', result.settings!);
    if (table.length === 0) delete result.settings;
    else result.settings = table;
    return { storage: result, querySettings: query };
  }
  return { storage: result, querySettings: [] };
}

function parseEngine(cursor: StatementCursor): EngineDeclaration {
  cursor.operator('=');
  const name = cursor.identifier();
  const args: SqlExpression[] = [];
  if (cursor.symbol('(') && !cursor.symbol(')')) {
    do args.push(parseSqlExpression(cursor)); while (cursor.symbol(','));
    cursor.expectSymbol(')');
  }
  return { name: tableEngine(name), arguments: args };
}

function tableEngine(name: string): TableEngine {
  const engine = TABLE_ENGINES.find((known) => known === name);
  if (engine !== undefined) return engine;
  if (name === 'View' || name === 'MaterializedView' || name === 'LiveView' || name === 'WindowView') {
    throw new ClickHouseError('INCORRECT_QUERY', `Direct creation of tables with ENGINE ${name} is not supported, use CREATE ` +
      `${name === 'MaterializedView' ? 'MATERIALIZED VIEW' : name === 'View' ? 'VIEW' : name.replace('View', ' VIEW').toUpperCase()} statement.`);
  }
  const names = catalogRows('table_engines').map((row) => String(row.name));
  if (names.includes(name)) throw new ClickHouseError('NOT_IMPLEMENTED', `The table engine ${name} is not supported`);
  const similar = names.filter((known) => known.toLowerCase() === name.toLowerCase());
  throw new ClickHouseError('UNKNOWN_STORAGE', `Unknown table engine ${name}.` +
    (similar.length === 0 ? '' : ` Maybe you meant: [${similar.map((known) => `'${known}'`).join(',')}].`));
}

/** Reads the rules after the word TTL. */
export function parseTableTtl(cursor: StatementCursor): readonly TableTtl[] {
  const rules: TableTtl[] = [];
  do {
    const expression = parseSql(cursor);
    let action: string | undefined;
    let isDelete = true;
    if (cursor.word('TO')) {
      const kind = cursor.word('DISK') ? 'disk' : 'volume';
      if (kind === 'volume') cursor.expectWord('VOLUME');
      const ifExists = cursor.words('IF', 'EXISTS');
      const name = cursor.string();
      if (name !== 'default' && !ifExists) {
        throw new ClickHouseError('BAD_TTL_EXPRESSION', `No such ${kind} \`${name}\` for given storage policy`);
      }
      action = `TO ${kind.toUpperCase()} ${ifExists ? 'IF EXISTS ' : ''}${quoteText(name)}`;
      isDelete = false;
    } else if (cursor.words('GROUP', 'BY')) {
      rules.push({ expression, ...parseTtlGroup(cursor) });
      continue;
    } else if (cursor.word('RECOMPRESS')) {
      cursor.expectWord('CODEC');
      action = `RECOMPRESS CODEC(${compileCodecs(parseCodecs(cursor), undefined).text})`;
      isDelete = false;
    } else cursor.word('DELETE');
    const condition = isDelete && cursor.word('WHERE') ? parseSql(cursor) : undefined;
    rules.push({ expression, ...(action === undefined ? {} : { action }), ...(condition === undefined ? {} : { condition }) });
  } while (cursor.symbol(','));
  return rules;
}

/** The names of keys as SQL. */
export function columnsKey(names: readonly string[]): string {
  return `(${names.map(quoteName).join(', ')})`;
}
