import { ClickHouseError } from '../error-definitions.js';
import type { TableConstraint, TableDescription, TableProjection, TableTtl } from '../storage/table-description.js';
import {
  isDataType, type ColumnDefinition, type DataType, type MinMaxIndexDefinition, type PartitionExpression, type TableDefinition,
  type TableEngine, type TableMetadata,
} from '../storage/types.js';
import type { Expression, SelectStatement } from './ast.js';
import type { StorageDeclaration, TableElements } from './create-table.js';
import { columnCodecText, definedColumns } from './create-table-text.js';
import { lookupsOf } from './definition-lookups.js';
import { expressionText, quoteName, rawKeyElements } from './definition-text.js';
import {
  checkConstraint, checkElementNames, compileKeys, definedValues, missingColumns, storageSettings, type ExpressionTools,
} from './table-definition.js';
import { checkEngineClauses, checkEngineColumns, engineArgumentsText, storageOfTable, withJoinSettings } from './table-engines.js';
import { isMergeTreeEngine, tableSettingValues } from './table-settings.js';
import { checkTtlGroup, type TableKeyTexts } from './ttl-groups.js';

/** The parts of the engine that turn expressions into hidden columns. */
export interface TableBuilderTools extends ExpressionTools {
  parseQuery(sql: string): SelectStatement;
  /** Converts the value of a constant default expression, to find values that the type cannot hold. */
  checkConstantDefault(sql: string, type: DataType): void;
  /** Finds functions in a default expression whose arguments have wrong types. */
  checkDefaultTypes(expression: Expression, columns: ReadonlyMap<string, DataType>): void;
  addKeyColumns(
    columns: readonly ColumnDefinition[], orderBy: readonly string[], primaryKey: readonly string[] | undefined, sampleBy: string | undefined,
    partitionBy: PartitionExpression | undefined,
  ): Pick<TableDefinition, 'columns' | 'orderBy' | 'primaryKey' | 'keyExpressions' | 'samplingKey' | 'partitionBy'>;
  addIndexColumns(
    columns: readonly ColumnDefinition[], indexes: readonly MinMaxIndexDefinition[],
  ): { readonly columns: readonly ColumnDefinition[]; readonly indexes: readonly MinMaxIndexDefinition[] };
}

/** The elements of a table in the form that the storage uses, without its hidden columns. */
export interface TableParts {
  readonly columns: readonly ColumnDefinition[];
  readonly indexes: readonly MinMaxIndexDefinition[];
  readonly constraints: readonly TableConstraint[];
  readonly projections: readonly TableProjection[];
}

export interface TableRequest extends TableParts {
  readonly database: string;
  readonly name: string;
  readonly storage: StorageDeclaration & { readonly engine: NonNullable<StorageDeclaration['engine']> };
  /** What the arguments of the engine say. */
  readonly fields: Partial<TableDefinition>;
  readonly uuid?: string;
  readonly comment?: string;
  /** Whether CREATE makes the table. ALTER and ATTACH accept what warns against mistakes. */
  readonly isNew?: boolean;
}

/** Checks a table and returns its definition for the storage. */
export function buildTable(request: TableRequest, tools: TableBuilderTools): TableDefinition {
  const { columns, indexes, constraints, projections, storage } = request;
  const engine = storage.engine.name;
  if (engine === 'Alias') {
    if (columns.length > 0) throw new ClickHouseError('BAD_ARGUMENTS', 'Storage Alias does not support explicit column definitions.');
  } else if (columns.every((column) => column.defaultKind === 'ALIAS')) {
    throw new ClickHouseError('EMPTY_LIST_OF_COLUMNS_PASSED', 'Cannot CREATE table without physical columns.');
  }
  checkEngineClauses(engine, storage, {
    indexes: indexes.length, projections: projections.length, columnTtl: columns.some((column) => column.ttlExpression !== undefined),
  });
  checkElementNames(request);
  checkDefaults(columns, tools);
  const settings = tableSettingValues(engine, storage.settings ?? []);
  const types = storedTypes(columns);
  for (const constraint of constraints) checkConstraint(constraint, types, tools);
  const compiled = compileIndexesAndKeys(engine, columns, indexes, storage, settings, tools);
  const fields = request.fields.joinTable === undefined ? request.fields :
    { ...request.fields, joinTable: withJoinSettings(request.fields.joinTable, storage) };
  checkEngineColumns(engine, fields, columns, compiled.orderBy);
  if (request.isNew === true && tools.setting('allow_suspicious_primary_key') !== true) {
    const suspicious = compiled.orderBy.map((name) => types.get(name)).find((type) => type?.startsWith('SimpleAggregateFunction('));
    if (suspicious !== undefined) {
      throw new ClickHouseError('DATA_TYPE_CANNOT_BE_USED_IN_KEY', `Column with type ${suspicious} is not allowed in key expression.`);
    }
  }
  if (request.isNew === true && engine === 'AggregatingMergeTree') checkDimensions(columns, compiled.keyColumns, settings);
  for (const projection of projections) checkProjection(projection, columns, tools);
  checkProjectionMode(engine, projections, settings);
  const ttlRules = compileTtl(storage.ttl ?? [], columns, tools, { primaryKey: storage.primaryKey ?? storage.orderBy ?? 'tuple()', partitionBy: storage.partitionBy });
  checkColumnTtl(columns, compiled.orderBy.concat(compiled.keyColumns), tools);
  const description: TableDescription = definedValues({
    uuid: request.uuid, comment: request.comment === '' ? undefined : request.comment, engine: engineArgumentsText(storage.engine),
    ...(isMergeTreeEngine(engine) ? {
      partitionBy: storage.partitionBy, primaryKey: storage.primaryKey, orderBy: storage.orderBy ?? storage.primaryKey ?? 'tuple()',
      sampleBy: storage.sampleBy, ttl: storage.ttl,
    } : {}),
    settings: storage.settings, constraints: constraints.length === 0 ? undefined : constraints,
    projections: projections.length === 0 ? undefined : projections,
  });
  const { keyColumns: _keyColumns, ...definition } = compiled;
  return {
    ...fields, indexGranularity: 8192, ...storageSettings(engine, storage), ...definition,
    database: request.database, name: request.name, engine, ...(ttlRules.length === 0 ? {} : { ttlRules }), description,
  };
}

/** Merging the rows of a key keeps one of the values of a column that is neither part of a key nor an aggregate state. */
function checkDimensions(
  columns: readonly ColumnDefinition[], keyColumns: readonly string[], settings: ReadonlyMap<string, unknown>,
): void {
  const isMeasure = ({ type }: ColumnDefinition) => /^(?:Simple)?AggregateFunction\(/.test(type);
  const allowed = settings.get('allow_dimensions_outside_sorting_key');
  if (allowed === true || Number(allowed) === 1 || !columns.some(isMeasure)) return;
  const others = columns.filter((column) => !isMeasure(column) && !keyColumns.includes(column.name) &&
    (column.defaultKind === undefined || column.defaultKind === 'DEFAULT') && column.ephemeral !== true);
  if (others.length === 0) return;
  throw new ClickHouseError('BAD_ARGUMENTS', `Column(s) ${others.map((column) => column.name).join(', ')} of the AggregatingMergeTree table are ` +
    'neither part of the sorting key nor aggregate measures (AggregateFunction or SimpleAggregateFunction). During background merges, rows with ' +
    'the same value of the sorting key are collapsed into one, so these columns keep an arbitrary value, which silently produces wrong results for ' +
    "queries that GROUP BY or filter on them. Add them to the sorting key (ORDER BY), or set 'allow_dimensions_outside_sorting_key = 1' if this is " +
    'intentional (for example, when the columns are functionally dependent on the sorting key).');
}

type CompiledTable = Pick<TableDefinition, 'columns' | 'orderBy' | 'primaryKey' | 'keyExpressions' | 'samplingKey' | 'partitionBy' | 'skipIndexes'> &
  { readonly keyColumns: readonly string[] };

/** Adds the hidden columns for the expressions of keys and indexes. */
function compileIndexesAndKeys(
  engine: TableEngine, columns: readonly ColumnDefinition[], indexes: readonly MinMaxIndexDefinition[], storage: StorageDeclaration,
  settings: ReadonlyMap<string, unknown>, tools: TableBuilderTools,
): CompiledTable {
  if (!isMergeTreeEngine(engine)) return { columns, orderBy: [], keyColumns: [] };
  const types = storedTypes(columns);
  const keys = compileKeys(storage, types, settings, tools);
  const read = [...keys.orderBy, ...(storage.partitionBy === undefined ? [] : rawKeyElements(storage.partitionBy).map((element) => element.sql))]
    .flatMap((sql) => tools.columns(tools.parse(sql), types));
  const withKeys = tools.addKeyColumns(columns, keys.orderBy, keys.primaryKey, keys.sampleBy, keys.partitionBy);
  const withIndexes = tools.addIndexColumns(withKeys.columns, indexes);
  return {
    ...withKeys, columns: withIndexes.columns, keyColumns: read,
    ...(withIndexes.indexes.length === 0 ? {} : { skipIndexes: withIndexes.indexes }),
  };
}

/** The types of the columns that a key can read. */
export function storedTypes(columns: readonly ColumnDefinition[]): Map<string, DataType> {
  return new Map(columns.filter((column) => column.defaultKind !== 'ALIAS').map((column) => [column.name, column.type]));
}

/** Checks the default expressions of all columns. */
export function checkDefaults(columns: readonly ColumnDefinition[], tools: TableBuilderTools): void {
  const types = new Map(columns.map((column) => [column.name, column.type]));
  const reads = new Map<string, readonly string[]>();
  const incompatible = (text: string) => `${text}: default expression and column type are incompatible.`;
  for (const { name, type, defaultExpression, defaultKind, ephemeral } of columns) {
    if (defaultExpression === undefined) continue;
    const expression = tools.parse(defaultExpression, columns);
    if (tools.hasSubquery(expression)) {
      throw new ClickHouseError('THERE_IS_NO_DEFAULT_VALUE', 'Select query is not allowed in columns DEFAULT expression.');
    }
    if (tools.hasAggregate(expression)) {
      throw new ClickHouseError('ILLEGAL_AGGREGATION',
        incompatible(`Aggregate function ${expressionText(defaultExpression)} is found in column DEFAULT expression in query`));
    }
    const read = tools.columns(expression, types);
    const unknown = read.find((column) => !types.has(column));
    if (unknown !== undefined) {
      throw new ClickHouseError('UNKNOWN_IDENTIFIER', incompatible(`Unknown expression or function identifier \`${unknown}\`. In scope SELECT ` +
        `${expressionText(defaultExpression)}`));
    }
    reads.set(name, read);
    try {
      if (read.length > 0) tools.checkDefaultTypes(expression, types);
      if (read.length > 0 || tools.isVolatile(expression) || defaultKind === 'ALIAS' && ephemeral !== true) tools.type(expression, types);
      else tools.checkConstantDefault(defaultExpression, type);
    } catch (error) {
      if (error instanceof ClickHouseError) throw new ClickHouseError(error.errorName, incompatible(error.message.replace(/\.$/, '')));
      throw error;
    }
  }
  checkCycles(reads);
}

function checkCycles(reads: ReadonlyMap<string, readonly string[]>): void {
  const finished = new Set<string>();
  const visit = (name: string, path: readonly string[]): void => {
    if (finished.has(name)) return;
    if (path.includes(name)) {
      throw new ClickHouseError('CYCLIC_ALIASES', `Cyclic alias detected in column DEFAULT expressions: ` +
        `${[...path.slice(path.indexOf(name)), name].join(' -> ')}: default expression and column type are incompatible.`);
    }
    for (const read of reads.get(name) ?? []) visit(read, [...path, name]);
    finished.add(name);
  };
  for (const name of reads.keys()) visit(name, []);
}

const TTL_TYPE = /^(?:LowCardinality\()?(?:Date|Date32|DateTime|DateTime64)(?:\(.*\))?\)*$/;

function checkTtlExpression(sql: string, types: ReadonlyMap<string, DataType>, tools: ExpressionTools): void {
  const expression = tools.parse(sql);
  checkScalar(sql, expression, types, tools);
  if (tools.columns(expression, types).length === 0 && tools.setting('allow_suspicious_ttl_expressions') !== true) {
    throw new ClickHouseError('BAD_ARGUMENTS', `TTL expression ${expressionText(sql)} does not depend on any of the columns of the table.`);
  }
  const type = tools.type(expression, types);
  if (type === undefined || !TTL_TYPE.test(type)) {
    throw new ClickHouseError('BAD_TTL_EXPRESSION',
      `TTL expression result column should have Date, Date32, DateTime or DateTime64 type, but has ${type ?? 'an unknown type'}.`);
  }
}

function checkScalar(sql: string, expression: Expression, types: ReadonlyMap<string, DataType>, tools: ExpressionTools): void {
  const text = () => expressionText(sql);
  if (tools.hasSubquery(expression)) throw new ClickHouseError('BAD_ARGUMENTS', `The expression ${text()} cannot contain subqueries.`);
  if (tools.hasAggregate(expression)) {
    throw new ClickHouseError('ILLEGAL_AGGREGATION', `Aggregate function ${text()} is found in wrong place in query: While processing ${text()}.`);
  }
  const missing = tools.columns(expression, types).filter((name) => !types.has(name));
  if (missing.length > 0) throw missingColumns(missing, text(), types.keys());
}

/** Checks the TTL clause and returns the rules that delete rows. The other rules have no effect on a server with one disk. */
export function compileTtl(
  rules: readonly TableTtl[], columns: readonly ColumnDefinition[], tools: ExpressionTools, keys: TableKeyTexts,
): NonNullable<TableDefinition['ttlRules']> {
  const types = storedTypes(columns);
  for (const { expression, condition, group } of rules) {
    if (group !== undefined) checkTtlGroup(group, keys, columns, types, tools);
    checkTtlExpression(expression, types, tools);
    if (condition === undefined) continue;
    const table = lookupsOf(condition).find((lookup) => lookup.kind === 'set' && lookup.database === undefined && !types.has(lookup.name));
    if (table !== undefined) throw new ClickHouseError('UNKNOWN_TABLE', `Table default.${table.name} does not exist: While processing ${expressionText(condition)}.`);
    checkScalar(condition, tools.parse(condition), types, tools);
  }
  const deletes = rules.filter((rule) => rule.action === undefined);
  if (deletes.filter((rule) => rule.condition === undefined).length > 1) {
    throw new ClickHouseError('BAD_TTL_EXPRESSION', 'More than one DELETE TTL expression without WHERE expression is not allowed.');
  }
  return deletes.map(({ expression, condition }) => ({ expression, ...(condition === undefined ? {} : { condition }) }));
}

/** Checks the TTL expressions of columns. `keyColumns` are the columns that keys read. */
export function checkColumnTtl(columns: readonly ColumnDefinition[], keyColumns: readonly string[], tools: ExpressionTools): void {
  const types = storedTypes(columns);
  for (const { name, ttlExpression } of columns) {
    if (ttlExpression === undefined) continue;
    checkTtlExpression(ttlExpression, types, tools);
    if (keyColumns.includes(name)) throw new ClickHouseError('ILLEGAL_COLUMN', `Trying to set TTL for key column ${name}.`);
  }
}

export function checkProjection(projection: TableProjection, columns: readonly ColumnDefinition[], tools: TableBuilderTools): void {
  const query = tools.parseQuery(projection.query);
  const types = storedTypes(columns);
  const expressions = query.items.flatMap((item) => 'expression' in item && item.expression.kind !== 'star' ? [item.expression] : []);
  const isAggregate = query.groupBy.length > 0 || expressions.some((expression) => tools.hasAggregate(expression));
  const aliases = new Set(query.items.flatMap((item) => item.alias === undefined ? [] : [item.alias]));
  const { orderBy } = query;
  if (query.table !== undefined || query.subquery !== undefined || query.tableFunction !== undefined || query.limit !== undefined || orderBy.some((item) => item.direction === 'DESC')) {
    throw new ClickHouseError('SYNTAX_ERROR', `Syntax error: a projection has only the clauses SELECT, WHERE, GROUP BY and ORDER BY: ${projection.query}`);
  }
  if (isAggregate && orderBy.length > 0) {
    throw new ClickHouseError('ILLEGAL_PROJECTION', 'When aggregation is used in projection, ORDER BY cannot be specified.');
  }
  for (const expression of [...expressions, ...orderBy.map((item) => item.expression), ...query.groupBy,
    ...query.where === undefined ? [] : [query.where]]) {
    const unknown = tools.columns(expression, types).find((name) => !types.has(name) && !aliases.has(name) && !/^\d+$/.test(name) && name !== '*');
    if (unknown !== undefined) {
      throw new ClickHouseError('UNKNOWN_IDENTIFIER', `Unknown expression identifier \`${unknown}\`. In scope ${projection.query}.`);
    }
  }
  if (!isAggregate && orderBy.length === 0) throw new ClickHouseError('BAD_ARGUMENTS', 'ORDER BY cannot be empty.');
  if (orderBy.some((item) => tools.isVolatile(item.expression))) {
    throw new ClickHouseError('BAD_ARGUMENTS', 'Expression must be deterministic but it contains a non-deterministic part: for Sorting key.');
  }
}

export function checkProjectionMode(engine: TableEngine, projections: readonly TableProjection[], settings: ReadonlyMap<string, unknown>): void {
  if (projections.length === 0 || engine === 'MergeTree' || engine === 'ReplicatedMergeTree') return;
  const mode = settings.get('deduplicate_merge_projection_mode') ?? 'throw';
  if (mode === 'throw') {
    throw new ClickHouseError('SUPPORT_IS_DISABLED', `Projections are not supported for ${engine} with deduplicate_merge_projection_mode = throw. ` +
      "Please set setting 'deduplicate_merge_projection_mode' to 'drop' or 'rebuild'.");
  }
}

/** What stands after AS in CREATE TABLE. */
export interface TableSource extends TableParts {
  readonly database: string;
  readonly name: string;
  /** The engine as system.tables names it. */
  readonly engine: string;
  /** Absent for views and system tables. */
  readonly metadata?: TableMetadata;
}

/** Adds the engine and the clauses of the source to those that a statement gives. */
export function inheritStorage(
  given: StorageDeclaration, source: TableSource,
): { readonly storage: StorageDeclaration; readonly fields?: Partial<TableDefinition> } {
  const { metadata, engine } = source;
  if (given.engine !== undefined) {
    if (metadata === undefined || !isMergeTreeEngine(engine) || !isMergeTreeEngine(given.engine.name)) return { storage: given };
    const { settings: _settings, ttl: _ttl, ...keys } = storageOfTable(metadata).storage;
    return { storage: { ...keys, ...given } };
  }
  if (engine === 'View' || engine === 'MaterializedView') {
    throw new ClickHouseError('INCORRECT_QUERY',
      `Cannot CREATE a table AS ${source.database}.${source.name}, it is a ${engine === 'View' ? 'View' : 'Materialized View'}.`);
  }
  if (engine === 'Alias' || engine === 'Dictionary') {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Tables with the engine of a table with the engine ${engine} are not supported. Write the engine`);
  }
  if (metadata === undefined) throw new ClickHouseError('UNKNOWN_STORAGE', `Unknown table engine ${engine}.`);
  const { storage, fields } = storageOfTable(metadata);
  const names = new Set(given.settings?.map((setting) => setting.name));
  const settings = [...given.settings ?? [], ...(storage.settings ?? []).filter((setting) => !names.has(setting.name))];
  return { storage: { ...storage, ...given, ...(settings.length === 0 ? {} : { settings }) }, fields };
}

/** Adds the default engine and the primary key of the column list. */
export function withDefaultEngine(storage: StorageDeclaration, elements: TableElements | undefined): TableRequest['storage'] {
  const engine = storage.engine ?? { name: 'MergeTree' as const, arguments: [] };
  const columns = elements?.columns.filter((column) => column.primaryKey === true).map((column) => quoteName(column.name)) ?? [];
  const keys = [storage.primaryKey, elements?.primaryKey,
    columns.length === 0 ? undefined : `${columns.length === 1 ? 'tuple' : ''}(${columns.join(', ')})`].filter((key) => key !== undefined);
  if (keys.length > 1) throw new ClickHouseError('BAD_ARGUMENTS', 'Multiple primary keys are not allowed.');
  return { ...storage, engine, ...(keys[0] === undefined ? {} : { primaryKey: keys[0] }) };
}

interface ResultColumns {
  readonly columns: readonly string[];
  readonly columnTypes?: readonly (string | undefined)[] | undefined;
}

/** The columns of CREATE TABLE ... AS SELECT. `declared` are the columns of the statement, if it has any. */
export function resultTableColumns(result: ResultColumns, declared: readonly ColumnDefinition[]): readonly ColumnDefinition[] {
  if (declared.length > 0) {
    const targets = declared.filter((column) => column.defaultKind !== 'MATERIALIZED' && column.defaultKind !== 'ALIAS');
    if (targets.length !== result.columns.length) {
      throw new ClickHouseError('NUMBER_OF_COLUMNS_DOESNT_MATCH',
        `Number of columns doesn't match (source: ${result.columns.length} and result: ${targets.length}).`);
    }
    return declared;
  }
  return result.columns.map((name, index) => {
    const type = result.columnTypes?.[index];
    if (result.columns.indexOf(name) !== index) {
      throw new ClickHouseError('MULTIPLE_EXPRESSIONS_FOR_ALIAS', `Different expressions with the same alias ${quoteName(name)}.`);
    }
    if (type === undefined || !isDataType(type)) {
      throw new ClickHouseError('DATA_TYPE_CANNOT_BE_USED_IN_TABLES', `Data type ${type ?? 'of an unknown kind'} of column '${name}' cannot be used in tables.`);
    }
    return { name, type };
  });
}

/** The elements of an existing table for a table with the same definition. */
export function partsOfTable(metadata: TableMetadata): TableParts {
  const { constraints = [], projections = [] } = metadata.description ?? {};
  return {
    columns: definedColumns(metadata).map((column) => {
      const { codec: _codec, codecExplicit: _explicit, ...plain } = column;
      return columnCodecText(column) === '' ? plain : column;
    }),
    indexes: metadata.skipIndexes.map((index) => index.expression === undefined ? index : { ...index, column: '' }),
    constraints, projections,
  };
}

