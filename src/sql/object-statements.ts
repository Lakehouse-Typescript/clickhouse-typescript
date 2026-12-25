import { ClickHouseError } from '../error-definitions.js';
import type { AccessPrivilege } from '../storage/access-control.js';
import { type AlterTableStatement, parsePartition, type PartitionReference } from './alter-commands.js';
import { parseCluster, parseIndexBody, parseUuid } from './create-table.js';
import { forceQuoteName, quoteText } from './definition-text.js';
import type { QualifiedName, StatementCursor } from './statement-cursor.js';

/** What a statement says that a table is. */
export type ObjectKind = 'TABLE' | 'VIEW' | 'DICTIONARY';

interface OnCluster {
  readonly clusterName?: string;
}

export interface DropStatement extends OnCluster {
  readonly kind: 'dropTable';
  readonly object?: 'VIEW' | 'DICTIONARY';
  readonly targets: readonly QualifiedName[];
  readonly ifExists: boolean;
  readonly ifEmpty: boolean;
  readonly temporary?: boolean;
  readonly sync: boolean;
}

export interface DetachStatement extends OnCluster, QualifiedName {
  readonly kind: 'detachTable';
  readonly object: ObjectKind;
  readonly ifExists: boolean;
  readonly temporary?: true;
  readonly permanently: boolean;
}

export interface AttachStatement extends OnCluster, QualifiedName {
  readonly kind: 'attachTable';
  readonly object: 'TABLE' | 'DICTIONARY';
  readonly ifNotExists: boolean;
}

export interface UndropStatement extends OnCluster, QualifiedName {
  readonly kind: 'undropTable';
  readonly uuid?: string;
}

export interface RenameStatement extends OnCluster {
  readonly kind: 'renameTable';
  readonly object: 'TABLE' | 'DICTIONARY';
  /** EXCHANGE TABLES gives both tables of a pair the name of the other one. */
  readonly exchange: boolean;
  readonly pairs: readonly { readonly from: QualifiedName; readonly to: QualifiedName; readonly ifExists?: true }[];
}

export interface RenameDatabaseStatement extends OnCluster {
  readonly kind: 'renameDatabase';
  readonly name: string;
  readonly newName: string;
  readonly ifExists: boolean;
}

export interface MoveDatabaseStatement extends OnCluster {
  readonly kind: 'detachDatabase' | 'attachDatabase';
  readonly name: string;
  /** IF EXISTS of DETACH and IF NOT EXISTS of ATTACH. */
  readonly tolerant: boolean;
}

export interface TruncateStatement extends OnCluster, QualifiedName {
  readonly kind: 'truncateTable';
  readonly object?: 'VIEW' | 'DICTIONARY';
  readonly ifExists: boolean;
  readonly temporary?: boolean;
  readonly sync: boolean;
}

export interface TruncateDatabaseStatement extends OnCluster {
  readonly kind: 'truncateDatabase';
  readonly database: string;
  readonly ifExists: boolean;
  /** TRUNCATE DATABASE drops the tables, TRUNCATE ALL TABLES FROM only empties them. */
  readonly drop: boolean;
  readonly like?: { readonly pattern: string; readonly not: boolean; readonly ignoreCase: boolean };
}

/** A column or a set of columns in OPTIMIZE ... DEDUPLICATE BY. */
export type DeduplicationColumns =
  | { readonly column: string }
  | { readonly matching?: string; readonly except: readonly string[]; readonly exceptMatching?: string };

export interface OptimizeStatement extends OnCluster, QualifiedName {
  readonly kind: 'optimizeTable';
  readonly partition?: PartitionReference;
  readonly final?: true;
  readonly deduplicate?: true;
  readonly deduplicateBy?: readonly DeduplicationColumns[];
  readonly cleanup?: true;
  /** The text after the name and the cluster. */
  readonly optionsSql: string;
}

export interface CheckStatement extends QualifiedName {
  readonly kind: 'checkTable';
  readonly partition?: PartitionReference;
  readonly part?: string;
}

export type ObjectStatement = DropStatement | DetachStatement | AttachStatement | UndropStatement | RenameStatement | RenameDatabaseStatement |
  MoveDatabaseStatement | TruncateStatement | TruncateDatabaseStatement | OptimizeStatement | CheckStatement;

const ifExists = (cursor: StatementCursor) => cursor.words('IF', 'EXISTS');
const ifNotExists = (cursor: StatementCursor) => cursor.words('IF', 'NOT', 'EXISTS');

function onCluster(cursor: StatementCursor): OnCluster {
  const clusterName = parseCluster(cursor);
  return clusterName === undefined ? {} : { clusterName };
}

function parseSync(cursor: StatementCursor): boolean {
  return cursor.word('SYNC') || cursor.words('NO', 'DELAY');
}

/** Reads a statement after `DROP`, for all objects that are stored like tables. */
export function parseDropObject(cursor: StatementCursor): DropStatement {
  const temporary = cursor.word('TEMPORARY');
  const object = cursor.word('VIEW') ? 'VIEW' : cursor.word('DICTIONARY') ? 'DICTIONARY' : undefined;
  if (object === undefined) cursor.expectWord('TABLE');
  const tolerant = ifExists(cursor);
  const ifEmpty = cursor.words('IF', 'EMPTY');
  const targets = [cursor.qualifiedName()];
  while (cursor.symbol(',')) targets.push(cursor.qualifiedName());
  const cluster = onCluster(cursor);
  if (temporary && cluster.clusterName !== undefined) throw cursor.error('Temporary tables cannot use ON CLUSTER');
  return {
    kind: 'dropTable', targets, ifExists: tolerant, ifEmpty, ...cluster, sync: parseSync(cursor),
    ...(object === undefined ? {} : { object }), ...(temporary ? { temporary } : {}),
  };
}

export function parseDetach(cursor: StatementCursor): DetachStatement | MoveDatabaseStatement {
  if (cursor.word('DATABASE')) {
    const tolerant = ifExists(cursor);
    const name = cursor.identifier();
    const cluster = onCluster(cursor);
    if (cursor.word('PERMANENTLY')) throw new ClickHouseError('NOT_IMPLEMENTED', 'DETACH PERMANENTLY is not implemented for databases.');
    parseSync(cursor);
    return { kind: 'detachDatabase', name, tolerant, ...cluster };
  }
  const temporary = cursor.word('TEMPORARY');
  const object = cursor.word('VIEW') ? 'VIEW' : cursor.word('DICTIONARY') ? 'DICTIONARY' : 'TABLE';
  if (object === 'TABLE') cursor.expectWord('TABLE');
  const tolerant = ifExists(cursor);
  const target = cursor.qualifiedName();
  if (cursor.symbol(',')) throw new ClickHouseError('SYNTAX_ERROR', 'Only Support DROP multiple tables currently.');
  const cluster = onCluster(cursor);
  const permanently = cursor.word('PERMANENTLY');
  parseSync(cursor);
  return { kind: 'detachTable', object, ...target, ifExists: tolerant, permanently, ...cluster, ...(temporary ? { temporary } : {}) };
}

/** Reads a statement after `ATTACH`. A definition after the name is accepted only by servers that keep the data elsewhere. */
export function parseAttach(cursor: StatementCursor): AttachStatement | MoveDatabaseStatement {
  if (cursor.word('DATABASE')) {
    const tolerant = ifNotExists(cursor);
    const name = cursor.identifier();
    const cluster = onCluster(cursor);
    if (cursor.word('ENGINE')) {
      cursor.operator('=');
      if (cursor.identifier() !== 'Atomic') {
        throw new ClickHouseError('NOT_IMPLEMENTED', 'ATTACH DATABASE works only for detached databases of the engine Atomic');
      }
    }
    return { kind: 'attachDatabase', name, tolerant, ...cluster };
  }
  if (cursor.word('MATERIALIZED') || cursor.word('VIEW')) {
    throw cursor.error('ATTACH VIEW needs the definition of the view, use ATTACH TABLE to attach a detached view');
  }
  const object = cursor.word('DICTIONARY') ? 'DICTIONARY' : 'TABLE';
  if (object === 'TABLE') cursor.expectWord('TABLE');
  const tolerant = ifNotExists(cursor);
  const target = cursor.qualifiedName();
  const { name } = target;
  if (cursor.word('UUID') || cursor.word('FROM')) {
    throw new ClickHouseError('NOT_IMPLEMENTED', 'ATTACH TABLE with a UUID or a path is not supported');
  }
  const cluster = onCluster(cursor);
  const next = cursor.peek();
  if (object === 'TABLE' && (next.text === '(' || next.kind === 'word' && ['ENGINE', 'AS', 'ORDER', 'PARTITION'].includes(next.text.toUpperCase()))) {
    throw new ClickHouseError('INCORRECT_QUERY',
      'Incorrect ATTACH TABLE query for Atomic database engine. Use one of the following queries instead:\n' +
      `1. ATTACH TABLE ${name};\n2. CREATE TABLE ${name} <table definition>;\n` +
      `3. ATTACH TABLE ${name} FROM '/path/to/data/' <table definition>;\n4. ATTACH TABLE ${name} UUID '<uuid>' <table definition>;.`);
  }
  return { kind: 'attachTable', object, ...target, ifNotExists: tolerant, ...cluster };
}

export function parseUndrop(cursor: StatementCursor): UndropStatement {
  cursor.expectWord('TABLE');
  const target = cursor.qualifiedName();
  const uuid = parseUuid(cursor);
  return { kind: 'undropTable', ...target, ...(uuid === undefined ? {} : { uuid }), ...onCluster(cursor) };
}

export function parseRename(cursor: StatementCursor): RenameStatement | RenameDatabaseStatement {
  if (cursor.word('DATABASE')) {
    const tolerant = ifExists(cursor);
    const name = cursor.identifier();
    cursor.expectWord('TO');
    return { kind: 'renameDatabase', name, newName: cursor.identifier(), ifExists: tolerant, ...onCluster(cursor) };
  }
  const object = cursor.word('DICTIONARY') ? 'DICTIONARY' : 'TABLE';
  if (object === 'TABLE') cursor.word('TABLE');
  return { kind: 'renameTable', object, exchange: false, pairs: parsePairs(cursor, 'TO'), ...onCluster(cursor) };
}

export function parseExchange(cursor: StatementCursor): RenameStatement {
  const object = cursor.word('DICTIONARIES') ? 'DICTIONARY' : 'TABLE';
  if (object === 'TABLE') cursor.expectWord('TABLES');
  return { kind: 'renameTable', object, exchange: true, pairs: parsePairs(cursor, 'AND'), ...onCluster(cursor) };
}

function parsePairs(cursor: StatementCursor, separator: 'TO' | 'AND'): RenameStatement['pairs'] {
  const pairs = [];
  do {
    const tolerant = separator === 'TO' && ifExists(cursor);
    const from = cursor.qualifiedName();
    cursor.expectWord(separator);
    pairs.push({ from, to: cursor.qualifiedName(), ...(tolerant ? { ifExists: tolerant } : {}) });
  } while (cursor.symbol(','));
  return pairs;
}

export function parseTruncate(cursor: StatementCursor): TruncateStatement | TruncateDatabaseStatement {
  if (cursor.word('DATABASE')) {
    const tolerant = ifExists(cursor);
    const database = cursor.identifier();
    const cluster = onCluster(cursor);
    parseSync(cursor);
    return { kind: 'truncateDatabase', database, ifExists: tolerant, drop: true, ...cluster };
  }
  if (cursor.words('ALL', 'TABLES') || cursor.peek().text.toUpperCase() === 'TABLES' && cursor.peek(1).text.toUpperCase() === 'FROM') {
    cursor.word('TABLES');
    cursor.expectWord('FROM');
    return parseTruncateAll(cursor);
  }
  const temporary = cursor.word('TEMPORARY');
  let object: 'VIEW' | 'DICTIONARY' | undefined;
  if (!cursor.word('TABLE') && ['word', 'quotedIdentifier'].includes(cursor.peek(1).kind)) {
    object = cursor.word('VIEW') ? 'VIEW' : cursor.word('DICTIONARY') ? 'DICTIONARY' : undefined;
  }
  const tolerant = ifExists(cursor);
  const target = cursor.qualifiedName();
  if (cursor.symbol(',')) throw new ClickHouseError('SYNTAX_ERROR', 'Only Support DROP multiple tables currently.');
  const cluster = onCluster(cursor);
  if (temporary && cluster.clusterName !== undefined) throw cursor.error('Temporary tables cannot use ON CLUSTER');
  return { kind: 'truncateTable', ...target, ifExists: tolerant, ...cluster, sync: parseSync(cursor),
    ...(object === undefined ? {} : { object }), ...(temporary ? { temporary } : {}) };
}

function parseTruncateAll(cursor: StatementCursor): TruncateDatabaseStatement {
  const tolerant = ifExists(cursor);
  const database = cursor.identifier();
  const not = cursor.word('NOT');
  const ignoreCase = cursor.word('ILIKE');
  const like = ignoreCase || cursor.word('LIKE') ? { pattern: cursor.string(), not, ignoreCase } : undefined;
  if (not && like === undefined) throw cursor.error('Expected LIKE or ILIKE after NOT');
  const cluster = onCluster(cursor);
  parseSync(cursor);
  return { kind: 'truncateDatabase', database, ifExists: tolerant, drop: false, ...(like === undefined ? {} : { like }), ...cluster };
}

export function parseOptimize(cursor: StatementCursor): OptimizeStatement {
  cursor.expectWord('TABLE');
  const target = cursor.qualifiedName();
  const cluster = onCluster(cursor);
  const start = cursor.peek().position;
  const partition = cursor.peek().text.toUpperCase() === 'PARTITION' ? parsePartition(cursor) : undefined;
  if (cursor.words('DRY', 'RUN')) throw new ClickHouseError('NOT_IMPLEMENTED', 'OPTIMIZE ... DRY RUN is not supported');
  const final = cursor.word('FINAL') || cursor.word('FORCE');
  const deduplicate = cursor.word('DEDUPLICATE');
  const cleanup = cursor.word('CLEANUP');
  const by: DeduplicationColumns[] = [];
  if (deduplicate && !cleanup && cursor.word('BY')) do by.push(parseDeduplicationColumns(cursor)); while (cursor.symbol(','));
  return {
    kind: 'optimizeTable', ...target, ...cluster,
    ...(partition === undefined ? {} : { partition }), ...(final ? { final } : {}), ...(cleanup ? { cleanup } : {}),
    ...(deduplicate ? { deduplicate } : {}), ...(by.length === 0 ? {} : { deduplicateBy: by }), optionsSql: cursor.text(start),
  };
}

function parseDeduplicationColumns(cursor: StatementCursor): DeduplicationColumns {
  let matching: string | undefined;
  if (cursor.peek().text.toUpperCase() === 'COLUMNS' && cursor.peek(1).text === '(') {
    cursor.expectWord('COLUMNS');
    cursor.expectSymbol('(');
    matching = cursor.string();
    cursor.expectSymbol(')');
  } else if (!cursor.operator('*')) return { column: cursor.identifier() };
  const except: string[] = [];
  let exceptMatching: string | undefined;
  if (cursor.word('EXCEPT')) {
    const inParentheses = cursor.symbol('(');
    if (cursor.peek().kind === 'string') exceptMatching = cursor.string();
    else do except.push(cursor.identifier()); while (inParentheses && cursor.symbol(','));
    if (inParentheses) cursor.expectSymbol(')');
  }
  return { except, ...(matching === undefined ? {} : { matching }), ...(exceptMatching === undefined ? {} : { exceptMatching }) };
}

export function parseCheck(cursor: StatementCursor): CheckStatement {
  for (const other of ['ALL', 'DATABASE', 'GRANT']) {
    if (cursor.word(other)) throw new ClickHouseError('NOT_IMPLEMENTED', `CHECK ${other === 'ALL' ? 'ALL TABLES' : other} is not supported`);
  }
  cursor.expectWord('TABLE');
  const target = cursor.qualifiedName();
  if (cursor.word('PART')) return { kind: 'checkTable', ...target, part: cursor.string() };
  const partition = cursor.peek().text.toUpperCase() === 'PARTITION' ? parsePartition(cursor) : undefined;
  return { kind: 'checkTable', ...target, ...(partition === undefined ? {} : { partition }) };
}

/** Reads a statement after `CREATE [UNIQUE] INDEX` as the ALTER TABLE that does the same. */
export function parseCreateIndex(cursor: StatementCursor, unique: boolean): AlterTableStatement {
  const tolerant = ifNotExists(cursor);
  const name = cursor.identifier();
  cursor.expectWord('ON');
  const target = cursor.qualifiedName();
  const onClusterName = parseCluster(cursor);
  const start = cursor.peek().position;
  if (unique) throw new ClickHouseError('NOT_IMPLEMENTED', 'CREATE UNIQUE INDEX is not supported.');
  const key = cursor.mark();
  // Parentheses around one expression do not belong to it.
  const inParentheses = cursor.symbol('(');
  if (inParentheses) cursor.expression();
  const isSingle = inParentheses && cursor.peek().text === ')' && cursor.peek(1).text.toUpperCase() === 'TYPE';
  cursor.reset(key);
  cursor.expression();
  if (cursor.peek().text.toUpperCase() !== 'TYPE') {
    throw new ClickHouseError('INCORRECT_QUERY',
      'CREATE INDEX without TYPE is forbidden. SET allow_create_index_without_type=1 to ignore this statements.');
  }
  cursor.reset(key);
  const index = parseIndexBody(cursor, name, isSingle);
  return {
    kind: 'alterTable', ...target, ...(onClusterName === undefined ? {} : { onClusterName }),
    commands: [{ group: 'definition', command: { kind: 'ADD_INDEX', ifNotExists: tolerant, index } }],
    commandsSql: `ADD INDEX${tolerant ? ' IF NOT EXISTS' : ''} ${forceQuoteName(name)} ${cursor.text(start)}`,
  };
}

/** Reads a statement after `DROP INDEX`. */
export function parseDropIndex(cursor: StatementCursor): AlterTableStatement {
  const tolerant = ifExists(cursor);
  const name = cursor.identifier();
  cursor.expectWord('ON');
  const target = cursor.qualifiedName();
  const onClusterName = parseCluster(cursor);
  return {
    kind: 'alterTable', ...target, ...(onClusterName === undefined ? {} : { onClusterName }),
    commands: [{ group: 'definition', command: { kind: 'DROP_INDEX', ifExists: tolerant, name } }],
    commandsSql: `DROP INDEX${tolerant ? ' IF EXISTS' : ''} ${forceQuoteName(name)}`,
  };
}

/** The command and the text of a statement for the other servers of a cluster. */
export function clusterStatementText(
  statement: Exclude<ObjectStatement, CheckStatement>, defaultDatabase: string,
): { readonly command: string; readonly query: string } {
  const name = (table: QualifiedName) => `${forceQuoteName(table.database ?? defaultDatabase)}.${forceQuoteName(table.name)}`;
  const text = (command: string, ...rest: readonly (string | false)[]) => ({ command, query: [command, ...rest].filter(Boolean).join(' ') });
  switch (statement.kind) {
    case 'dropTable':
      return text(`DROP ${statement.object ?? 'TABLE'}`, statement.ifExists && 'IF EXISTS', statement.ifEmpty && 'IF EMPTY',
        statement.targets.map(name).join(', '), statement.sync && 'SYNC');
    case 'detachTable':
      return text(`DETACH ${statement.object}`, statement.ifExists && 'IF EXISTS', name(statement), statement.permanently && 'PERMANENTLY');
    case 'attachTable': return text(`ATTACH ${statement.object}`, statement.ifNotExists && 'IF NOT EXISTS', name(statement));
    case 'undropTable':
      return text('UNDROP TABLE', name(statement), statement.uuid !== undefined && `UUID ${quoteText(statement.uuid)}`);
    case 'truncateTable':
      return text(`TRUNCATE ${statement.object ?? 'TABLE'}`, statement.ifExists && 'IF EXISTS', name(statement), statement.sync && 'SYNC');
    case 'renameTable':
      return text(statement.exchange ? `EXCHANGE ${statement.object === 'TABLE' ? 'TABLES' : 'DICTIONARIES'}` : `RENAME ${statement.object}`,
        statement.pairs.map((pair) =>
          `${pair.ifExists === true ? 'IF EXISTS ' : ''}${name(pair.from)} ${statement.exchange ? 'AND' : 'TO'} ${name(pair.to)}`).join(', '));
    case 'renameDatabase':
      return text('RENAME DATABASE', statement.ifExists && 'IF EXISTS', forceQuoteName(statement.name), 'TO', forceQuoteName(statement.newName));
    case 'detachDatabase': return text('DETACH DATABASE', statement.tolerant && 'IF EXISTS', forceQuoteName(statement.name));
    case 'attachDatabase': return text('ATTACH DATABASE', statement.tolerant && 'IF NOT EXISTS', forceQuoteName(statement.name));
    case 'truncateDatabase': {
      const { like } = statement;
      return text(statement.drop ? 'TRUNCATE DATABASE' : 'TRUNCATE ALL TABLES FROM', statement.ifExists && 'IF EXISTS', forceQuoteName(statement.database),
        like !== undefined && `${like.not ? 'NOT ' : ''}${like.ignoreCase ? 'ILIKE' : 'LIKE'} ${quoteText(like.pattern)}`);
    }
    case 'optimizeTable': return text('OPTIMIZE TABLE', name(statement), statement.optionsSql);
  }
}

/** What a user needs to run a statement. */
export function requiredPrivileges(statement: ObjectStatement, defaultDatabase: string): readonly {
  readonly privilege: AccessPrivilege; readonly database: string; readonly name: string;
}[] {
  const on = (privilege: AccessPrivilege, table: QualifiedName) => ({ privilege, database: table.database ?? defaultDatabase, name: table.name });
  const onDatabase = (privilege: AccessPrivilege, database: string) => ({ privilege, database, name: '*' });
  switch (statement.kind) {
    case 'dropTable': {
      const privilege = statement.object === 'DICTIONARY' ? 'DROP DICTIONARY' : 'DROP';
      return statement.targets.map((table) => on(privilege, table));
    }
    case 'detachTable': return [on(statement.object === 'DICTIONARY' ? 'DROP DICTIONARY' : 'DROP', statement)];
    case 'attachTable': return [on(statement.object === 'DICTIONARY' ? 'CREATE DICTIONARY' : 'CREATE', statement)];
    case 'undropTable': return [on('CREATE', statement)];
    case 'renameTable': return statement.pairs.flatMap(({ from, to }) => [on('ALTER', from), on('CREATE', to),
      ...(statement.exchange ? [on('ALTER', to), on('CREATE', from)] : [])]);
    case 'renameDatabase': return [onDatabase('DROP', statement.name), onDatabase('CREATE', statement.newName)];
    case 'detachDatabase': return [onDatabase('DROP', statement.name)];
    case 'attachDatabase': return [onDatabase('CREATE', statement.name)];
    case 'truncateTable': return [on('TRUNCATE', statement)];
    case 'truncateDatabase': return [onDatabase(statement.drop ? 'DROP' : 'TRUNCATE', statement.database)];
    case 'optimizeTable': return [on('OPTIMIZE', statement)];
    case 'checkTable': return [on('SELECT', statement)];
  }
}
