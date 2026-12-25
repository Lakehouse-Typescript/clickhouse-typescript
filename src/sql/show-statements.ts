import { ClickHouseError } from '../error-definitions.js';
import { quoteText as quote } from '../storage/quote-name.js';
import type { QualifiedName, StatementCursor } from './statement-cursor.js';

/** A SHOW statement that reads system tables, as in ClickHouse. */
export interface ShowStatement {
  readonly kind: 'show';
  readonly query: string;
  /** The database that has to exist. */
  readonly database?: string;
}

export type ShowCreateObject = 'TABLE' | 'VIEW' | 'DICTIONARY' | 'DATABASE';

export interface ShowCreateStatement extends QualifiedName {
  readonly kind: 'showCreateTable';
  /** Absent for `SHOW CREATE name`. */
  readonly object?: ShowCreateObject;
  readonly temporary?: true;
}

export interface ShowAccessStatement {
  readonly kind: 'showAccess';
  readonly what: 'grants' | 'createUser' | 'createRole';
  /** The names, or undefined for the current user. */
  readonly names?: readonly string[];
  /** The statement without SHOW, which is the name of the result column. */
  readonly title: string;
}

interface Filter {
  readonly like?: string;
  readonly where?: string;
  readonly limit?: string;
}

/** Reads `[NOT] LIKE 'pattern'` and so on. The patterns apply to `column`. */
function parseFilter(cursor: StatementCursor, column: string, allowed: { readonly where?: boolean; readonly limit?: boolean }): Filter {
  let like: string | undefined;
  let where: string | undefined;
  const negated = cursor.word('NOT');
  const operator = cursor.word('LIKE') ? 'LIKE' : cursor.word('ILIKE') ? 'ILIKE' : undefined;
  if (negated && operator === undefined) throw cursor.error('Expected ILIKE or LIKE');
  if (operator !== undefined) like = `${column} ${negated ? 'NOT ' : ''}${operator} ${quote(cursor.string())}`;
  else if (allowed.where === true && cursor.word('WHERE')) where = expressionText(cursor);
  const limit = allowed.limit === true && cursor.word('LIMIT') ? expressionText(cursor) : undefined;
  return { ...(like === undefined ? {} : { like }), ...(where === undefined ? {} : { where }), ...(limit === undefined ? {} : { limit }) };
}

function expressionText(cursor: StatementCursor): string {
  const start = cursor.peek().position;
  cursor.expression();
  return cursor.text(start);
}

function filtered(select: string, conditions: readonly (string | undefined)[], filter: Filter, order: string): string {
  const all = [...conditions, filter.like, filter.where].filter((condition) => condition !== undefined).map((condition) => `(${condition})`);
  return select + (all.length === 0 ? '' : ' WHERE ' + all.join(' AND ')) + ' ORDER BY ' + order +
    (filter.limit === undefined ? '' : ' LIMIT ' + filter.limit);
}

const databaseCondition = (database: string | undefined) => 'database = ' + (database === undefined ? 'currentDatabase()' : quote(database));

function parseDatabase(cursor: StatementCursor): string | undefined {
  return cursor.word('FROM') || cursor.word('IN') ? cursor.identifier() : undefined;
}

function show(query: string, database?: string): ShowStatement {
  return { kind: 'show', query, ...(database === undefined ? {} : { database }) };
}

/** Reads a SHOW statement after the word SHOW, or returns undefined for one that is handled elsewhere. */
export function parseShowStatement(cursor: StatementCursor): ShowStatement | ShowCreateStatement | ShowAccessStatement | undefined {
  const start = cursor.peek().position;
  if (cursor.words('CREATE')) return parseShowCreate(cursor, start);
  if (cursor.word('GRANTS')) {
    let names: string[] | undefined;
    if (cursor.word('FOR')) names = parseNames(cursor);
    while (cursor.word('FINAL') || cursor.words('WITH', 'IMPLICIT'));
    return showAccess('grants', names, cursor.text(start));
  }
  const extended = cursor.word('EXTENDED');
  const full = cursor.word('FULL');
  if (cursor.word('COLUMNS') || cursor.word('FIELDS')) return showColumns(cursor, full);
  if (!full && ['INDEXES', 'INDEX', 'INDICES', 'KEYS'].some((word) => cursor.word(word))) return showIndexes(cursor);
  if (extended) throw cursor.error('Expected COLUMNS, FIELDS, INDEX, INDEXES, INDICES or KEYS');
  if (cursor.word('DATABASES')) {
    return show(filtered('SELECT name FROM system.databases', [], parseFilter(cursor, 'name', { limit: true }), 'name'));
  }
  if (cursor.word('CLUSTERS')) {
    return show(filtered('SELECT DISTINCT cluster FROM system.clusters', [], parseFilter(cursor, 'cluster', { limit: true }), 'cluster'));
  }
  if (cursor.word('CLUSTER')) {
    const name = cursor.peek().kind === 'string' ? cursor.string() : cursor.identifier();
    return show('SELECT cluster, shard_num, replica_num, host_name, host_address, port FROM system.clusters ' +
      `WHERE cluster = ${quote(name)} ORDER BY cluster, shard_num, replica_num, host_name, host_address, port`);
  }
  if (cursor.word('MERGES')) {
    const filter = parseFilter(cursor, 'table', { limit: true });
    return show(filtered('SELECT table, database, CAST(if(progress = 0, NULL, round(elapsed * (1 / progress) - elapsed, 2)) AS Nullable(Float64)) ' +
      'AS estimate_complete, round(elapsed, 2) AS elapsed, round(progress * 100, 2) AS progress, is_mutation, ' +
      'formatReadableSize(total_size_bytes_compressed) AS size_compressed, formatReadableSize(memory_usage) AS memory_usage ' +
      'FROM system.merges', [], filter, 'elapsed DESC'));
  }
  if (cursor.words('FILESYSTEM', 'CACHES')) return show("SELECT '' AS Caches WHERE 0");
  const changed = !full && cursor.word('CHANGED');
  if (!full && !changed && cursor.word('SETTING')) {
    return show(`SELECT value FROM system.settings WHERE name = ${quote(cursor.identifier())}`);
  }
  if (!full && cursor.word('SETTINGS')) {
    if (!changed && cursor.word('PROFILES')) return showProfiles();
    const filter = parseFilter(cursor, 'name', {});
    if (filter.like === undefined && !changed) throw cursor.error('Expected ILIKE, LIKE or PROFILES');
    return show(filtered('SELECT name, type, value FROM system.settings', [changed ? 'changed = 1' : undefined], filter, 'name'));
  }
  if (changed) throw cursor.error('Expected SETTINGS');
  if (cursor.word('DICTIONARIES')) {
    const database = parseDatabase(cursor);
    return show(filtered('SELECT name FROM system.dictionaries', [databaseCondition(database)],
      parseFilter(cursor, 'name', { where: true, limit: true }), 'name'), database);
  }
  const temporary = cursor.word('TEMPORARY');
  if (cursor.word('TABLES')) {
    const database = parseDatabase(cursor);
    if (temporary && database !== undefined) {
      throw new ClickHouseError('SYNTAX_ERROR', 'The `FROM` and `TEMPORARY` cannot be used together in `SHOW TABLES`.');
    }
    return show(filtered(`SELECT name${full ? ', engine' : ''} FROM system.tables`, [temporary ? 'is_temporary' : databaseCondition(database)],
      parseFilter(cursor, 'name', { where: true, limit: true }), 'name'), database);
  }
  if (full || temporary) throw cursor.error('Expected TABLES');
  return showCatalog(cursor);
}

function showProfiles(): ShowStatement {
  return show('SELECT name FROM system.settings_profiles ORDER BY name');
}

function showCatalog(cursor: StatementCursor): ShowStatement | undefined {
  if (cursor.word('PROCESSLIST')) return show('SELECT * FROM system.processes ORDER BY elapsed DESC');
  if (cursor.word('ENGINES')) return show('SELECT * FROM system.table_engines ORDER BY name');
  if (cursor.word('PRIVILEGES')) return show('SELECT * FROM system.privileges');
  if (cursor.word('USERS')) return show('SELECT name FROM system.users ORDER BY name');
  if (cursor.word('ROLES')) return show('SELECT name FROM system.roles ORDER BY name');
  if (cursor.word('PROFILES')) return showProfiles();
  if (cursor.word('QUOTAS')) return show('SELECT name FROM system.quotas ORDER BY name');
  if (cursor.word('POLICIES') || cursor.words('ROW', 'POLICIES')) return show('SELECT name FROM system.row_policies ORDER BY name');
  if (cursor.words('MASKING', 'POLICIES')) return show('SELECT name FROM system.masking_policies ORDER BY name');
  if (cursor.words('CURRENT', 'ROLES')) return show('SELECT * FROM system.current_roles ORDER BY role_name');
  if (cursor.words('ENABLED', 'ROLES')) return show('SELECT * FROM system.enabled_roles ORDER BY role_name');
  if (cursor.word('QUOTA') || cursor.words('CURRENT', 'QUOTA')) return show('SELECT * FROM system.quota_usage');
  return undefined;
}

function showColumns(cursor: StatementCursor, full: boolean): ShowStatement {
  const target = showTarget(cursor);
  const filter = parseFilter(cursor, 'name_', { where: true, limit: true });
  // The names with an underscore keep the source columns apart from the result columns that WHERE can use.
  const source = 'SELECT name AS name_, database AS database_, `table` AS table_, type AS type_, is_in_primary_key AS primary_, ' +
    'is_in_sorting_key AS sorting_, default_kind AS kind_, default_expression AS expression_, comment AS comment_ FROM system.columns ' +
    `WHERE ${databaseCondition(target.database)} AND \`table\` = ${quote(target.name)}`;
  return show(filtered("SELECT name_ AS field, type_ AS type, multiIf(startsWith(type_, 'Nullable('), 'YES', " +
    "startsWith(type_, 'LowCardinality(Nullable('), 'YES', 'NO') AS `null`, " +
    "trimBoth(concatWithSeparator(' ', if(primary_, 'PRI', ''), if(sorting_, 'SOR', ''))) AS key, " +
    "if(kind_ IN ('ALIAS', 'DEFAULT', 'MATERIALIZED'), CAST(expression_ AS Nullable(String)), NULL) AS `default`, '' AS extra" +
    (full ? ", NULL AS collation, comment_ AS comment, '' AS privileges" : '') + ` FROM (${source})`,
  [], filter, 'name_, type_'), target.database);
}

function showIndexes(cursor: StatementCursor): ShowStatement {
  const target = showTarget(cursor);
  const where = cursor.word('WHERE') ? expressionText(cursor) : undefined;
  const table = `${databaseCondition(target.database)} AND `;
  const columns = 'NULL AS sub_part, NULL AS packed, NULL AS `null`';
  const primary = `SELECT name AS table, toUInt8(1) AS non_unique, 'PRIMARY' AS key_name, toUInt64(position_) AS seq_in_index, ` +
    `column_ AS pk_col, CAST('A' AS Nullable(String)) AS collation, toUInt8(0) AS cardinality, ${columns}, 'PRIMARY' AS index_type, '' AS comment, ` +
    `'' AS index_comment, 'YES' AS visible, '' AS expression FROM system.tables ` +
    `ARRAY JOIN _primary_key_columns AS column_, arrayEnumerate(_primary_key_columns) AS position_ ` +
    `WHERE ${table}name = ${quote(target.name)}`;
  const skipping = `SELECT table, toUInt8(1) AS non_unique, name AS key_name, toUInt64(1) AS seq_in_index, '' AS pk_col, ` +
    `CAST(NULL AS Nullable(String)) AS collation, toUInt8(0) AS cardinality, ${columns}, upper(type) AS index_type, '' AS comment, ` +
    `'' AS index_comment, 'YES' AS visible, expr AS expression FROM system.data_skipping_indices ` +
    `WHERE ${table}table = ${quote(target.name)}`;
  return show(filtered(`SELECT * FROM (${skipping} UNION ALL ${primary})`,
    [where], {}, 'index_type, expression, seq_in_index'), target.database);
}

function showTarget(cursor: StatementCursor): QualifiedName {
  if (!cursor.word('FROM') && !cursor.word('IN')) throw cursor.error('Expected FROM or IN');
  const target = cursor.qualifiedName();
  const database = parseDatabase(cursor);
  return database === undefined ? target : { database, name: target.name };
}

function parseNames(cursor: StatementCursor): string[] | undefined {
  const names: string[] = [];
  let current = false;
  do {
    if (cursor.word('CURRENT_USER')) {
      if (cursor.symbol('(')) cursor.expectSymbol(')');
      current = true;
    } else names.push(cursor.peek().kind === 'string' ? cursor.string() : cursor.identifier());
  } while (cursor.symbol(','));
  if (current && names.length > 0) throw new ClickHouseError('NOT_IMPLEMENTED', 'CURRENT_USER cannot be combined with other names');
  return current ? undefined : names;
}

function showAccess(what: ShowAccessStatement['what'], names: readonly string[] | undefined, title: string): ShowAccessStatement {
  return { kind: 'showAccess', what, title: names === undefined ? title.replace(/\s+(?:FOR\s+)?CURRENT_USER(?:\(\))?$/i, '') : title,
    ...(names === undefined ? {} : { names }) };
}

function parseShowCreate(cursor: StatementCursor, start: number): ShowCreateStatement | ShowAccessStatement {
  if (cursor.word('USER') || cursor.word('USERS')) {
    const all = cursor.peek(-1).text.toUpperCase() === 'USERS';
    const ends = all || cursor.peek().kind === 'eof' || ['FORMAT', 'SETTINGS', 'INTO'].includes(cursor.peek().text.toUpperCase());
    const names = all ? [] : ends ? undefined : parseNames(cursor);
    return showAccess('createUser', names, cursor.text(start));
  }
  if (cursor.word('ROLE')) return showAccess('createRole', parseNames(cursor), cursor.text(start));
  if (cursor.word('ROLES')) return showAccess('createRole', [], cursor.text(start));
  if (cursor.words('SETTINGS', 'PROFILE') || cursor.words('ROW', 'POLICY') || cursor.word('QUOTA') || cursor.word('PROFILE') ||
      cursor.word('POLICY') || cursor.words('ROW', 'POLICIES') || cursor.word('QUOTAS') || cursor.word('PROFILES') ||
      cursor.word('POLICIES') || cursor.words('MASKING', 'POLICY') || cursor.words('MASKING', 'POLICIES')) {
    throw new ClickHouseError('NOT_IMPLEMENTED', 'SHOW CREATE is not supported for settings profiles, quotas and policies');
  }
  const temporary = cursor.word('TEMPORARY') ? { temporary: true as const } : {};
  // A table can be named like one of the keywords.
  const mark = cursor.mark();
  const object = (['TABLE', 'VIEW', 'DICTIONARY', 'DATABASE'] as const).find((word) => cursor.word(word));
  const next = cursor.peek();
  if (object !== undefined && object !== 'TABLE' && (next.kind === 'eof' || next.text === '.')) {
    cursor.reset(mark);
    return { kind: 'showCreateTable', ...cursor.qualifiedName(), ...temporary };
  }
  if (object === 'DATABASE') return { kind: 'showCreateTable', object, name: cursor.identifier() };
  return { kind: 'showCreateTable', ...(object === undefined ? {} : { object }), ...cursor.qualifiedName(), ...temporary };
}
