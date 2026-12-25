import { ClickHouseError } from '../error-definitions.js';
import { parseTextTokenizer, type TextTokenizer } from '../storage/text-tokenizer.js';
import {
  arrayElementDataType, isAggregateFunctionDataType, isArrayDataType, isJsonDataType, isMapDataType, isNullableValueType, isTupleDataType,
  isVariantDataType, mapKeyValueDataTypes, tupleFields,
  type ColumnDefinition, type DataType, type MinMaxIndexDefinition, type PartitionExpression, type TableDefinition, type TableEngine,
} from '../storage/types.js';
import type { Expression } from './ast.js';
import { compileCodecs } from './codecs.js';
import type { ColumnDeclaration, IndexDeclaration, SqlExpression, StorageDeclaration, TableElements } from './create-table.js';
import { expressionText, forceQuoteName, keyElements, keyText, quoteName, rawKeyElements } from './definition-text.js';
import { checkStatisticsTypes, isMergeTreeEngine, tableSettingValues } from './table-settings.js';

const bad = (message: string) => new ClickHouseError('BAD_ARGUMENTS', message);

/** What the expression engine knows about expressions. */
export interface ExpressionTools {
  /** With columns the expression can name a whole Nested column of them. */
  parse(sql: string, columns?: readonly ColumnDefinition[]): Expression;
  type(expression: Expression, columns: ReadonlyMap<string, DataType>): DataType | undefined;
  /** The names of the columns that an expression reads. */
  columns(expression: Expression, columns: ReadonlyMap<string, DataType>): readonly string[];
  isVolatile(expression: Expression): boolean;
  hasAggregate(expression: Expression): boolean;
  /** Refuses window functions, aggregate functions inside of others and arguments of wrong types. */
  checkAggregates(expression: Expression, columns: ReadonlyMap<string, DataType>): void;
  hasSubquery(expression: Expression): boolean;
  setting(name: string): unknown;
  /** Refuses a type that is probably a mistake, unless the settings allow it. */
  checkType(type: DataType): void;
}

/** The error of an expression that reads a column that the table does not have. */
export function missingColumns(missing: readonly string[], text: string, available: Iterable<string>): ClickHouseError {
  const quote = (names: readonly string[]) => names.map((name) => `'${name}'`).join(' ');
  const names = [...available];
  return new ClickHouseError('UNKNOWN_IDENTIFIER', `Missing columns: ${quote(missing)} while processing: '${text}', required columns: ` +
    `${quote(missing)}, ${names.length === 0 ? 'no source columns' : 'available columns: ' + quote(names)}.`);
}

/** The columns of a list as the storage defines them. */
export function compileColumns(columns: readonly ColumnDeclaration[], tools: ExpressionTools): readonly ColumnDefinition[] {
  const flat = columns.flatMap((column): readonly ColumnDeclaration[] => {
    const { nested, ...rest } = column;
    if (nested === undefined) return [column];
    if (tools.setting('flatten_nested') === false) {
      throw new ClickHouseError('NOT_IMPLEMENTED', 'Nested columns are only supported with flatten_nested = 1');
    }
    if (column.defaultExpression !== undefined) {
      throw new ClickHouseError('NOT_IMPLEMENTED', 'Default expressions of Nested columns are not supported');
    }
    return nested.map((field) => ({ ...rest, name: `${column.name}.${field.name}`, type: `Array(${field.type})` }));
  });
  const names = new Set<string>();
  for (const { name } of flat) {
    if (names.has(name)) throw new ClickHouseError('ILLEGAL_COLUMN', `Cannot add column ${name}: column with this name already exists.`);
    names.add(name);
  }
  const types = new Map(flat.flatMap((column) => column.type === undefined ? [] : [[column.name, column.type] as const]));
  for (const column of columns) checkIgnoredWords(column, tools);
  const compiled = flat.map((column) => compileColumn(column, types, tools));
  for (const { type } of compiled) tools.checkType(type);
  return compiled;
}

/** Refuses the words of MySQL in the declaration of a column that the settings do not allow to ignore. */
function checkIgnoredWords(column: Pick<ColumnDeclaration, 'collated' | 'autoIncrement'>, tools: ExpressionTools): void {
  if (column.collated === true && tools.setting('compatibility_ignore_collation_in_create_table') === false) {
    throw new ClickHouseError('NOT_IMPLEMENTED', 'Cannot support collation, please set compatibility_ignore_collation_in_create_table=true.');
  }
  if (column.autoIncrement === true && tools.setting('compatibility_ignore_auto_increment_in_create_table') !== true) {
    throw new ClickHouseError('SYNTAX_ERROR', 'AUTO_INCREMENT is not supported. To ignore the keyword in column declaration, set ' +
      '`compatibility_ignore_auto_increment_in_create_table` to true.');
  }
}

/** `types` are the types of the other columns. The type of a column without one is added. */
export function compileColumn(column: ColumnDeclaration, types: Map<string, DataType>, tools: ExpressionTools): ColumnDefinition {
  const { name, defaultKind, defaultExpression } = column;
  const type = columnType(column, types, tools);
  checkStorable(name, type);
  if (column.codecs !== undefined && defaultKind === 'ALIAS') {
    throw bad(`Cannot specify codec for column type ${column.ephemeral === true ? 'EPHEMERAL' : 'ALIAS'}.`);
  }
  const codec = column.codecs === undefined ? undefined :
    compileCodecs(column.codecs, type, tools.setting('allow_suspicious_codecs') === true, (setting) => tools.setting(setting) === true);
  if (column.statistics !== undefined) checkStatistics(column.statistics, type);
  return {
    name, type,
    ...(codec === undefined ? {} : { codec: codec.codec, codecText: codec.text }),
    ...(defaultKind === undefined ? {} : { defaultKind }),
    ...(column.ephemeral === undefined ? {} : { ephemeral: column.ephemeral }),
    ...(defaultExpression === undefined ? {} : { defaultExpression }),
    ...(column.comment === undefined ? {} : { comment: column.comment }),
    ...(column.ttl === undefined ? {} : { ttlExpression: column.ttl }),
    ...(column.statistics === undefined ? {} : { statistics: column.statistics.map((kind) => kind.toLowerCase()).join(', ') }),
    ...(column.settings === undefined ? {} : { settings: column.settings }),
  };
}

function checkStorable(name: string, type: string): void {
  if (/\bNothing\b/.test(type)) {
    throw new ClickHouseError('DATA_TYPE_CANNOT_BE_USED_IN_TABLES', `Data type ${type} of column '${name}' cannot be used in tables.`);
  }
}

/** Checks the columns that a table takes from the result of a query. */
export function checkResultColumns(columns: readonly ColumnDefinition[], tools: ExpressionTools): void {
  for (const { name, type } of columns) checkStorable(name, type);
  for (const { type } of columns) tools.checkType(type);
}

function columnType(column: ColumnDeclaration, types: Map<string, DataType>, tools: ExpressionTools): DataType {
  const { name, type, defaultExpression } = column;
  if (type !== undefined) {
    // A column with DEFAULT NULL can hold NULL.
    if (column.defaultKind === 'DEFAULT' && /^null$/i.test(defaultExpression ?? '') && !/^(?:Nullable|Variant|Dynamic|JSON|LowCardinality)\b/.test(type)) {
      return `Nullable(${type})` as DataType;
    }
    return type;
  }
  if (defaultExpression === undefined) {
    throw new ClickHouseError('EMPTY_LIST_OF_COLUMNS_PASSED', `Column ${quoteName(name)} has no data type and no default expression`);
  }
  const inferred = tools.type(tools.parse(defaultExpression), types);
  if (inferred === undefined) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Cannot determine the type of column ${quoteName(name)}. Write the type before the expression`);
  }
  types.set(name, inferred);
  return inferred;
}

const NUMERIC_STATISTICS = /^(?:Nullable\(|LowCardinality\()*(?:U?Int|Float|Decimal|Date|Bool|Enum|Time|IPv4)/;

export function checkStatistics(statistics: readonly string[], type: DataType): void {
  checkStatisticsTypes(statistics);
  for (const [kind, title] of [['tdigest', 'TDigest'], ['minmax', 'MinMax']] as const) {
    if (statistics.some((statistic) => statistic.toLowerCase() === kind) && !NUMERIC_STATISTICS.test(type)) {
      throw new ClickHouseError('ILLEGAL_STATISTICS', `Statistics of type '${title}' does not support data type type ${type}.`);
    }
  }
}

const NGRAM_TYPES = /^(?:Array\()?(?:LowCardinality\()?(?:Nullable\()?(?:String|FixedString\(\d+\))\)*$/;
const INDEX_TYPES = ['hypothesis', 'text', 'vector_similarity', 'bloom_filter', 'sparse_grams', 'tokenbf_v1', 'ngrambf_v1', 'set', 'minmax'];

/** Checks an index and returns it as the storage defines it. The storage adds a column for an index of an expression. */
export function compileIndex(index: IndexDeclaration, columns: ReadonlyMap<string, DataType>, tools: ExpressionTools): MinMaxIndexDefinition {
  try {
    return compileValidIndex(index, columns, tools);
  } catch (error) {
    if (error instanceof ClickHouseError && error.errorName !== 'UNKNOWN_IDENTIFIER' && error.errorName !== 'ILLEGAL_AGGREGATION') {
      throw new ClickHouseError(error.errorName, `${error.message.replace(/\.$/, '')}: When validating secondary index ${forceQuoteName(index.name)}.`);
    }
    throw error;
  }
}

function compileValidIndex(index: IndexDeclaration, columns: ReadonlyMap<string, DataType>, tools: ExpressionTools): MinMaxIndexDefinition {
  const { name, key: { expression, sql } } = index;
  const type = index.type.toLowerCase();
  const incorrect = (message: string) => new ClickHouseError('INCORRECT_QUERY', message);
  const text = expressionText(sql);
  if (!INDEX_TYPES.includes(type)) throw incorrect(`Unknown Index type '${index.type}'. Available index types: ${INDEX_TYPES.join(', ')}`);
  if (tools.hasAggregate(expression)) throw wrongAggregate(text);
  const read = tools.columns(expression, columns);
  const missing = read.filter((column) => !columns.has(column));
  if (missing.length > 0) throw missingColumns(missing, keyElements(sql).join(', '), columns.keys());
  if (read.length === 0) throw incorrect(`Secondary index '${name}' cannot contain constants`);
  checkDeterministic(expression, `secondary index '${name}'`, tools);
  const elements = keyElements(sql);
  if (new Set(elements).size !== elements.length && tools.setting('allow_suspicious_indices') !== true) throw duplicateKey();
  const args = index.arguments;
  const numbers = () => args.map((argument) => {
    if (argument.expression.kind !== 'literal' || typeof argument.expression.value !== 'number') throw bad('Index argument must be a number');
    return argument.expression.value;
  });
  const typeSql = type + (args.length === 0 ? '' : `(${args.map((argument) => expressionText(argument.sql)).join(', ')})`);
  const common = {
    name, column: expression.kind === 'identifier' ? expression.name : '', granularity: index.granularity ?? 1, typeSql, expressionSql: sql,
    ...(expression.kind === 'identifier' ? {} : { expression: sql }),
  };
  const valueType = tools.type(expression, columns);
  switch (type) {
    case 'minmax': return common;
    case 'set': {
      if (args.length !== 1) throw incorrect('Set index must have exactly one argument');
      const [parameter] = numbers();
      if (!Number.isSafeInteger(parameter) || parameter! < 0) throw incorrect('Set index argument must be positive integer');
      return { ...common, type, parameter: parameter! };
    }
    case 'bloom_filter': {
      if (args.length > 1) throw bad('BloomFilter index cannot have more than one parameter');
      const [argument] = args;
      const rate = argument?.expression.kind === 'literal' ? argument.expression.value : undefined;
      if (argument !== undefined && (typeof rate !== 'number' || rate < 0 || rate > 1)) {
        throw bad('The BloomFilter false positive must be a double number between 0 and 1');
      }
      if (valueType !== undefined && (isMapDataType(valueType) || isVariantDataType(valueType) || isJsonDataType(valueType))) {
        throw new ClickHouseError('ILLEGAL_COLUMN', `Unexpected type ${valueType} of bloom filter index`);
      }
      return { ...common, type, ...(typeof rate === 'number' ? { parameter: rate } : {}) };
    }
    case 'ngrambf_v1':
    case 'tokenbf_v1':
    case 'sparse_grams': {
      const count = type === 'ngrambf_v1' ? 4 : type === 'tokenbf_v1' ? 3 : 5;
      if (args.length !== count && !(type === 'sparse_grams' && args.length === 6)) {
        throw bad(`\`${type.replace('_v1', '')}\` index must have exactly ${count} arguments`);
      }
      if (valueType !== undefined && !NGRAM_TYPES.test(valueType)) {
        throw bad('Ngram and token bloom filter indexes can only be used with column types `String`, `FixedString`, `LowCardinality(String)`, ' +
          '`LowCardinality(FixedString)`, `Array(String)` or `Array(FixedString)`');
      }
      const values = numbers();
      const [sizeBytes, hashFunctions, seed] = values.slice(-3);
      const tokenizerArguments = values.slice(0, -3);
      if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) throw bad('All parameters of the index must be unsigned integers');
      if (sizeBytes! < 1 || sizeBytes! > 2 ** 30) throw bad('The size of a bloom filter must be between 1 and 1073741824 bytes');
      if (hashFunctions! < 1) throw bad('The number of hash functions of a bloom filter cannot be zero');
      const tokenizer = type === 'ngrambf_v1' ? parseTextTokenizer('ngrams', tokenizerArguments) :
        type === 'sparse_grams' ? parseTextTokenizer('sparseGrams', tokenizerArguments) : parseTextTokenizer();
      return { ...common, type, textBloom: { tokenizer, sizeBytes: sizeBytes!, hashFunctions: hashFunctions!, seed: seed! } };
    }
    case 'text': return { ...common, ...compileTextIndex(args), granularity: 100_000_000 };
    case 'hypothesis':
      throw new ClickHouseError('ILLEGAL_INDEX', "Index of type 'hypothesis' is no longer supported. Please drop the index");
    default:
      throw new ClickHouseError('NOT_IMPLEMENTED', `Indexes of the type ${type} are not supported`);
  }
}

function compileTextIndex(args: readonly SqlExpression[]): Partial<MinMaxIndexDefinition> {
  const options = new Map<string, SqlExpression>();
  for (const { expression, sql } of args) {
    if (expression.kind !== 'binary' || expression.operator !== '=' || expression.left.kind !== 'identifier') {
      throw bad(`Cannot parse text index argument '${sql}'. Expected 'name = value'`);
    }
    const name = expression.left.name.toLowerCase();
    if (options.has(name)) throw bad(`Text index argument '${name}' is specified more than once`);
    if (!['tokenizer', 'preprocessor', 'postprocessor', 'dictionary_block_size', 'posting_list_block_size'].includes(name)) {
      throw bad(`Unexpected text index arguments: ${name}`);
    }
    options.set(name, { expression: expression.right, sql: sql.slice(sql.indexOf('=') + 1).trim() });
  }
  const tokenizer = options.get('tokenizer');
  if (tokenizer === undefined) throw bad("Text index argument 'tokenizer' is required");
  const size = (name: string): number | undefined => {
    const value = options.get(name)?.expression;
    if (value === undefined) return undefined;
    if (value.kind !== 'literal' || typeof value.value !== 'number' || !Number.isSafeInteger(value.value) || value.value < 1) {
      throw bad(`Text index argument '${name}' must be greater than 0`);
    }
    return value.value;
  };
  const dictionarySize = size('dictionary_block_size');
  const postingSize = size('posting_list_block_size');
  const preprocessor = options.get('preprocessor')?.sql;
  const postprocessor = options.get('postprocessor')?.sql;
  return {
    type: 'text', textTokenizer: textTokenizerSpec(tokenizer.expression), textTokenizerSql: tokenizer.sql,
    ...(preprocessor === undefined ? {} : { textPreprocessor: preprocessor }),
    ...(postprocessor === undefined ? {} : { textPostprocessor: postprocessor }),
    ...(dictionarySize === undefined ? {} : { textDictionaryBlockSize: dictionarySize }),
    ...(postingSize === undefined ? {} : { textPostingListBlockSize: postingSize }),
  };
}

function textTokenizerSpec(expression: Expression): TextTokenizer {
  const argument = (node: Expression): unknown => {
    if (node.kind === 'literal') return node.value;
    if (node.kind === 'identifier' && expression.kind === 'function' && ['chinese', 'icu'].includes(expression.originalName ?? expression.name)) {
      return node.name;
    }
    if (node.kind === 'function' && node.name === 'array' && node.arrayLiteral) return node.arguments.map(argument);
    if (node.kind === 'unary' && node.operator === '-') {
      const value = argument(node.operand);
      if (typeof value === 'number' || typeof value === 'bigint') return -Number(value);
    }
    throw bad('Tokenizer arguments must be literals');
  };
  if (expression.kind === 'literal' && typeof expression.value === 'string') return parseTextTokenizer(expression.value);
  if (expression.kind === 'identifier') return parseTextTokenizer(expression.name);
  if (expression.kind === 'function') {
    return parseTextTokenizer(expression.originalName ?? expression.name, expression.arguments.map(argument));
  }
  throw bad('Invalid text tokenizer');
}

function wrongAggregate(text: string): ClickHouseError {
  return new ClickHouseError('ILLEGAL_AGGREGATION', `Aggregate function ${text} is found in wrong place in query: While processing ${text}.`);
}

function duplicateKey(): ClickHouseError {
  return bad('Primary key or secondary index contains a duplicate expression. To suppress this exception, rerun the command with setting ' +
    "'allow_suspicious_indices = 1'");
}

function checkDeterministic(expression: Expression, place: string, tools: ExpressionTools): void {
  if (!tools.isVolatile(expression)) return;
  let part = expression;
  // The message names the smallest part that is not deterministic.
  for (let inner: Expression | undefined = part; inner !== undefined;) {
    part = inner;
    inner = part.kind === 'function' ? part.arguments.find((argument) => tools.isVolatile(argument)) :
      part.kind === 'binary' ? [part.left, part.right].find((argument) => tools.isVolatile(argument)) : undefined;
  }
  const text = part.kind === 'function' ? `${part.originalName ?? part.name}()` : 'the expression';
  throw bad(`Expression must be deterministic but it contains non-deterministic part \`${text}\`: for ${place}.`);
}

interface CompiledKeys {
  readonly orderBy: readonly string[];
  readonly primaryKey?: readonly string[];
  readonly sampleBy?: string;
  readonly partitionBy?: PartitionExpression;
}

/** Checks the keys of a MergeTree table and returns their expressions. */
export function compileKeys(
  storage: StorageDeclaration, columns: ReadonlyMap<string, DataType>, settings: ReadonlyMap<string, unknown>, tools: ExpressionTools,
): CompiledKeys {
  const allowNullable = settings.get('allow_nullable_key') === true;
  const key = (sql: string, title: 'Sorting' | 'Primary' | 'Partition'): readonly string[] => {
    const elements = rawKeyElements(sql);
    if (elements.some((element) => element.descending)) {
      throw new ClickHouseError('NOT_IMPLEMENTED', 'Sorting keys in descending order are not supported');
    }
    const all = elements.map((element) => element.sql);
    all.forEach((element) => checkKeyElement(element, all, title, columns, allowNullable, tools));
    return all;
  };
  const orderBy = key(storage.orderBy ?? storage.primaryKey ?? 'tuple()', 'Sorting');
  const texts = orderBy.map(expressionText);
  if (new Set(texts).size !== texts.length && tools.setting('allow_suspicious_indices') !== true) throw duplicateKey();
  const primaryKey = storage.primaryKey === undefined ? undefined : key(storage.primaryKey, 'Primary');
  if (primaryKey !== undefined) {
    if (primaryKey.length > orderBy.length) {
      throw bad(`Primary key must be a prefix of the sorting key, but its length: ${primaryKey.length} is greater than the sorting key length: ` +
        `${orderBy.length}.`);
    }
    primaryKey.forEach((element, index) => {
      if (expressionText(element) !== texts[index]) {
        throw bad(`Primary key must be a prefix of the sorting key, but the column in the position ${index} is ${texts[index]}, not ` +
          `${expressionText(element)}.`);
      }
    });
  }
  const { sampleBy } = storage;
  if (sampleBy !== undefined) {
    const primary = (primaryKey ?? orderBy).map(expressionText);
    if (!primary.includes(expressionText(sampleBy)) && settings.get('compatibility_allow_sampling_expression_not_in_primary_key') !== true) {
      throw bad('Sampling expression must be present in the primary key.');
    }
    const type = tools.type(tools.parse(sampleBy), columns);
    if (type !== undefined && !/^UInt(?:8|16|32|64)$/.test(type)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_COLUMN_FOR_FILTER',
        `Invalid sampling column type in storage parameters: ${type}. Must be one unsigned integer type.`);
    }
  }
  const partitionBy = storage.partitionBy === undefined ? undefined : partitionExpression(storage.partitionBy, columns, tools);
  if (storage.partitionBy !== undefined) {
    for (const element of key(storage.partitionBy, 'Partition')) {
      if (/^B?Float/.test(tools.type(tools.parse(element), columns) ?? '') && settings.get('allow_floating_point_partition_key') !== true) {
        throw bad(`Floating point partition key is not supported: ${expressionText(element)}.`);
      }
    }
  }
  return {
    orderBy,
    ...(primaryKey === undefined ? {} : { primaryKey }),
    ...(sampleBy === undefined ? {} : { sampleBy }),
    ...(partitionBy === undefined ? {} : { partitionBy }),
  };
}

function partitionExpression(sql: string, columns: ReadonlyMap<string, DataType>, tools: ExpressionTools): PartitionExpression | undefined {
  if (keyText(sql) === 'tuple()') return { kind: 'expression', column: '', expression: 'tuple()', tuple: true };
  const elements = rawKeyElements(sql);
  // A single element in parentheses is no tuple.
  const single = elements.length === 1 && !/^tuple\b/i.test(sql.trim()) ? elements[0]!.sql : undefined;
  const expression = tools.parse(single ?? sql);
  if (expression.kind === 'identifier' && columns.has(expression.name)) return { kind: 'column', column: expression.name };
  return { kind: 'expression', column: '', expression: single ?? sql };
}

function containsNullable(type: DataType): boolean {
  if (isArrayDataType(type)) return containsNullable(arrayElementDataType(type));
  if (isMapDataType(type)) return mapKeyValueDataTypes(type).some(containsNullable);
  if (isTupleDataType(type)) return tupleFields(type).some((field) => containsNullable(field.type));
  return isNullableValueType(type);
}

function checkKeyElement(
  sql: string, all: readonly string[], title: 'Sorting' | 'Primary' | 'Partition', columns: ReadonlyMap<string, DataType>, allowNullable: boolean,
  tools: ExpressionTools,
): void {
  const expression = tools.parse(sql);
  const text = expressionText(sql);
  if (tools.hasSubquery(expression)) throw bad('Key expressions cannot contain subqueries.');
  if (tools.hasAggregate(expression)) throw wrongAggregate(text);
  const read = tools.columns(expression, columns);
  const missing = read.filter((name) => !columns.has(name));
  if (missing.length > 0) throw missingColumns(missing, all.map(expressionText).join(', '), columns.keys());
  checkDeterministic(expression, `${title} key`, tools);
  if (read.length === 0) throw new ClickHouseError('ILLEGAL_COLUMN', `${title} key cannot contain constants, but \`${text}\` is one.`);
  const type = tools.type(expression, columns);
  if (type === undefined) return;
  if (isVariantDataType(type) || type === 'Dynamic' || isJsonDataType(type)) {
    throw new ClickHouseError('DATA_TYPE_CANNOT_BE_USED_IN_KEY', 'Column with type Variant/Dynamic/JSON is not allowed in key expression. Consider ' +
      "using a subcolumn with a specific data type instead (for example 'column.Int64' or 'json.some.path.:Int64' if its a JSON path subcolumn) " +
      'or casting this column to a specific data type.');
  }
  if (isAggregateFunctionDataType(type)) {
    throw new ClickHouseError('DATA_TYPE_CANNOT_BE_USED_IN_KEY', `Column \`${text}\` with type ${type} is not allowed in key expression, it's not ` +
      'comparable.');
  }
  if (!allowNullable && containsNullable(type)) {
    throw new ClickHouseError('ILLEGAL_COLUMN', `${title} key contains nullable column \`${text}\` of type ${type}, but merge tree setting ` +
        '`allow_nullable_key` is disabled.');
  }
  if (title !== 'Partition' && (isArrayDataType(type) || isMapDataType(type))) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Columns of the type ${type} in the sorting key are not supported`);
  }
}

/** Checks the names of indexes, constraints and projections. */
export function checkElementNames(elements: Readonly<Record<'indexes' | 'constraints' | 'projections', readonly { readonly name: string }[]>>): void {
  const duplicate = (items: readonly { readonly name: string }[]) =>
    items.find((item, index) => items.findIndex((other) => other.name === item.name) !== index)?.name;
  const index = duplicate(elements.indexes);
  if (index !== undefined) {
    throw new ClickHouseError('ILLEGAL_INDEX', `Duplicated index name ${index} is not allowed. Please use a different index name.`);
  }
  const constraint = duplicate(elements.constraints);
  if (constraint !== undefined) throw new ClickHouseError('INCORRECT_QUERY', `Constraint \`${constraint}\` is declared more than once.`);
  const projection = duplicate(elements.projections);
  if (projection !== undefined) {
    throw new ClickHouseError('ILLEGAL_PROJECTION', `Cannot add projection ${projection}: projection with this name already exists.`);
  }
}

export function checkConstraint(
  constraint: TableElements['constraints'][number], columns: ReadonlyMap<string, DataType>, tools: ExpressionTools,
): void {
  const expression = tools.parse(constraint.expression);
  if (tools.hasAggregate(expression)) throw wrongAggregate(expressionText(constraint.expression));
  const missing = tools.columns(expression, columns).filter((name) => !columns.has(name));
  if (missing.length > 0) {
    throw missingColumns(missing, `${constraint.name} ${constraint.kind} ${expressionText(constraint.expression)}`, columns.keys());
  }
}

/** The settings that the storage works with. */
export function storageSettings(engine: TableEngine, storage: StorageDeclaration): Partial<TableDefinition> {
  const values = tableSettingValues(engine, storage.settings ?? []);
  const integer = (name: string): number | undefined => {
    const value = values.get(name);
    if (value === undefined) return undefined;
    const number = Number(value);
    if (!Number.isSafeInteger(Math.trunc(number))) throw new ClickHouseError('NOT_IMPLEMENTED', `The value of the setting ${name} is too large`);
    return Math.trunc(number);
  };
  const flag = (name: string) => values.has(name) ? values.get(name) === true : undefined;
  if (engine === 'Set') return definedValues({ setPersistent: flag('persistent') });
  if (engine === 'Memory') return definedValues({ minRowsToKeep: integer('min_rows_to_keep'), maxRowsToKeep: integer('max_rows_to_keep') });
  if (!isMergeTreeEngine(engine)) return {};
  return definedValues({
    indexGranularity: integer('index_granularity') ?? 8192,
    nonReplicatedDeduplicationWindow: integer('non_replicated_deduplication_window'),
    mergeWithTtlTimeout: integer('merge_with_ttl_timeout'),
    materializeTtlRecalculateOnly: flag('materialize_ttl_recalculate_only'),
    ttlOnlyDropParts: flag('ttl_only_drop_parts'),
  });
}

export function definedValues<Value extends object>(value: Value): { [Key in keyof Value]: Exclude<Value[Key], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as { [Key in keyof Value]: Exclude<Value[Key], undefined> };
}
