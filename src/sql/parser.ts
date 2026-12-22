import {
  exactNumericLiteral,
  isExactNumericLiteral,
  aggregateFunctionDataType,
  isExactQuantileFunction,
  isReservoirQuantileFunction,
  isTDigestQuantileFunction,
  isTimingQuantileFunction,
  isDeterministicQuantileFunction,
  isDDQuantileFunction,
  isGKQuantileFunction,
  isBFloat16QuantileFunction,
  isPrometheusHistogramQuantileFunction,
  nestedAggregateInfo,
  conditionalAggregateBase,
  isWeightedExactQuantileFunction,
  normalizeAggregateFunctionAlias,
  isDataType,
  isVariantDataType,
  mapDataType,
  simpleAggregateFunctionDataType,
  tupleDataType,
  variantDataType,
  type CompressionCodec,
  type ColumnDefinition,
  type AggregateFunctionParameter,
  type ColumnDefaultKind,
  type DataType,
  type DictionaryDefinition,
  type DictionaryLayout,
  type ExactNumericLiteral,
  type JoinTableDefinition,
  type MinMaxIndexDefinition,
  type PartitionExpression,
  type PartitionValue,
  type TableTtlRule,
  type TableEngine,
} from '../storage/types.js';
import type { AccessPrivilege } from '../storage/access-control.js';
import { BACKGROUND_ACTIONS, type BackgroundAction } from '../storage/background-actions.js';
import { parseTextTokenizer, type TextTokenizer } from '../storage/text-tokenizer.js';
import { decimalTypeForPrecision } from '../storage/decimal.js';
import { DEFAULT_JSON_DATA_TYPE_OPTIONS, parseJsonDataTypeOptions } from '../storage/json-data.js';
import { quoteClickHouseString } from '../storage/text-escaping.js';
import { parseAggregateParameterList } from '../storage/aggregate-parameters.js';
import { parseExplainAstHeader } from './explain-ast.js';
import { parseExplainSyntaxHeader } from './explain-syntax.js';
import { settingDefinition } from './settings-catalog.js';
import { enumDataType } from '../storage/enums.js';
import type { EnumTypeName, EnumValueDefinition } from '../storage/enums.js';
import type {
  ArrayJoinClause,
  Expression,
  CommonTableExpression,
  JoinClause,
  JoinStrictness,
  JoinType,
  MergeTableFunction,
  InsertExpression,
  InsertValue,
  InterpolateClause,
  InterpolateItem,
  LimitByClause,
  MutationAssignment,
  NumbersTableFunction,
  RemoteTableFunction,
  InsertTableFunction,
  SelectTableFunction,
  OrderItem,
  QuerySetting,
  SelectItem,
  SelectModifier,
  SelectStatement,
  SampleClause,
  SetOperationOperator,
  Statement,
  UnionBranch,
  UnionMode,
  WithExpressionDefinition,
  WindowDefinition,
  WindowFrame,
  WindowFrameBound,
  WindowIntervalUnit,
  WindowSpecification,
} from './ast.js';
import { DEFAULT_INSERT_VALUE } from './ast.js';
import { tokenize, type Token } from './lexer.js';

const SELECT_ALIAS_KEYWORDS = new Set([
  'FROM', 'PREWHERE', 'WHERE', 'GROUP', 'HAVING', 'WINDOW', 'QUALIFY', 'ORDER', 'LIMIT', 'OFFSET',
  'SETTINGS', 'FORMAT', 'UNION', 'INTERSECT', 'EXCEPT', 'INTO', 'WITH', 'FETCH', 'JOIN', 'ON', 'USING',
  'AND', 'OR', 'NOT', 'IS', 'IN', 'LIKE', 'ILIKE', 'BETWEEN',
]);

export function parseStatement(sql: string): Statement {
  const explain = parseExplainAstHeader(sql) ?? parseExplainSyntaxHeader(sql);
  if (explain !== undefined) return explain;
  const parser = new Parser(tokenize(sql), sql);
  const statement = parser.parse();
  parser.finish();
  return statement;
}

interface DivisionRewrite {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
  readonly wrapStart?: number;
  readonly wrapEnd?: number;
}

export function rewriteExactDivision(sql: string): string {
  if (parseExplainAstHeader(sql) !== undefined || parseExplainSyntaxHeader(sql) !== undefined) return sql;
  const rewrites = new Map<number, DivisionRewrite>();
  const parser = new Parser(tokenize(sql), sql, false, rewrites);
  parser.parse();
  parser.finish();
  if (rewrites.size === 0) return sql;
  const events = new Map<number, { prefixes: number; suffixes: number; replacement?: DivisionRewrite }>();
  const event = (position: number) => {
    let item = events.get(position);
    if (item === undefined) {
      item = { prefixes: 0, suffixes: 0 };
      events.set(position, item);
    }
    return item;
  };
  for (const rewrite of rewrites.values()) {
    event(rewrite.start).replacement = rewrite;
    if (rewrite.wrapStart !== undefined) event(rewrite.wrapStart).prefixes++;
    if (rewrite.wrapEnd !== undefined) event(rewrite.wrapEnd).suffixes++;
  }
  let output = '';
  let cursor = 0;
  for (const [position, item] of [...events].sort(([left], [right]) => left - right)) {
    output += sql.slice(cursor, position) + ')'.repeat(item.suffixes) + 'divideExact('.repeat(item.prefixes);
    cursor = position;
    if (item.replacement !== undefined) {
      output += item.replacement.replacement;
      cursor = item.replacement.end;
    }
  }
  return output + sql.slice(cursor);
}

export function qualifySelectTables(sql: string, database: string): string {
  const parser = new Parser(tokenize(sql), sql, true);
  const statement = parser.parse();
  parser.finish();
  if (statement.kind !== 'select') throw new Error('Expected a SELECT query');
  return parser.qualifyTables(database);
}

function textTokenizerSpec(expression: Expression): TextTokenizer {
  const argument = (node: Expression): unknown => {
    if (node.kind === 'literal') return node.value;
    if (node.kind === 'identifier' && (expression.kind === 'function' &&
        ['chinese', 'icu'].includes(expression.originalName ?? expression.name))) return node.name;
    if (node.kind === 'function' && node.name === 'array' && node.arrayLiteral) return node.arguments.map(argument);
    if (node.kind === 'unary' && node.operator === '-') {
      const value = argument(node.operand);
      if (typeof value === 'number' || typeof value === 'bigint') return -Number(value);
    }
    throw new Error('Tokenizer arguments must be literals');
  };
  if (expression.kind === 'literal' && typeof expression.value === 'string') return parseTextTokenizer(expression.value);
  if (expression.kind === 'identifier') return parseTextTokenizer(expression.name);
  if (expression.kind === 'function') {
    return parseTextTokenizer(expression.originalName ?? expression.name, expression.arguments.map(argument));
  }
  throw new Error('Invalid text tokenizer');
}

export function parseExpression(sql: string): Expression {
  const parser = new Parser(tokenize(sql), sql);
  const expression = parser.parseExpressionOnly();
  parser.finish();
  return expression;
}

export function parseDataType(sql: string): DataType {
  const parser = new Parser(tokenize(sql), sql);
  const type = parser.parseTypeOnly();
  parser.finish();
  return type;
}

function canonicalJsonType(type: string): DataType {
  const options = parseJsonDataTypeOptions(type);
  if (options === undefined) throw new Error(`Invalid JSON data type ${type}`);
  const compare = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
  const pathName = (path: string, typed = false): string => {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(path) && (!typed || path.toUpperCase() !== 'SKIP')) return path;
    const escapes: Readonly<Record<string, string>> = {
      '\0': '\\0', '\x07': '\\a', '\b': '\\b', '\x1b': '\\e', '\f': '\\f', '\n': '\\n',
      '\r': '\\r', '\t': '\\t', '\v': '\\v', '\\': '\\\\', '`': '\\`',
    };
    return '`' + path.replace(/[\x00-\x1f\\`]/g, (char) =>
      escapes[char] ?? '\\x' + char.charCodeAt(0).toString(16).padStart(2, '0')) + '`';
  };
  const arguments_: string[] = [];
  if (options.maxDynamicTypes !== DEFAULT_JSON_DATA_TYPE_OPTIONS.maxDynamicTypes) arguments_.push(`max_dynamic_types=${options.maxDynamicTypes}`);
  if (options.maxDynamicPaths !== DEFAULT_JSON_DATA_TYPE_OPTIONS.maxDynamicPaths) arguments_.push(`max_dynamic_paths=${options.maxDynamicPaths}`);
  for (const hint of [...options.typedPaths].sort((a, b) => compare(a.path, b.path))) {
    arguments_.push(`${hint.shared ? 'SHARED ' : ''}${pathName(hint.path, true)} ${parseDataType(hint.type)}`);
  }
  for (const path of [...options.skippedPaths].sort(compare)) arguments_.push(`SKIP ${pathName(path)}`);
  for (const pattern of [...options.skippedPathRegexps].sort(compare)) {
    arguments_.push('SKIP REGEXP ' + quoteClickHouseString(pattern).toString('utf8'));
  }
  return (arguments_.length === 0 ? 'JSON' : `JSON(${arguments_.join(', ')})`) as DataType;
}

export function parseColumnStructure(sql: string): readonly {
  readonly name: string;
  readonly type: DataType;
  readonly defaultKind?: ColumnDefaultKind;
  readonly defaultExpression?: string;
}[] {
  const parser = new Parser(tokenize(sql), sql);
  const columns = parser.parseColumnListOnly(false);
  parser.finish();
  return columns;
}

class Parser {
  private position = 0;
  private readonly inlineAliasScopes: WithExpressionDefinition[][] = [];
  private readonly groupedAliases = new WeakMap<Expression, WithExpressionDefinition>();
  private readonly tableScopes: Set<string>[] = [];
  private readonly tableReferences: { position: number; name: string; scopes: readonly Set<string>[] }[] = [];

  constructor(
    private readonly tokens: readonly Token[],
    private readonly sourceSql: string,
    private readonly captureTables = false,
    private readonly divisionRewrites?: Map<number, DivisionRewrite>,
  ) {}

  qualifyTables(database: string): string {
    const prefix = '`' + database.replaceAll('`', '``') + '`.';
    let sql = this.sourceSql;
    for (const reference of [...this.tableReferences].sort((left, right) => right.position - left.position)) {
      if (reference.scopes.some((scope) => scope.has(reference.name))) continue;
      sql = sql.slice(0, reference.position) + prefix + sql.slice(reference.position);
    }
    return sql;
  }

  parseTypeOnly(): DataType {
    return this.dataType();
  }

  parseColumnListOnly(pinVersionedAggregates = true): ReturnType<Parser['parseColumnDefinition']>[] {
    const columns = [this.parseColumnDefinition(pinVersionedAggregates)];
    while (this.consumeSymbol(',')) columns.push(this.parseColumnDefinition(pinVersionedAggregates));
    if (new Set(columns.map((column) => column.name)).size !== columns.length) {
      throw this.error('Column names must be unique');
    }
    return columns;
  }

  private parseViewColumns(): readonly Pick<ColumnDefinition, 'name' | 'type'>[] | undefined {
    if (!this.consumeSymbol('(')) return undefined;
    const columns = this.parseColumnListOnly();
    this.expectSymbol(')');
    if (columns.some((column) => column.codec !== undefined || column.defaultKind !== undefined)) {
      throw this.error('View column declarations support names and types');
    }
    return columns.map(({ name, type }) => ({ name, type }));
  }

  parse(): Statement {
    const statement = this.parseCore();
    if (['createDatabase', 'dropDatabase', 'createTable', 'createView', 'createMaterializedView', 'dropTable', 'dropView', 'truncateTable', 'renameTable'].includes(statement.kind)) {
      let result = statement;
      for (let clause = 0; clause < 2; clause++) {
        if (result.outputFormat === undefined && this.consumeWord('FORMAT')) {
          result = { ...result, outputFormat: this.identifier() };
        } else if (result.querySettings === undefined && this.consumeWord('SETTINGS')) {
          result = { ...result, querySettings: this.parseQuerySettings() };
        } else break;
      }
      return result;
    }
    return statement;
  }

  private parseCore(): Statement {
    if (this.consumeWord('EXPLAIN')) return this.parseExplain();
    if (this.consumeWord('CREATE')) return this.parseCreate();
    if (this.consumeWord('ALTER')) return this.parseAlter();
    if (this.consumeWord('DROP')) return this.parseDrop();
    if (this.consumeWord('GRANT')) return this.parseGrant();
    if (this.consumeWord('REVOKE')) return this.parseRevoke();
    if (this.consumeWord('UPDATE')) return this.parseUpdate();
    if (this.consumeWord('DELETE')) return this.parseDelete();
    if (this.consumeWord('SET')) return this.parseSet();
    if (this.consumeWord('TRUNCATE')) return this.parseTruncate();
    if (this.consumeWord('RENAME')) return this.parseRename();
    if (this.consumeWord('SHOW')) return this.parseShow();
    if (this.consumeWord('DESCRIBE') || this.consumeWord('DESC')) return this.parseDescribe();
    if (this.consumeWord('INSERT')) return this.parseInsert();
    if (this.consumeWord('WITH')) return this.parseWithSelect();
    if (this.consumeWord('SELECT')) return this.parseSelect();
    if (this.consumeSymbol('(')) return this.parseGroupedSelect();
    if (this.consumeWord('OPTIMIZE')) return this.parseOptimize();
    if (this.consumeWord('SYSTEM')) return this.parseSystem();
    if (this.consumeWord('KILL')) return this.parseKillMutation();
    throw this.error('Expected CREATE, ALTER, DROP, RENAME, GRANT, REVOKE, UPDATE, DELETE, SET, TRUNCATE, SHOW, DESCRIBE, INSERT, EXPLAIN, SYSTEM, KILL, WITH, or SELECT');
  }

  private parseKillMutation(): Statement {
    this.expectWord('MUTATION');
    let clusterName: string | undefined;
    if (this.consumeWord('ON')) {
      this.expectWord('CLUSTER');
      clusterName = this.engineStringOrIdentifier();
    }
    this.expectWord('WHERE');
    const start = this.peek().position;
    const where = this.expression();
    const whereSql = this.sourceSql.slice(start, this.peek().position).trim();
    const test = this.consumeWord('TEST');
    if (!test && !this.consumeWord('SYNC')) this.consumeWord('ASYNC');
    let format: string | undefined;
    let settings: readonly QuerySetting[] | undefined;
    for (let clause = 0; clause < 2; clause++) {
      if (format === undefined && this.consumeWord('FORMAT')) format = this.identifier();
      else if (settings === undefined && this.consumeWord('SETTINGS')) settings = this.parseQuerySettings();
      else break;
    }
    return { kind: 'killMutation', where, whereSql, test,
      ...(clusterName === undefined ? {} : { clusterName }),
      ...(format === undefined ? {} : { format }),
      ...(settings === undefined ? {} : { settings }) };
  }

  private parseExplain(): Statement {
    const mode = this.consumeWord('PIPELINE') ? 'pipeline' : this.consumeWord('ESTIMATE') ? 'estimate' : 'plan';
    if (mode === 'plan') this.consumeWord('PLAN');
    if (['AST', 'SYNTAX', 'QUERY', 'ANALYZE', 'TABLE'].some((word) => this.matchWord(word))) {
      throw this.error(`EXPLAIN ${this.peek().text.toUpperCase()} is not supported`);
    }
    const options = mode === 'estimate' || this.matchWord('SELECT') || this.matchWord('WITH') || this.matchSymbol('(')
      ? [] : this.parseQuerySettings();
    return { kind: 'explain', mode, options, query: this.parseSelectQuery() };
  }

  private parseSet(): Statement {
    const settings: QuerySetting[] = [];
    do {
      const name = this.identifier();
      if (!this.consumeOperator('=')) throw this.error('Expected = after setting name');
      settings.push({ name, value: this.expression() });
    } while (this.consumeSymbol(','));
    return { kind: 'setSettings', settings };
  }

  parseExpressionOnly(): Expression {
    return this.expression();
  }

  private parseCreate(): Statement {
    const orReplace = this.consumeWord('OR');
    if (orReplace) this.expectWord('REPLACE');
    if (this.consumeWord('FUNCTION')) {
      const ifNotExists = this.consumeIfNotExists();
      if (orReplace && ifNotExists) throw this.error('OR REPLACE and IF NOT EXISTS cannot be combined');
      const name = this.identifier();
      this.expectWord('AS');
      const start = this.peek().position;
      const lambda = this.expression();
      const lambdaSql = this.sourceSql.slice(start, this.peek().position).trim();
      if (lambda.kind !== 'lambda') throw this.error('Expected a lambda function');
      return { kind: 'createFunction', name, ifNotExists, orReplace, lambda, lambdaSql };
    }
    if (this.consumeWord('USER')) {
      if (orReplace) throw this.error('OR REPLACE is not supported for users');
      const ifNotExists = this.consumeIfNotExists();
      const name = this.identifier();
      let password: string | undefined;
      if (this.consumeWord('IDENTIFIED')) {
        this.expectWord('BY');
        password = this.stringLiteral();
      }
      return { kind: 'createUser', name, ifNotExists, ...(password === undefined ? {} : { password }) };
    }
    if (this.consumeWord('ROLE')) {
      if (orReplace) throw this.error('OR REPLACE is not supported for roles');
      const ifNotExists = this.consumeIfNotExists();
      return { kind: 'createRole', name: this.identifier(), ifNotExists };
    }
    if (this.consumeWord('DATABASE')) {
      if (orReplace) throw this.error('OR REPLACE is only supported for views');
      const ifNotExists = this.consumeIfNotExists();
      const name = this.identifier();
      let clusterName: string | undefined;
      if (this.consumeWord('ON')) {
        this.expectWord('CLUSTER');
        clusterName = this.identifier();
      }
      return {
        kind: 'createDatabase',
        name,
        ifNotExists,
        ...(clusterName === undefined ? {} : { clusterName }),
      };
    }
    if (this.consumeWord('DICTIONARY')) return this.parseCreateDictionary(orReplace);
    if (this.consumeWord('MATERIALIZED')) {
      if (orReplace) throw this.error('OR REPLACE is not supported for materialized views');
      this.expectWord('VIEW');
      const ifNotExists = this.consumeIfNotExists();
      const targetName = this.qualifiedName();
      let clusterName: string | undefined;
      if (this.consumeWord('ON')) {
        this.expectWord('CLUSTER');
        clusterName = this.engineStringOrIdentifier();
      }
      let target: { database?: string; name: string } | undefined;
      let engine: TableEngine | undefined;
      let versionColumn: string | undefined;
      let deletedColumn: string | undefined;
      let summingColumns: string[] | undefined;
      let signColumn: string | undefined;
      let coalescingColumns: string[] | undefined;
      let minRowsToKeep: number | undefined;
      let maxRowsToKeep: number | undefined;
      let partitionBy: PartitionExpression | undefined;
      let primaryKey: string[] | undefined;
      let orderBy: string[] | undefined;
      let sampleBy: string | undefined;
      let indexGranularity = 8192;
      if (this.consumeWord('TO')) {
        const parsedTarget = this.qualifiedName();
        target = {
          ...(parsedTarget.database === undefined ? {} : { database: parsedTarget.database }),
          name: parsedTarget.name,
        };
      }
      const columns = this.parseViewColumns();
      const definitionStart = this.peek().position;
      if (target === undefined && (this.matchWord('AS') || this.matchWord('POPULATE'))) {
        engine = 'MergeTree';
        orderBy = [];
      } else if (target === undefined) {
        this.expectWord('ENGINE');
        this.consumeOperator('=');
        const engineName = this.identifier().toUpperCase();
        if (
          engineName !== 'MERGETREE' && engineName !== 'REPLACINGMERGETREE' &&
          engineName !== 'SUMMINGMERGETREE' && engineName !== 'COLLAPSINGMERGETREE' &&
          engineName !== 'VERSIONEDCOLLAPSINGMERGETREE' && engineName !== 'COALESCINGMERGETREE' &&
          engineName !== 'AGGREGATINGMERGETREE' &&
          engineName !== 'MEMORY'
        ) {
          throw this.error(`Unsupported table engine ${engineName}`);
        }
        engine = engineName === 'MERGETREE'
          ? 'MergeTree'
          : engineName === 'SUMMINGMERGETREE'
            ? 'SummingMergeTree'
            : engineName === 'COLLAPSINGMERGETREE'
              ? 'CollapsingMergeTree'
              : engineName === 'VERSIONEDCOLLAPSINGMERGETREE'
                ? 'VersionedCollapsingMergeTree'
                : engineName === 'COALESCINGMERGETREE'
                  ? 'CoalescingMergeTree'
                  : engineName === 'AGGREGATINGMERGETREE'
                    ? 'AggregatingMergeTree'
                    : engineName === 'MEMORY'
                      ? 'Memory'
                      : 'ReplacingMergeTree';
        if (this.consumeSymbol('(')) {
          if (engine === 'Memory') {
            throw this.error('Memory does not accept engine arguments');
          } else if (engine === 'MergeTree') {
            this.expectSymbol(')');
          } else if (engine === 'SummingMergeTree') {
            summingColumns = this.parseEngineColumnNames();
          } else if (engine === 'CollapsingMergeTree') {
            signColumn = this.identifier();
            this.expectSymbol(')');
          } else if (engine === 'VersionedCollapsingMergeTree') {
            signColumn = this.identifier();
            this.expectSymbol(',');
            versionColumn = this.identifier();
            this.expectSymbol(')');
          } else if (engine === 'CoalescingMergeTree') {
            coalescingColumns = this.parseEngineColumnNames();
          } else if (engine === 'AggregatingMergeTree') {
            this.expectSymbol(')');
          } else if (!this.consumeSymbol(')')) {
            versionColumn = this.identifier();
            if (this.consumeSymbol(',')) deletedColumn = this.identifier();
            this.expectSymbol(')');
          }
        }
        if (engine === 'Memory') {
          if (this.consumeWord('SETTINGS')) {
            ({ minRowsToKeep, maxRowsToKeep } = this.parseMemorySettings());
          }
          orderBy = [];
        } else {
          if (this.consumeWord('PARTITION')) {
            this.expectWord('BY');
            partitionBy = this.parsePartitionExpression();
          }
          if (this.consumeWord('PRIMARY')) {
            this.expectWord('KEY');
            primaryKey = this.parseOrderKey();
          }
          if (this.consumeWord('ORDER')) {
            this.expectWord('BY');
            orderBy = this.parseOrderKey();
          } else orderBy = [];
          if (this.consumeWord('PRIMARY')) {
            if (primaryKey !== undefined) throw this.error('PRIMARY KEY can only be specified once');
            this.expectWord('KEY');
            primaryKey = this.parseOrderKey();
          }
          if (this.consumeWord('SAMPLE')) {
            this.expectWord('BY');
            sampleBy = this.parseKeyExpression();
          }
          if (this.consumeWord('SETTINGS')) {
            this.expectWord('index_granularity');
            this.consumeOperator('=');
            indexGranularity = this.numberLiteral();
            if (!Number.isSafeInteger(indexGranularity) || indexGranularity < 1) {
              throw this.error('index_granularity must be a positive integer');
            }
          }
        }
      }
      const definitionEnd = this.peek().position;
      const populate = this.consumeWord('POPULATE');
      this.expectWord('AS');
      const queryStart = this.peek().position;
      let query: SelectStatement;
      if (this.consumeWord('WITH')) query = this.parseWithSelect();
      else {
        this.expectWord('SELECT');
        query = this.parseSelect();
      }
      const querySql = this.sourceSql.slice(queryStart).trim().replace(/;\s*$/, '');
      return {
        kind: 'createMaterializedView',
        ...(targetName.database === undefined ? {} : { database: targetName.database }),
        name: targetName.name,
        ifNotExists,
        ...(clusterName === undefined ? {} : { clusterName }),
        ...(columns === undefined ? {} : { columns }),
        ...(populate ? { populate: true as const } : {}),
        ...(clusterName === undefined || engine === undefined ? {} :
          { clusterEngineSql: this.sourceSql.slice(definitionStart, definitionEnd).trim() || 'ENGINE=MergeTree ORDER BY tuple()' }),
        ...(target === undefined ? {} : { target }),
        ...(engine === undefined ? {} : { engine }),
        ...(versionColumn === undefined ? {} : { versionColumn }),
        ...(deletedColumn === undefined ? {} : { deletedColumn }),
        ...(summingColumns === undefined ? {} : { summingColumns }),
        ...(signColumn === undefined ? {} : { signColumn }),
        ...(coalescingColumns === undefined ? {} : { coalescingColumns }),
        ...(minRowsToKeep === undefined ? {} : { minRowsToKeep }),
        ...(maxRowsToKeep === undefined ? {} : { maxRowsToKeep }),
        ...(orderBy === undefined ? {} : { orderBy }),
        ...(primaryKey === undefined ? {} : { primaryKey }),
        ...(sampleBy === undefined ? {} : { sampleBy }),
        ...(partitionBy === undefined ? {} : { partitionBy }),
        indexGranularity,
        query,
        querySql,
      };
    }
    if (this.consumeWord('VIEW')) {
      const ifNotExists = this.consumeIfNotExists();
      if (orReplace && ifNotExists) {
        throw this.error('OR REPLACE cannot be combined with IF NOT EXISTS');
      }
      const target = this.qualifiedName();
      let clusterName: string | undefined;
      if (this.consumeWord('ON')) {
        this.expectWord('CLUSTER');
        clusterName = this.engineStringOrIdentifier();
      }
      const columns = this.parseViewColumns();
      this.expectWord('AS');
      const queryStart = this.peek().position;
      let query: SelectStatement;
      if (this.consumeWord('WITH')) query = this.parseWithSelect();
      else {
        this.expectWord('SELECT');
        query = this.parseSelect();
      }
      const querySql = this.sourceSql.slice(queryStart).trim().replace(/;\s*$/, '');
      return {
        kind: 'createView',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ifNotExists,
        orReplace,
        ...(clusterName === undefined ? {} : { clusterName }),
        ...(columns === undefined ? {} : { columns }),
        query,
        querySql,
      };
    }
    const temporary = this.consumeWord('TEMPORARY');
    if (!this.consumeWord('TABLE')) throw this.error('Expected DATABASE, TABLE, VIEW, or TEMPORARY TABLE after CREATE');
    if (orReplace && !temporary) throw this.error('OR REPLACE is only supported for views and temporary tables');

    const ifNotExists = this.consumeIfNotExists();
    if (orReplace && ifNotExists) throw this.error('OR REPLACE cannot be combined with IF NOT EXISTS');
    const target = this.qualifiedName();
    if (temporary && target.database !== undefined) {
      throw this.error('Temporary tables cannot specify a database');
    }
    let onClusterName: string | undefined;
    let clusterDefinitionSql: string | undefined;
    let clusterDefinitionStart: number | undefined;
    if (this.consumeWord('ON')) {
      this.expectWord('CLUSTER');
      onClusterName = this.identifier();
      clusterDefinitionStart = this.peek().position;
    }
    if (temporary && onClusterName !== undefined) {
      throw this.error('Temporary tables cannot use ON CLUSTER');
    }
    const hasColumnList = this.consumeSymbol('(');
    const columns: {
      name: string;
      type: DataType;
      codec?: CompressionCodec;
      defaultKind?: ColumnDefaultKind;
      defaultExpression?: string;
    }[] = [];
    const skipIndexes: MinMaxIndexDefinition[] = [];
    if (hasColumnList && !this.consumeSymbol(')')) {
      do {
        if (this.consumeWord('INDEX')) skipIndexes.push(this.parseMinMaxIndexDefinition());
        else columns.push(this.parseColumnDefinition());
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }

    let asTable: { database?: string; name: string } | undefined;
    if (!hasColumnList && this.consumeWord('AS')) asTable = this.qualifiedName();
    const hasEngine = this.consumeWord('ENGINE');
    if (!hasEngine && !temporary && asTable === undefined) this.expectWord('ENGINE');
    if (hasEngine) this.consumeOperator('=');
    const engineName = hasEngine ? this.identifier().toUpperCase() : 'MEMORY';
    if (
      engineName !== 'MERGETREE' && engineName !== 'REPLACINGMERGETREE' &&
      engineName !== 'SUMMINGMERGETREE' && engineName !== 'COLLAPSINGMERGETREE' &&
      engineName !== 'VERSIONEDCOLLAPSINGMERGETREE' && engineName !== 'COALESCINGMERGETREE' &&
      engineName !== 'AGGREGATINGMERGETREE' &&
      engineName !== 'REPLICATEDMERGETREE' &&
      engineName !== 'DISTRIBUTED' &&
      engineName !== 'MERGE' &&
      engineName !== 'NULL' &&
      engineName !== 'ALIAS' &&
      engineName !== 'GENERATERANDOM' &&
      engineName !== 'JOIN' &&
      engineName !== 'SET' &&
      engineName !== 'MEMORY'
    ) {
      throw this.error(`Unsupported table engine ${engineName}`);
    }
    const engine: TableEngine = engineName === 'MERGETREE'
      ? 'MergeTree'
      : engineName === 'SUMMINGMERGETREE'
        ? 'SummingMergeTree'
        : engineName === 'COLLAPSINGMERGETREE'
          ? 'CollapsingMergeTree'
          : engineName === 'VERSIONEDCOLLAPSINGMERGETREE'
            ? 'VersionedCollapsingMergeTree'
            : engineName === 'COALESCINGMERGETREE'
              ? 'CoalescingMergeTree'
              : engineName === 'AGGREGATINGMERGETREE'
                ? 'AggregatingMergeTree'
                : engineName === 'REPLICATEDMERGETREE'
                  ? 'ReplicatedMergeTree'
                  : engineName === 'MEMORY'
                    ? 'Memory'
                    : engineName === 'JOIN'
                      ? 'Join'
                      : engineName === 'SET'
                        ? 'Set'
                        : engineName === 'MERGE'
                          ? 'Merge'
                          : engineName === 'NULL'
                            ? 'Null'
                            : engineName === 'ALIAS'
                              ? 'Alias'
                            : engineName === 'GENERATERANDOM'
                              ? 'GenerateRandom'
                        : engineName === 'DISTRIBUTED'
                          ? 'Distributed'
                          : 'ReplacingMergeTree';
    let clusterName: string | undefined;
    let remoteDatabase: string | undefined;
    let remoteTable: string | undefined;
    let shardingKey: string | undefined;
    let replicationPath: string | undefined;
    let replicaName: string | undefined;
    let versionColumn: string | undefined;
    let deletedColumn: string | undefined;
    let summingColumns: string[] | undefined;
    let signColumn: string | undefined;
    let coalescingColumns: string[] | undefined;
    let minRowsToKeep: number | undefined;
    let maxRowsToKeep: number | undefined;
    let joinTable: JoinTableDefinition | undefined;
    let mergeTable: MergeTableFunction | undefined;
    let aliasTable: Expression[] | undefined;
    let randomTableFunction: import('./ast.js').GenerateRandomTableFunction | undefined;
    let setPersistent: boolean | undefined;
    if (engine === 'Distributed' && !this.matchSymbol('(')) {
      throw this.error('Distributed requires cluster, database, and table arguments');
    }
    if (engine === 'Join' && !this.matchSymbol('(')) throw this.error('Join requires strictness, type, and keys');
    if (engine === 'Merge' && !this.matchSymbol('(')) throw this.error('Merge requires a database and table pattern');
    if (engine === 'Alias' && (hasColumnList || asTable !== undefined)) {
      throw this.error('Alias does not support explicit column definitions');
    }
    if (engine === 'Alias' && !this.matchSymbol('(')) throw this.error('Alias requires a target table');
    if (this.consumeSymbol('(')) {
      if (engine === 'Set') {
        this.expectSymbol(')');
      } else if (engine === 'Join') {
        joinTable = this.parseJoinTableDefinition();
      } else if (engine === 'Merge') {
        const database = this.expression();
        this.expectSymbol(',');
        const pattern = this.expression();
        this.expectSymbol(')');
        mergeTable = { kind: 'merge', arguments: [database, pattern] };
      } else if (engine === 'Null') {
        this.expectSymbol(')');
      } else if (engine === 'Alias') {
        aliasTable = [this.expression()];
        if (this.consumeSymbol(',')) aliasTable.push(this.expression());
        this.expectSymbol(')');
      } else if (engine === 'GenerateRandom') {
        const arguments_: Expression[] = [];
        if (!this.consumeSymbol(')')) {
          arguments_.push(this.expression());
          while (this.consumeSymbol(',')) arguments_.push(this.expression());
          this.expectSymbol(')');
        }
        randomTableFunction = { kind: 'generateRandom', arguments: arguments_ };
      } else if (engine === 'Distributed') {
        clusterName = this.engineStringOrIdentifier();
        this.expectSymbol(',');
        remoteDatabase = this.engineStringOrIdentifier();
        this.expectSymbol(',');
        remoteTable = this.engineStringOrIdentifier();
        if (this.consumeSymbol(',')) {
          const expressionStart = this.peek().position;
          this.expression();
          const expressionEnd = this.peek().position;
          shardingKey = this.sourceSql.slice(expressionStart, expressionEnd).trim();
        }
        this.expectSymbol(')');
      } else if (engine === 'ReplicatedMergeTree') {
        if (!this.consumeSymbol(')')) {
          replicationPath = this.engineStringOrIdentifier();
          this.expectSymbol(',');
          replicaName = this.engineStringOrIdentifier();
          this.expectSymbol(')');
        }
      } else if (engine === 'Memory') {
        throw this.error('Memory does not accept engine arguments');
      } else if (engine === 'MergeTree') {
        this.expectSymbol(')');
      } else if (engine === 'SummingMergeTree') {
        summingColumns = this.parseEngineColumnNames();
      } else if (engine === 'CollapsingMergeTree') {
        signColumn = this.identifier();
        this.expectSymbol(')');
      } else if (engine === 'VersionedCollapsingMergeTree') {
        signColumn = this.identifier();
        this.expectSymbol(',');
        versionColumn = this.identifier();
        this.expectSymbol(')');
      } else if (engine === 'CoalescingMergeTree') {
        coalescingColumns = this.parseEngineColumnNames();
      } else if (engine === 'AggregatingMergeTree') {
        this.expectSymbol(')');
      } else if (!this.consumeSymbol(')')) {
        versionColumn = this.identifier();
        if (this.consumeSymbol(',')) deletedColumn = this.identifier();
        this.expectSymbol(')');
      }
    }

    let partitionBy: PartitionExpression | undefined;
    let primaryKey: string[] | undefined;
    let orderBy: string[] = [];
    let sampleBy: string | undefined;
    let indexGranularity = 8192;
    let nonReplicatedDeduplicationWindow: number | undefined;
    let mergeWithTtlTimeout: number | undefined;
    let materializeTtlRecalculateOnly: boolean | undefined;
    let ttlOnlyDropParts: boolean | undefined;
    let ttlRules: TableTtlRule[] | undefined;
    const querySettings: QuerySetting[] = [];
    if (engine === 'Set') {
      if (skipIndexes.length > 0) throw this.error('Set tables do not define skipping indexes');
      if (this.consumeWord('SETTINGS')) {
        const setting = this.parseJoinTableSettings();
        if (setting.persistent === undefined || setting.useNulls !== undefined || setting.takeLastRow !== undefined) {
          throw this.error('Set supports the persistent setting');
        }
        setPersistent = setting.persistent;
      }
    } else if (engine === 'Join') {
      if (skipIndexes.length > 0) throw this.error('Join tables do not define skipping indexes');
      if (this.consumeWord('SETTINGS')) joinTable = { ...joinTable!, ...this.parseJoinTableSettings() };
    } else if (engine === 'Distributed' || engine === 'Merge' || engine === 'Null' || engine === 'Alias') {
      if (skipIndexes.length > 0) throw this.error('Distributed tables do not define skipping indexes');
    } else if (engine === 'GenerateRandom') {
      if (skipIndexes.length > 0) throw this.error('GenerateRandom tables do not define skipping indexes');
      const settings = this.consumeWord('SETTINGS') ? this.parseQuerySettings() : undefined;
      randomTableFunction = { ...(randomTableFunction ?? { kind: 'generateRandom', arguments: [] }),
        ...(settings === undefined ? {} : { settings }) };
    } else if (engine === 'Memory') {
      if (this.consumeWord('SETTINGS')) {
        ({ minRowsToKeep, maxRowsToKeep } = this.parseMemorySettings(querySettings));
      }
    } else {
      if (this.consumeWord('PARTITION')) {
        this.expectWord('BY');
        partitionBy = this.parsePartitionExpression();
      }
      if (this.consumeWord('PRIMARY')) {
        this.expectWord('KEY');
        primaryKey = this.parseOrderKey();
      }
      this.expectWord('ORDER');
      this.expectWord('BY');
      orderBy = this.parseOrderKey();
      if (this.consumeWord('PRIMARY')) {
        if (primaryKey !== undefined) throw this.error('PRIMARY KEY can only be specified once');
        this.expectWord('KEY');
        primaryKey = this.parseOrderKey();
      }
      let settingsSeen = false;
      while (true) {
        if (this.consumeWord('SAMPLE')) {
          if (sampleBy !== undefined) throw this.error('SAMPLE BY can only be specified once');
          this.expectWord('BY');
          sampleBy = this.parseKeyExpression();
        } else if (this.consumeWord('TTL')) {
          if (ttlRules !== undefined) throw this.error('TTL can only be specified once');
          ttlRules = this.parseTtlRules();
        } else if (this.consumeWord('SETTINGS')) {
          if (settingsSeen) throw this.error('SETTINGS can only be specified once');
          settingsSeen = true;
          const settingNames = new Set<string>();
          do {
            const settingName = this.identifier().toLowerCase();
            if (settingNames.has(settingName)) {
              throw this.error('MergeTree setting ' + settingName + ' can only be specified once');
            }
            settingNames.add(settingName);
            if (settingDefinition(settingName) !== undefined || settingName === 'insert_deduplication_token') {
              const value = this.consumeOperator('=') ? this.expression() : undefined;
              querySettings.push({ name: settingName, ...(value === undefined ? {} : { value }) });
              continue;
            }
            this.consumeOperator('=');
            const sign = this.consumeOperator('-') ? -1 : 1;
            const value = sign * this.numberLiteral();
            if (!Number.isSafeInteger(value) || value < 0 && settingName !== 'merge_with_ttl_timeout') {
              throw this.error('MergeTree setting ' + settingName + ' must be a supported integer');
            }
            if (settingName === 'index_granularity') {
              if (value < 1) throw this.error('index_granularity must be a positive integer');
              indexGranularity = value;
            } else if (settingName === 'non_replicated_deduplication_window') {
              nonReplicatedDeduplicationWindow = value;
            } else if (settingName === 'merge_with_ttl_timeout') {
              mergeWithTtlTimeout = value;
            } else if (settingName === 'materialize_ttl_recalculate_only') {
              if (value !== 0 && value !== 1) throw this.error('materialize_ttl_recalculate_only must be 0 or 1');
              materializeTtlRecalculateOnly = value === 1;
            } else if (settingName === 'ttl_only_drop_parts') {
              if (value !== 0 && value !== 1) throw this.error('ttl_only_drop_parts must be 0 or 1');
              ttlOnlyDropParts = value === 1;
            } else {
              throw this.error('Unsupported MergeTree setting ' + settingName);
            }
          } while (this.consumeSymbol(','));
        } else {
          break;
        }
      }
    }

    let asSelect: SelectStatement | undefined;
    if (this.consumeWord('AS')) {
      if (engine === 'Alias') throw this.error('Alias does not support explicit column definitions');
      if (this.consumeWord('WITH')) asSelect = this.parseWithSelect();
      else if (this.consumeWord('SELECT')) asSelect = this.parseSelect();
      else if (asTable === undefined) asTable = this.qualifiedName();
      else throw this.error('CREATE TABLE accepts one source table');
    }

    if (clusterDefinitionStart !== undefined) {
      clusterDefinitionSql = this.sourceSql.slice(clusterDefinitionStart, this.peek().position).trim();
    }
    return {
      kind: 'createTable',
      ...(target.database === undefined ? {} : { database: target.database }),
      name: target.name,
      ifNotExists,
      ...(temporary ? { temporary: true } : {}),
      ...(orReplace ? { orReplace: true } : {}),
      ...(asSelect === undefined ? {} : { asSelect }),
      ...(asTable === undefined ? {} : { asTable }),
      ...(!hasEngine && asTable !== undefined ? { inheritTableEngine: true } : {}),
      ...(onClusterName === undefined ? {} : { onClusterName }),
      ...(clusterDefinitionSql === undefined ? {} : { clusterDefinitionSql }),
      columns,
      engine,
      ...(joinTable === undefined ? {} : { joinTable }),
      ...(mergeTable === undefined ? {} : { mergeTable }),
      ...(aliasTable === undefined ? {} : { aliasTable }),
      ...(randomTableFunction === undefined ? {} : { randomTableFunction }),
      ...(setPersistent === undefined ? {} : { setPersistent }),
      ...(clusterName === undefined ? {} : { clusterName }),
      ...(remoteDatabase === undefined ? {} : { remoteDatabase }),
      ...(remoteTable === undefined ? {} : { remoteTable }),
      ...(shardingKey === undefined ? {} : { shardingKey }),
      ...(replicationPath === undefined ? {} : { replicationPath }),
      ...(replicaName === undefined ? {} : { replicaName }),
      ...(versionColumn === undefined ? {} : { versionColumn }),
      ...(deletedColumn === undefined ? {} : { deletedColumn }),
      ...(summingColumns === undefined ? {} : { summingColumns }),
      ...(signColumn === undefined ? {} : { signColumn }),
      ...(coalescingColumns === undefined ? {} : { coalescingColumns }),
      ...(minRowsToKeep === undefined ? {} : { minRowsToKeep }),
      ...(maxRowsToKeep === undefined ? {} : { maxRowsToKeep }),
      orderBy,
      ...(primaryKey === undefined ? {} : { primaryKey }),
      ...(sampleBy === undefined ? {} : { sampleBy }),
      ...(partitionBy === undefined ? {} : { partitionBy }),
      indexGranularity,
      ...(nonReplicatedDeduplicationWindow === undefined ? {} : { nonReplicatedDeduplicationWindow }),
      ...(mergeWithTtlTimeout === undefined ? {} : { mergeWithTtlTimeout }),
      ...(materializeTtlRecalculateOnly === undefined ? {} : { materializeTtlRecalculateOnly }),
      ...(ttlOnlyDropParts === undefined ? {} : { ttlOnlyDropParts }),
      ...(skipIndexes.length === 0 ? {} : { skipIndexes }),
      ...(ttlRules === undefined ? {} : { ttlRules }),
      ...(querySettings.length === 0 ? {} : { querySettings }),
    };
  }

  private parseJoinTableDefinition(): JoinTableDefinition {
    const strictness = this.identifier().toUpperCase();
    const validStrictness = strictness === 'ANY' || strictness === 'ALL' || strictness === 'SEMI' || strictness === 'ANTI';
    this.expectSymbol(',');
    const type = this.identifier().toUpperCase();
    const validType = type === 'INNER' || type === 'LEFT' || type === 'RIGHT' || type === 'FULL';
    if (!validStrictness || !validType) throw this.error('Invalid Join strictness or type');
    this.expectSymbol(',');
    const keys = [this.identifier()];
    while (this.consumeSymbol(',')) keys.push(this.identifier());
    this.expectSymbol(')');
    return { strictness, type, keys };
  }

  private parseJoinTableSettings(): Pick<JoinTableDefinition, 'useNulls' | 'takeLastRow' | 'persistent'> {
    const settings: { useNulls?: boolean; takeLastRow?: boolean; persistent?: boolean } = {};
    const names = new Set<string>();
    do {
      const name = this.identifier().toLowerCase();
      if (names.has(name)) throw this.error('Join setting ' + name + ' can only be specified once');
      names.add(name);
      this.consumeOperator('=');
      const value = this.numberLiteral();
      if (value !== 0 && value !== 1) throw this.error('Join setting ' + name + ' must be 0 or 1');
      if (name === 'join_use_nulls') settings.useNulls = value === 1;
      else if (name === 'join_any_take_last_row') settings.takeLastRow = value === 1;
      else if (name === 'persistent') settings.persistent = value === 1;
      else throw this.error('Unsupported Join setting ' + name);
    } while (this.consumeSymbol(','));
    return settings;
  }

  private parseMemorySettings(querySettings?: QuerySetting[]): { minRowsToKeep?: number; maxRowsToKeep?: number } {
    let minRowsToKeep: number | undefined;
    let maxRowsToKeep: number | undefined;
    const seen = new Set<string>();
    do {
      const name = this.identifier().toLowerCase();
      if (querySettings !== undefined && (settingDefinition(name) !== undefined || name === 'insert_deduplication_token')) {
        if (seen.has(name)) throw this.error(`Setting ${name} can only be specified once`);
        seen.add(name);
        const value = this.consumeOperator('=') ? this.expression() : undefined;
        querySettings.push({ name, ...(value === undefined ? {} : { value }) });
        continue;
      }
      if (name !== 'min_rows_to_keep' && name !== 'max_rows_to_keep') {
        throw this.error(`Unsupported Memory setting ${name}`);
      }
      if (seen.has(name)) throw this.error(`Memory setting ${name} can only be specified once`);
      seen.add(name);
      this.consumeOperator('=');
      const value = this.numberLiteral();
      if (!Number.isSafeInteger(value) || value < 0) {
        throw this.error(`${name} must be a non-negative safe integer`);
      }
      if (name === 'min_rows_to_keep') minRowsToKeep = value;
      else maxRowsToKeep = value;
    } while (this.consumeSymbol(','));
    return {
      ...(minRowsToKeep === undefined ? {} : { minRowsToKeep }),
      ...(maxRowsToKeep === undefined ? {} : { maxRowsToKeep }),
    };
  }

  private parseTtlRules(): TableTtlRule[] {
    const rules: TableTtlRule[] = [];
    do {
      const expressionStart = this.peek().position;
      this.expression();
      const expressionEnd = this.peek().position;
      const expression = this.sourceSql.slice(expressionStart, expressionEnd).trim();
      if (expression.length === 0) throw this.error('TTL requires an expression');
      let condition: string | undefined;
      if (this.consumeWord('DELETE') && this.consumeWord('WHERE')) {
        const conditionStart = this.peek().position;
        this.expression();
        const conditionEnd = this.peek().position;
        condition = this.sourceSql.slice(conditionStart, conditionEnd).trim();
        if (condition.length === 0) throw this.error('TTL DELETE WHERE requires a condition');
      }
      rules.push({ expression, ...(condition === undefined ? {} : { condition }) });
    } while (this.consumeSymbol(','));
    return rules;
  }

  private parsePartitionExpression(): PartitionExpression | undefined {
    const start = this.peek().position;
    const expression = this.expression();
    const sql = this.sourceSql.slice(start, this.peek().position).trim();
    if (expression.kind === 'identifier') return { kind: 'column', column: expression.name };
    if (expression.kind === 'function') {
      if (expression.name === 'tuple' && expression.arguments.length === 0) {
        return { kind: 'expression', column: '', expression: sql, tuple: true };
      }
    }
    return { kind: 'expression', column: '', expression: sql };
  }

  private parseMinMaxIndexDefinition(): MinMaxIndexDefinition {
    const name = this.identifier();
    const start = this.peek().position;
    const key = this.expression();
    const expression = this.sourceSql.slice(start, this.peek().position).trim();
    this.expectWord('TYPE');
    const type = this.identifier().toLowerCase();
    if (type === 'text') return this.parseTextIndexDefinition(name, key, expression);
    if (type === 'tokenbf_v1' || type === 'ngrambf_v1' || type === 'sparse_grams') {
      this.expectSymbol('(');
      const args: number[] = [this.numberLiteral()];
      while (this.consumeSymbol(',')) args.push(this.numberLiteral());
      this.expectSymbol(')');
      const tokenizerArgs = args.slice(0, -3);
      const [sizeBytes, hashFunctions, seed] = args.slice(-3);
      const validCount = type === 'tokenbf_v1' ? args.length === 3 :
        type === 'ngrambf_v1' ? args.length === 4 : args.length === 5 || args.length === 6;
      if (!validCount || args.some((value) => !Number.isSafeInteger(value) || value < 0) ||
          type === 'ngrambf_v1' && tokenizerArgs[0]! < 1 ||
          sizeBytes === undefined || sizeBytes < 1 || sizeBytes > 2 ** 30 ||
          hashFunctions === undefined || hashFunctions < 1 || seed === undefined) {
        throw this.error('Invalid text Bloom filter arguments');
      }
      const granularity = this.consumeWord('GRANULARITY') ? this.numberLiteral() : 1;
      if (!Number.isSafeInteger(granularity) || granularity < 1) throw this.error('Invalid index GRANULARITY');
      return {
        name, column: key.kind === 'identifier' ? key.name : '', granularity, type,
        ...(key.kind === 'identifier' ? {} : { expression }),
        textBloom: {
          tokenizer: type === 'ngrambf_v1' ? parseTextTokenizer('ngrams', tokenizerArgs) :
            type === 'sparse_grams' ? parseTextTokenizer('sparseGrams', tokenizerArgs) : parseTextTokenizer(),
          sizeBytes, hashFunctions, seed,
        },
      };
    }
    if (type !== 'minmax' && type !== 'set' && type !== 'bloom_filter') {
      throw this.error(`Unsupported skipping index type ${type}`);
    }
    let parameter: number | undefined;
    if (this.consumeSymbol('(')) {
      if (!this.consumeSymbol(')')) {
        parameter = this.numberLiteral();
        this.expectSymbol(')');
      }
    }
    if (type === 'minmax' && parameter !== undefined) throw this.error('minmax does not accept arguments');
    if (type === 'set' && (parameter === undefined || !Number.isSafeInteger(parameter) || parameter < 0)) {
      throw this.error('set requires a nonnegative integer argument');
    }
    if (type === 'bloom_filter' && parameter !== undefined && (parameter <= 0 || parameter >= 1)) {
      throw this.error('bloom_filter requires a false positive rate between 0 and 1');
    }
    const granularity = this.consumeWord('GRANULARITY') ? this.numberLiteral() : 1;
    if (!Number.isSafeInteger(granularity) || granularity < 1) {
      throw this.error('Index GRANULARITY must be a positive safe integer');
    }
    return {
      name, column: key.kind === 'identifier' ? key.name : '', granularity,
      ...(key.kind === 'identifier' ? {} : { expression }),
      ...(type === 'minmax' ? {} : { type }),
      ...(parameter === undefined ? {} : { parameter }),
    };
  }

  private parseTextIndexDefinition(name: string, key: Expression, expression: string): MinMaxIndexDefinition {
    if (!this.consumeSymbol('(')) throw this.error('Text index requires a tokenizer');
    const options = new Map<string, { readonly expression: Expression; readonly sql: string }>();
    if (!this.consumeSymbol(')')) {
      do {
        const option = this.identifier().toLowerCase();
        if (!['tokenizer', 'preprocessor', 'postprocessor', 'dictionary_block_size', 'posting_list_block_size'].includes(option) ||
            options.has(option)) throw this.error('Invalid text index option ' + option);
        if (!this.consumeOperator('=')) throw this.error('Expected = after text index option');
        const start = this.peek().position;
        const value = this.expression();
        options.set(option, { expression: value, sql: this.sourceSql.slice(start, this.peek().position).trim() });
      } while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    const tokenizer = options.get('tokenizer');
    if (tokenizer === undefined) throw this.error('Text index requires a tokenizer');
    const size = (option: string): number | undefined => {
      const value = options.get(option)?.expression;
      if (value === undefined) return undefined;
      if (value.kind !== 'literal' || typeof value.value !== 'number' ||
          !Number.isSafeInteger(value.value) || value.value < 1) throw this.error('Invalid text index block size');
      return value.value;
    };
    if (this.consumeWord('GRANULARITY')) {
      const granularity = this.numberLiteral();
      if (!Number.isSafeInteger(granularity) || granularity < 1) throw this.error('Invalid index GRANULARITY');
    }
    const dictionarySize = size('dictionary_block_size');
    const postingSize = size('posting_list_block_size');
    const preprocessor = options.get('preprocessor')?.sql;
    const postprocessor = options.get('postprocessor')?.sql;
    return {
      name, column: key.kind === 'identifier' ? key.name : '', granularity: 100_000_000, type: 'text',
      ...(key.kind === 'identifier' ? {} : { expression }),
      textTokenizer: textTokenizerSpec(tokenizer.expression), textTokenizerSql: tokenizer.sql,
      ...(preprocessor === undefined ? {} : { textPreprocessor: preprocessor }),
      ...(postprocessor === undefined ? {} : { textPostprocessor: postprocessor }),
      ...(dictionarySize === undefined ? {} : { textDictionaryBlockSize: dictionarySize }),
      ...(postingSize === undefined ? {} : { textPostingListBlockSize: postingSize }),
    };
  }

  private parseCreateDictionary(orReplace: boolean): Statement {
    const ifNotExists = this.consumeIfNotExists();
    if (orReplace && ifNotExists) throw this.error('OR REPLACE and IF NOT EXISTS cannot be combined');
    const target = this.qualifiedName();
    this.expectSymbol('(');
    let hierarchical: string | undefined;
    const injective: string[] = [];
    const parseAttribute = () => {
      const column = this.parseColumnDefinition();
      let isHierarchical = false;
      let isInjective = false;
      while (true) {
        if (this.consumeWord('HIERARCHICAL')) {
          if (isHierarchical || hierarchical !== undefined) throw this.error('Only one hierarchical attribute is supported');
          hierarchical = column.name;
          isHierarchical = true;
        } else if (this.consumeWord('INJECTIVE')) {
          if (isInjective) throw this.error('Duplicate INJECTIVE attribute');
          injective.push(column.name);
          isInjective = true;
        } else break;
      }
      return column;
    };
    const columns = [parseAttribute()];
    while (this.consumeSymbol(',')) columns.push(parseAttribute());
    this.expectSymbol(')');
    if (new Set(columns.map((column) => column.name)).size !== columns.length) throw this.error('Dictionary attributes must be unique');
    let keys: string[] | undefined;
    let source: DictionaryDefinition['source'] | undefined;
    let sourceCurrentDatabase: true | undefined;
    let layout: DictionaryLayout | undefined;
    let layoutParameters: Record<string, number | string> | undefined;
    let range: DictionaryDefinition['range'];
    let lifetime: DictionaryDefinition['lifetime'] | undefined;
    while (true) {
      if (this.consumeWord('PRIMARY')) {
        if (keys !== undefined) throw this.error('PRIMARY KEY can only be specified once');
        this.expectWord('KEY');
        keys = this.identifierList();
      } else if (this.consumeWord('SOURCE')) {
        if (source !== undefined) throw this.error('SOURCE can only be specified once');
        this.expectSymbol('(');
        this.expectWord('CLICKHOUSE');
        this.expectSymbol('(');
        const options: { table?: string; database?: string; query?: string } = {};
        while (!this.consumeSymbol(')')) {
          if (this.consumeWord('TABLE')) {
            if (options.table !== undefined) throw this.error('Duplicate dictionary source table');
            options.table = this.stringLiteral();
          } else if (this.consumeWord('DB')) {
            if (options.database !== undefined || sourceCurrentDatabase) throw this.error('Duplicate dictionary source database');
            if (this.peek().kind === 'string') options.database = this.stringLiteral();
            else {
              this.expectWord('CURRENTDATABASE');
              this.expectSymbol('(');
              this.expectSymbol(')');
              sourceCurrentDatabase = true;
            }
          } else if (this.consumeWord('QUERY')) {
            if (options.query !== undefined) throw this.error('Duplicate dictionary source query');
            options.query = this.stringLiteral();
          } else throw this.error('Unsupported ClickHouse dictionary source option');
        }
        this.expectSymbol(')');
        if ((options.table === undefined) === (options.query === undefined)) {
          throw this.error('A dictionary source requires exactly one TABLE or QUERY');
        }
        source = options;
      } else if (this.consumeWord('LAYOUT')) {
        if (layout !== undefined) throw this.error('LAYOUT can only be specified once');
        this.expectSymbol('(');
        const name = this.identifier().toUpperCase();
        if (name !== 'HASHED' && name !== 'HASHED_ARRAY' && name !== 'FLAT' &&
            name !== 'COMPLEX_KEY_HASHED' && name !== 'COMPLEX_KEY_HASHED_ARRAY' &&
            name !== 'RANGE_HASHED' && name !== 'COMPLEX_KEY_RANGE_HASHED') {
          throw this.error('Unsupported dictionary layout ' + name);
        }
        layout = name;
        this.expectSymbol('(');
        while (!this.consumeSymbol(')')) {
          const parameter = this.identifier().toUpperCase();
          const flat = layout === 'FLAT' && ['INITIAL_ARRAY_SIZE', 'MAX_ARRAY_SIZE'].includes(parameter);
          const rangeLayout = (layout === 'RANGE_HASHED' || layout === 'COMPLEX_KEY_RANGE_HASHED') &&
            ['RANGE_LOOKUP_STRATEGY', 'CONVERT_NULL_RANGE_BOUND_TO_OPEN'].includes(parameter);
          if (!flat && !rangeLayout) {
            throw this.error('Unsupported dictionary layout parameter ' + parameter);
          }
          layoutParameters ??= {};
          if (parameter in layoutParameters) throw this.error('Duplicate dictionary layout parameter ' + parameter);
          const value = parameter === 'RANGE_LOOKUP_STRATEGY' ? this.stringLiteral() : this.numberLiteral();
          if (typeof value === 'number' && (!Number.isSafeInteger(value) ||
              (flat ? value < 1 : value !== 0 && value !== 1))) throw this.error('Invalid dictionary layout parameter');
          layoutParameters[parameter] = value;
        }
        this.expectSymbol(')');
      } else if (this.consumeWord('RANGE')) {
        if (range !== undefined) throw this.error('RANGE can only be specified once');
        this.expectSymbol('(');
        this.expectWord('MIN');
        const min = this.identifier();
        this.expectWord('MAX');
        const max = this.identifier();
        this.expectSymbol(')');
        range = { min, max };
      } else if (this.consumeWord('LIFETIME')) {
        if (lifetime !== undefined) throw this.error('LIFETIME can only be specified once');
        this.expectSymbol('(');
        let min: number;
        let max: number;
        if (this.consumeWord('MIN')) {
          min = this.numberLiteral();
          this.expectWord('MAX');
          max = this.numberLiteral();
        } else {
          min = 0;
          max = this.numberLiteral();
        }
        this.expectSymbol(')');
        if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || max < min) {
          throw this.error('Invalid dictionary lifetime');
        }
        lifetime = { min, max };
      } else break;
    }
    if (keys === undefined || source === undefined || layout === undefined || lifetime === undefined) {
      throw this.error('Dictionary requires PRIMARY KEY, SOURCE, LAYOUT, and LIFETIME');
    }
    return {
      kind: 'createDictionary', ...target, ifNotExists, orReplace, columns,
      definition: { keys, source, layout, lifetime, ...(layoutParameters === undefined ? {} : { layoutParameters }),
        ...(range === undefined ? {} : { range }),
        ...(hierarchical === undefined ? {} : { hierarchical }), ...(injective.length === 0 ? {} : { injective }) },
      ...(sourceCurrentDatabase === undefined ? {} : { sourceCurrentDatabase }),
    };
  }

  private parseSystem(): Statement {
    const start = this.consumeWord('START') ? true : this.consumeWord('STOP') ? false : undefined;
    if (start !== undefined) {
      const action = this.backgroundAction();
      let clusterName: string | undefined;
      if (this.consumeWord('ON')) {
        if (this.consumeWord('VOLUME')) {
          if (action !== 'MERGES') throw this.error('ON VOLUME requires MERGES');
          const policy = this.identifier();
          this.expectSymbol('.');
          return { kind: 'systemAction', action, start, volume: { policy, name: this.identifier() } };
        }
        this.expectWord('CLUSTER');
        clusterName = this.engineStringOrIdentifier();
      }
      if (action === 'MERGES' && this.consumeWord('ON')) {
        this.expectWord('VOLUME');
        const policy = this.identifier();
        this.expectSymbol('.');
        return { kind: 'systemAction', action, start, ...(clusterName === undefined ? {} : { clusterName }),
          volume: { policy, name: this.identifier() } };
      }
      const target = this.peek().kind === 'word' || this.peek().kind === 'quotedIdentifier'
        ? this.qualifiedName() : undefined;
      return { kind: 'systemAction', action, start, ...target,
        ...(clusterName === undefined ? {} : { clusterName }) };
    }
    if (this.consumeWord('SYNC')) {
      this.expectWord('REPLICA');
      let clusterName: string | undefined;
      if (this.consumeWord('ON')) {
        this.expectWord('CLUSTER');
        clusterName = this.engineStringOrIdentifier();
      }
      const target = this.qualifiedName();
      const ifExists = this.consumeIfExists();
      let mode: 'DEFAULT' | 'STRICT' | 'LIGHTWEIGHT' | 'PULL' = 'DEFAULT';
      let sourceReplicas: string[] | undefined;
      if (this.consumeWord('STRICT')) mode = 'STRICT';
      else if (this.consumeWord('PULL')) mode = 'PULL';
      else if (this.consumeWord('LIGHTWEIGHT')) {
        mode = 'LIGHTWEIGHT';
        if (this.consumeWord('FROM')) {
          sourceReplicas = [this.stringLiteral()];
          while (this.consumeSymbol(',')) sourceReplicas.push(this.stringLiteral());
        }
      }
      return { kind: 'syncReplica', ...target, ifExists, mode,
        ...(clusterName === undefined ? {} : { clusterName }),
        ...(sourceReplicas === undefined ? {} : { sourceReplicas }) };
    }
    this.expectWord('RELOAD');
    if (this.consumeWord('DICTIONARIES')) return { kind: 'reloadDictionary' };
    this.expectWord('DICTIONARY');
    return { kind: 'reloadDictionary', ...this.qualifiedName() };
  }

  private backgroundAction(): BackgroundAction {
    for (const action of BACKGROUND_ACTIONS) {
      const words = action.split(' ');
      if (!words.every((word, offset) => {
        const token = this.tokens[this.position + offset];
        return token?.kind === 'word' && token.text.toUpperCase() === word;
      })) continue;
      for (const word of words) this.expectWord(word);
      return action;
    }
    throw this.error('Expected a background action');
  }

  private parseColumnDefinition(pinVersionedAggregates = true): {
    readonly name: string;
    readonly type: DataType;
    readonly codec?: CompressionCodec;
    readonly defaultKind?: ColumnDefaultKind;
    readonly defaultExpression?: string;
  } {
    const name = this.identifier();
    const type = this.dataType(pinVersionedAggregates);
    let codec: CompressionCodec | undefined;
    let defaultKind: ColumnDefaultKind | undefined;
    let defaultExpression: string | undefined;
    while (true) {
      if (this.consumeWord('CODEC')) {
        if (codec !== undefined) throw this.error('CODEC can only be specified once');
        codec = this.compressionCodec();
        continue;
      }
      const nextDefaultKind: ColumnDefaultKind | undefined = this.consumeWord('DEFAULT')
        ? 'DEFAULT'
        : this.consumeWord('MATERIALIZED')
          ? 'MATERIALIZED'
          : this.consumeWord('ALIAS')
            ? 'ALIAS'
            : undefined;
      if (nextDefaultKind !== undefined) {
        if (defaultKind !== undefined) throw this.error('A column default can only be specified once');
        defaultKind = nextDefaultKind;
        const next = this.peek();
        const expressionOmitted =
          (next.kind === 'symbol' && (next.text === ',' || next.text === ')')) ||
          this.matchWord('CODEC') || this.matchWord('DEFAULT') ||
          this.matchWord('MATERIALIZED') || this.matchWord('ALIAS');
        if (!expressionOmitted) {
          const start = next.position;
          this.expression();
          const end = this.peek().position;
          defaultExpression = this.sourceSql.slice(start, end).trim();
        }
        continue;
      }
      break;
    }
    return {
      name,
      type,
      ...(codec === undefined ? {} : { codec }),
      ...(defaultKind === undefined ? {} : { defaultKind }),
      ...(defaultExpression === undefined ? {} : { defaultExpression }),
    };
  }

  private parseOrderKey(): string[] {
    if (this.consumeSymbol('(')) {
      if (this.consumeSymbol(')')) return [];
      const keys = [this.parseKeyExpression()];
      while (this.consumeSymbol(',')) keys.push(this.parseKeyExpression());
      this.expectSymbol(')');
      return keys;
    }
    if (this.consumeWordBeforeOpenParenthesis('TUPLE')) {
      this.expectSymbol('(');
      if (this.consumeSymbol(')')) return [];
      const keys = [this.parseKeyExpression()];
      while (this.consumeSymbol(',')) keys.push(this.parseKeyExpression());
      this.expectSymbol(')');
      return keys;
    }
    return [this.parseKeyExpression()];
  }

  private parseKeyExpression(): string {
    const start = this.peek().position;
    const expression = this.expression();
    if (expression.kind === 'identifier') return expression.name;
    return this.sourceSql.slice(start, this.peek().position).trim();
  }

  private parseSampleClause(): SampleClause | undefined {
    if (!this.consumeWord('SAMPLE')) return undefined;
    const ratio = (): string => {
      const number = (): string => {
        const token = this.peek();
        if (token.kind !== 'number' || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(token.text)) {
          throw this.error('Expected a sample ratio');
        }
        this.position += 1;
        return token.text;
      };
      const numerator = number();
      return this.consumeOperator('/') ? numerator + '/' + number() : numerator;
    };
    const size = ratio();
    const offset = this.consumeWord('OFFSET') ? ratio() : undefined;
    return { size, ...(offset === undefined ? {} : { offset }) };
  }

  private parseEngineColumnNames(): string[] | undefined {
    if (this.consumeSymbol(')')) return undefined;
    const nestedTuple = this.consumeSymbol('(');
    const columns = [this.identifier()];
    while (this.consumeSymbol(',')) columns.push(this.identifier());
    if (nestedTuple) {
      this.expectSymbol(')');
    }
    this.expectSymbol(')');
    return columns;
  }

  private parseDrop(): Statement {
    if (this.consumeWord('FUNCTION')) {
      const ifExists = this.consumeIfExists();
      return { kind: 'dropFunction', name: this.identifier(), ifExists };
    }
    if (this.consumeWord('DICTIONARY')) {
      const ifExists = this.consumeIfExists();
      return { kind: 'dropDictionary', ...this.qualifiedName(), ifExists };
    }
    if (this.consumeWord('DATABASE')) {
      const ifExists = this.consumeIfExists();
      const name = this.identifier();
      let clusterName: string | undefined;
      if (this.consumeWord('ON')) {
        this.expectWord('CLUSTER');
        clusterName = this.identifier();
      }
      const sync = this.consumeWord('SYNC');
      return {
        kind: 'dropDatabase',
        name,
        ifExists,
        ...(clusterName === undefined ? {} : { clusterName }),
        sync,
      };
    }
    if (this.consumeWord('USER')) {
      const ifExists = this.consumeIfExists();
      return { kind: 'dropUser', name: this.identifier(), ifExists };
    }
    if (this.consumeWord('ROLE')) {
      const ifExists = this.consumeIfExists();
      return { kind: 'dropRole', name: this.identifier(), ifExists };
    }
    if (this.consumeWord('MATERIALIZED')) {
      this.expectWord('VIEW');
      const ifExists = this.consumeIfExists();
      const target = this.qualifiedName();
      return {
        kind: 'dropMaterializedView',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ifExists,
      };
    }
    const view = this.consumeWord('VIEW');
    const temporary = !view && this.consumeWord('TEMPORARY');
    if (!view) this.expectWord('TABLE');
    let ifExists = false;
    let ifEmpty = false;
    if (this.consumeWord('IF')) {
      if (this.consumeWord('EXISTS')) ifExists = true;
      else if (!view && this.consumeWord('EMPTY')) ifEmpty = true;
      else throw this.error('Expected EXISTS after IF');
    }
    if (!view && !ifEmpty && this.consumeWord('IF')) {
      this.expectWord('EMPTY');
      ifEmpty = true;
    }
    if (view) {
      const target = this.qualifiedName();
      let clusterName: string | undefined;
      if (this.consumeWord('ON')) {
        this.expectWord('CLUSTER');
        clusterName = this.engineStringOrIdentifier();
      }
      const sync = this.consumeWord('SYNC');
      return {
        kind: 'dropView',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ifExists,
        ...(clusterName === undefined ? {} : { clusterName }),
        ...(sync ? { sync: true } : {}),
      };
    }
    const targets = [this.qualifiedName()];
    while (this.consumeSymbol(',')) targets.push(this.qualifiedName());
    if (temporary && targets.some((target) => target.database !== undefined)) {
      throw this.error('Temporary tables cannot specify a database');
    }
    let clusterName: string | undefined;
    if (this.consumeWord('ON')) {
      this.expectWord('CLUSTER');
      clusterName = this.identifier();
    }
    if (temporary && clusterName !== undefined) {
      throw this.error('Temporary tables cannot use ON CLUSTER');
    }
    const sync = this.consumeWord('SYNC');
    return {
      kind: 'dropTable',
      targets,
      ifExists,
      ifEmpty,
      ...(temporary ? { temporary: true } : {}),
      ...(clusterName === undefined ? {} : { clusterName }),
      sync,
    };
  }

  private parseTruncate(): Statement {
    const temporary = this.consumeWord('TEMPORARY');
    this.consumeWord('TABLE');
    const ifExists = this.consumeIfExists();
    const target = this.qualifiedName();
    if (temporary && target.database !== undefined) {
      throw this.error('Temporary tables cannot specify a database');
    }
    let clusterName: string | undefined;
    if (this.consumeWord('ON')) {
      this.expectWord('CLUSTER');
      clusterName = this.identifier();
    }
    if (temporary && clusterName !== undefined) {
      throw this.error('Temporary tables cannot use ON CLUSTER');
    }
    const sync = this.consumeWord('SYNC');
    return {
      kind: 'truncateTable',
      ...(target.database === undefined ? {} : { database: target.database }),
      name: target.name,
      ifExists,
      ...(temporary ? { temporary: true } : {}),
      ...(clusterName === undefined ? {} : { clusterName }),
      sync,
    };
  }

  private parseRename(): Statement {
    this.expectWord('TABLE');
    const pairs = [this.parseRenamePair()];
    while (this.consumeSymbol(',')) pairs.push(this.parseRenamePair());
    let clusterName: string | undefined;
    if (this.consumeWord('ON')) {
      this.expectWord('CLUSTER');
      clusterName = this.identifier();
    }
    return {
      kind: 'renameTable',
      pairs,
      ...(clusterName === undefined ? {} : { clusterName }),
    };
  }

  private parseRenamePair(): {
    readonly from: { readonly database?: string; readonly name: string };
    readonly to: { readonly database?: string; readonly name: string };
  } {
    const from = this.qualifiedName();
    this.expectWord('TO');
    const to = this.qualifiedName();
    return { from, to };
  }

  private parseAlter(): Statement {
    if (this.consumeWord('USER')) {
      const name = this.identifier();
      this.expectWord('IDENTIFIED');
      this.expectWord('BY');
      return { kind: 'alterUserPassword', name, password: this.stringLiteral() };
    }
    this.expectWord('TABLE');
    const target = this.qualifiedName();
    if (this.consumeWord('ADD')) {
      if (this.consumeWord('INDEX')) {
        const ifNotExists = this.consumeIfNotExists();
        return {
          kind: 'alterTableAddIndex',
          ...(target.database === undefined ? {} : { database: target.database }),
          name: target.name,
          ifNotExists,
          index: this.parseMinMaxIndexDefinition(),
        };
      }
      this.expectWord('COLUMN');
      const ifNotExists = this.consumeIfNotExists();
      const column = this.parseColumnDefinition();
      return {
        kind: 'alterTableAddColumn',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ifNotExists,
        column,
      };
    }
    const materialize = this.consumeWord('MATERIALIZE');
    const clear = !materialize && this.consumeWord('CLEAR');
    if (materialize || clear) {
      if (materialize && this.consumeWord('TTL')) {
        let partition: PartitionValue | undefined;
        let partitionSql: string | undefined;
        let byId = false;
        if (this.consumeWord('IN')) {
          this.expectWord('PARTITION');
          byId = this.consumeWord('ID');
          const start = this.peek().position;
          partition = this.partitionLiteral();
          partitionSql = this.sourceSql.slice(start, this.peek().position).trim();
          if (byId && typeof partition !== 'string') throw this.error('PARTITION ID must be a string');
        }
        const settings = this.consumeWord('SETTINGS') ? this.parseQuerySettings() : undefined;
        return {
          kind: 'alterTableMaterializeTtl',
          ...(target.database === undefined ? {} : { database: target.database }),
          name: target.name,
          ...(partition === undefined ? {} : { partition }),
          ...(partitionSql === undefined ? {} : { partitionSql }),
          ...(byId ? { byId: true } : {}),
          ...(settings === undefined ? {} : { settings }),
        };
      }
      this.expectWord('INDEX');
      this.consumeIfExists();
      const indexName = this.identifier();
      let partition: PartitionValue | undefined;
      let byId = false;
      if (this.consumeWord('IN')) {
        this.expectWord('PARTITION');
        byId = this.consumeWord('ID');
        partition = this.partitionLiteral();
        if (byId && typeof partition !== 'string') throw this.error('PARTITION ID must be a string');
      }
      if (this.consumeWord('SETTINGS')) {
        for (const setting of this.parseQuerySettings()) {
          const value = setting.value;
          if (setting.name.toLowerCase() !== 'mutations_sync' || value?.kind !== 'literal' ||
              ![0, 1, 2, 0n, 1n, 2n].includes(value.value as never)) {
            throw this.error('Index materialization supports mutations_sync values 0, 1, and 2');
          }
        }
      }
      return {
        kind: 'alterTableChangeIndexMaterialization',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name, indexName, materialize,
        ...(partition === undefined ? {} : { partition }),
        ...(byId ? { byId: true } : {}),
      };
    }
    if (this.consumeWord('RESET')) {
      this.expectWord('SETTING');
      const settings: QuerySetting[] = [ { name: this.identifier() } ];
      while (this.consumeSymbol(',')) settings.push({ name: this.identifier() });
      return {
        kind: 'alterTableSettings', ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name, reset: true, settings,
      };
    }
    if (this.consumeWord('REMOVE')) {
      this.expectWord('TTL');
      return {
        kind: 'alterTableRemoveTtl',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
      };
    }
    if (this.consumeWord('DROP')) {
      if (this.consumeWord('INDEX')) {
        const ifExists = this.consumeIfExists();
        return {
          kind: 'alterTableDropIndex',
          ...(target.database === undefined ? {} : { database: target.database }),
          name: target.name,
          ifExists,
          indexName: this.identifier(),
        };
      }
      if (this.consumeWord('COLUMN')) {
        const ifExists = this.consumeIfExists();
        return {
          kind: 'alterTableDropColumn',
          ...(target.database === undefined ? {} : { database: target.database }),
          name: target.name,
          ifExists,
          column: this.identifier(),
        };
      }
      this.expectWord('PARTITION');
      const byId = this.consumeWord('ID');
      const partition = this.partitionLiteral();
      if (byId && typeof partition !== 'string') throw this.error('PARTITION ID must be a string');
      return {
        kind: 'dropPartition',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        partition,
        ...(byId ? { byId: true } : {}),
      };
    }
    if (this.consumeWord('RENAME')) {
      this.expectWord('COLUMN');
      const ifExists = this.consumeIfExists();
      const column = this.identifier();
      this.expectWord('TO');
      const newName = this.identifier();
      return {
        kind: 'alterTableRenameColumn',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ifExists,
        column,
        newName,
      };
    }
    if (this.consumeWord('ALTER')) {
      this.expectWord('COLUMN');
      const ifExists = this.consumeIfExists();
      const column = this.identifier();
      this.expectWord('TYPE');
      return {
        kind: 'alterTableModifyColumn',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ifExists,
        column: { name: column, type: this.dataType(true) },
      };
    }
    if (this.consumeWord('MODIFY')) {
      if (this.consumeWord('SETTING')) {
        return {
          kind: 'alterTableSettings', ...(target.database === undefined ? {} : { database: target.database }),
          name: target.name, reset: false, settings: this.parseQuerySettings(),
        };
      }
      if (this.consumeWord('TTL')) {
        const ttlRules = this.parseTtlRules();
        const settings = this.consumeWord('SETTINGS') ? this.parseQuerySettings() : undefined;
        return {
          kind: 'alterTableModifyTtl',
          ...(target.database === undefined ? {} : { database: target.database }),
          name: target.name,
          ttlRules,
          ...(settings === undefined ? {} : { settings }),
        };
      }
      this.expectWord('COLUMN');
      const ifExists = this.consumeIfExists();
      return {
        kind: 'alterTableModifyColumn',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ifExists,
        column: this.parseColumnDefinition(),
      };
    }
    const mutationStart = this.peek().position;
    if (this.consumeWord('UPDATE')) return this.parseMutationUpdate(target, false, mutationStart);
    if (this.consumeWord('DELETE')) return this.parseMutationDelete(target, false, mutationStart);
    throw this.error('Expected ADD, DROP, RENAME, ALTER COLUMN, MODIFY COLUMN, UPDATE, DELETE, or DROP PARTITION after ALTER TABLE');
  }

  private parseUpdate(): Statement {
    const target = this.qualifiedName();
    return this.parseMutationUpdate(target, true);
  }

  private parseMutationUpdate(
    target: { readonly database?: string; readonly name: string },
    requireSet: boolean,
    mutationStart?: number,
  ): Statement {
    if (requireSet) this.expectWord('SET');
    const assignments: MutationAssignment[] = [this.parseMutationAssignment()];
    while (this.consumeSymbol(',')) assignments.push(this.parseMutationAssignment());
    this.expectWord('WHERE');
    const where = this.expression();
    const mutationEnd = this.peek().position;
    const settings = this.consumeWord('SETTINGS') ? this.parseQuerySettings() : undefined;
    return {
      kind: 'mutateTable',
      ...(target.database === undefined ? {} : { database: target.database }),
      name: target.name,
      operation: 'update',
      ...(mutationStart === undefined ? {} : {
        alterCommand: `(${this.sourceSql.slice(mutationStart, mutationEnd).trim()})`,
      }),
      assignments,
      where,
      ...(settings === undefined ? {} : { settings }),
    };
  }

  private parseMutationAssignment(): MutationAssignment {
    const column = this.identifier();
    if (!this.consumeOperator('=')) throw this.error('Expected = after the updated column');
    return { column, expression: this.expression() };
  }

  private parseDelete(): Statement {
    this.expectWord('FROM');
    return this.parseMutationDelete(this.qualifiedName(), true);
  }

  private parseMutationDelete(
    target: { readonly database?: string; readonly name: string },
    lightweight = false,
    mutationStart?: number,
  ): Statement {
    this.expectWord('WHERE');
    const where = this.expression();
    const mutationEnd = this.peek().position;
    const settings = this.consumeWord('SETTINGS') ? this.parseQuerySettings() : undefined;
    return {
      kind: 'mutateTable',
      ...(target.database === undefined ? {} : { database: target.database }),
      name: target.name,
      operation: 'delete',
      ...(mutationStart === undefined ? {} : {
        alterCommand: `(${this.sourceSql.slice(mutationStart, mutationEnd).trim()})`,
      }),
      ...(lightweight ? { lightweight: true } : {}),
      where,
      ...(settings === undefined ? {} : { settings }),
    };
  }

  private parseShow(): Statement {
    if (this.consumeWord('DATABASES')) return { kind: 'showDatabases' };
    if (this.consumeWord('FUNCTIONS')) {
      const caseInsensitive = this.consumeWord('ILIKE');
      if (caseInsensitive || this.consumeWord('LIKE')) {
        return { kind: 'showFunctions', pattern: this.stringLiteral(), caseInsensitive };
      }
      return { kind: 'showFunctions' };
    }
    if (this.consumeWord('DICTIONARIES')) {
      const database = this.consumeWord('FROM') || this.consumeWord('IN') ? this.identifier() : undefined;
      return { kind: 'showDictionaries', ...(database === undefined ? {} : { database }) };
    }
    if (this.consumeWord('CREATE')) {
      const dictionary = this.consumeWord('DICTIONARY');
      if (!dictionary) this.expectWord('TABLE');
      const target = this.qualifiedName();
      return {
        kind: dictionary ? 'showCreateDictionary' : 'showCreateTable',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
      };
    }
    if (this.consumeWord('GRANTS')) {
      const name = this.consumeWord('FOR') ? this.identifier() : undefined;
      return { kind: 'showGrants', ...(name === undefined ? {} : { name }) };
    }
    this.expectWord('TABLES');
    let database: string | undefined;
    if (this.consumeWord('FROM') || this.consumeWord('IN')) database = this.identifier();
    return { kind: 'showTables', ...(database === undefined ? {} : { database }) };
  }

  private parseDescribe(): Statement {
    this.consumeWord('TABLE');
    const target = this.tableSource();
    if (target.subquery !== undefined) throw this.error('DESCRIBE requires a table or table function');
    return {
      kind: 'describeTable',
      ...(target.database === undefined ? {} : { database: target.database }),
      name: target.name,
      ...(target.tableFunction === undefined ? {} : { tableFunction: target.tableFunction }),
    };
  }

  private parseOptimize(): Statement {
    this.expectWord('TABLE');
    const target = this.qualifiedName();
    const final = this.consumeWord('FINAL');
    return {
      kind: 'optimizeTable',
      ...(target.database === undefined ? {} : { database: target.database }),
      name: target.name,
      ...(final ? { final: true } : {}),
    };
  }

  private parseInsert(): Statement {
    this.expectWord('INTO');
    let target: { readonly database?: string; readonly name: string; readonly tableFunction?: InsertTableFunction };
    if (this.consumeWord('FUNCTION')) {
      const functionName = this.identifier();
      this.expectSymbol('(');
      const tableFunction = this.parseTableFunction(functionName);
      if (!('kind' in tableFunction) || tableFunction.kind === 'format' || tableFunction.kind === 'input' ||
          tableFunction.kind === 'merge' || tableFunction.kind === 'generateRandom') {
        throw this.error('This table function does not support INSERT');
      }
      target = tableFunction.kind === 'file' ? { name: 'file', tableFunction } : {
        database: tableFunction.database, name: tableFunction.table, tableFunction,
      };
    } else {
      target = this.qualifiedName();
    }
    let columns: string[] | undefined;
    if (this.consumeSymbol('(')) {
      columns = [this.identifier()];
      while (this.consumeSymbol(',')) columns.push(this.identifier());
      this.expectSymbol(')');
    }

    let returning: SelectStatement | undefined;
    if (this.consumeWord('RETURNING')) {
      if (target.tableFunction !== undefined) {
        throw this.error('INSERT RETURNING is not supported for table functions');
      }
      this.expectSymbol('(');
      if (this.consumeWord('WITH')) {
        returning = this.parseWithSelect();
      } else {
        this.expectWord('SELECT');
        returning = this.parseSelect();
      }
      this.expectSymbol(')');
    }

    const settings = this.consumeWord('SETTINGS') ? this.parseQuerySettings() : undefined;

    if (this.consumeWord('FORMAT')) {
      const format = this.identifier();
      return {
        kind: 'insert',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ...(target.tableFunction === undefined ? {} : { tableFunction: target.tableFunction }),
        ...(columns === undefined ? {} : { columns }),
        ...(settings === undefined ? {} : { settings }),
        format,
        ...(returning === undefined ? {} : { returning }),
      };
    }

    if (this.consumeWord('SELECT')) {
      const select = this.parseSelect();
      return {
        kind: 'insertSelect',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ...(target.tableFunction === undefined ? {} : { tableFunction: target.tableFunction }),
        ...(columns === undefined ? {} : { columns }),
        ...(settings === undefined ? {} : { settings }),
        select,
        ...(returning === undefined ? {} : { returning }),
      };
    }

    if (this.consumeWord('WITH')) {
      const select = this.parseWithSelect();
      return {
        kind: 'insertSelect',
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ...(target.tableFunction === undefined ? {} : { tableFunction: target.tableFunction }),
        ...(columns === undefined ? {} : { columns }),
        ...(settings === undefined ? {} : { settings }),
        select,
        ...(returning === undefined ? {} : { returning }),
      };
    }

    this.expectWord('VALUES');
    const values: InsertValue[][] = [];
    while (this.consumeSymbol('(')) {
      const row: InsertValue[] = [];
      if (!this.consumeSymbol(')')) {
        row.push(this.literal());
        while (this.consumeSymbol(',')) row.push(this.literal());
        this.expectSymbol(')');
      }
      values.push(row);
      if (!this.consumeSymbol(',')) break;
    }
    if (values.length === 0) throw this.error('INSERT VALUES requires at least one row');
    let trailingSettings: readonly QuerySetting[] | undefined;
    if (this.consumeWord('SETTINGS')) {
      if (settings !== undefined) throw this.error('SETTINGS can only be specified once');
      trailingSettings = this.parseQuerySettings();
    }
    return {
      kind: 'insert',
      ...(target.database === undefined ? {} : { database: target.database }),
      name: target.name,
      ...(target.tableFunction === undefined ? {} : { tableFunction: target.tableFunction }),
      ...(columns === undefined ? {} : { columns }),
      values,
      ...((settings ?? trailingSettings) === undefined ? {} : { settings: settings ?? trailingSettings! }),
      ...(returning === undefined ? {} : { returning }),
    };
  }

  private parseQuerySettings(): QuerySetting[] {
    const settings: QuerySetting[] = [];
    const names = new Set<string>();
    do {
      const name = this.identifier();
      const normalizedName = name.toLowerCase();
      if (names.has(normalizedName)) throw this.error(`Setting ${name} is specified more than once`);
      names.add(normalizedName);
      const value = this.consumeOperator('=') ? this.expression() : undefined;
      settings.push({ name, ...(value === undefined ? {} : { value }) });
    } while (this.consumeSymbol(','));
    return settings;
  }

  private parseSelect(): SelectStatement {
    const query = this.parseSelectCore();
    const { branches, format } = this.parseSetOperationBranches();
    return {
      ...query,
      ...(format === undefined ? {} : { format }),
      ...(branches.length === 0 ? {} : { union: branches }),
    };
  }

  private parseSelectCore(): SelectStatement {
    const inlineAliases: WithExpressionDefinition[] = [];
    let groupedAliasOverridden = false;
    this.inlineAliasScopes.push(inlineAliases);
    const distinct = this.consumeWord('DISTINCT');
    const items: SelectItem[] = [];
    do {
      let expression = this.expression();
      const modifiers: SelectModifier[] = [];
      if (expression.kind === 'star' || (expression.kind === 'function' && expression.name === 'columns')) {
        let foundModifier = true;
        while (foundModifier) {
          foundModifier = false;
          if (this.consumeWordBeforeOpenParenthesis('EXCEPT')) {
            this.expectSymbol('(');
            const columns = [this.identifier()];
            while (this.consumeSymbol(',')) columns.push(this.identifier());
            this.expectSymbol(')');
            modifiers.push({ kind: 'except', columns });
            foundModifier = true;
          } else if (this.consumeWordBeforeOpenParenthesis('REPLACE')) {
            this.expectSymbol('(');
            const replacements = [];
            do {
              const replacementExpression = this.expression();
              this.expectWord('AS');
              const column = this.identifier();
              replacements.push({ column, expression: replacementExpression });
            } while (this.consumeSymbol(','));
            this.expectSymbol(')');
            modifiers.push({ kind: 'replace', replacements });
            foundModifier = true;
          } else if (this.consumeWordBeforeOpenParenthesis('APPLY')) {
            this.expectSymbol('(');
            const originalName = this.identifier();
            const functionName = originalName.toLowerCase();
            this.expectSymbol(')');
            modifiers.push({ kind: 'apply', functionName, ...(originalName === functionName ? {} : { originalName }) });
            foundModifier = true;
          }
        }
      }
      const next = this.peek();
      const implicitAlias = expression.kind !== 'star' && (next.kind === 'quotedIdentifier' ||
        next.kind === 'word' && !SELECT_ALIAS_KEYWORDS.has(next.text.toUpperCase()));
      const alias = this.consumeWord('AS') ? this.identifier() : implicitAlias ? this.identifier() : undefined;
      const groupedAlias = this.groupedAliases.get(expression);
      if (alias !== undefined && groupedAlias !== undefined) {
        groupedAliasOverridden = true;
        const index = inlineAliases.indexOf(groupedAlias);
        if (index >= 0) inlineAliases.splice(index, 1);
        expression = groupedAlias.expression;
      }
      items.push({
        expression,
        ...(alias === undefined ? {} : { alias }),
        ...(modifiers.length === 0 ? {} : { modifiers }),
      });
    } while (this.consumeSymbol(','));

    let database: string | undefined;
    let table: string | undefined;
    let tableFunction: SelectTableFunction | undefined;
    let subquery: SelectStatement | undefined;
    let alias: string | undefined;
    let aliasColumns: readonly string[] | undefined;
    let final = false;
    let sample: SampleClause | undefined;
    const joins: JoinClause[] = [];
    let arrayJoin: ArrayJoinClause | undefined;
    let prewhere: Expression | undefined;
    let where: Expression | undefined;
    let groupBy: Expression[] = [];
    let groupByAll = false;
    let groupByModifier: 'ROLLUP' | 'CUBE' | 'GROUPING SETS' | undefined;
    let groupingSets: Expression[][] | undefined;
    const windows: WindowDefinition[] = [];
    let withTotals = false;
    let having: Expression | undefined;
    let qualify: Expression | undefined;
    let orderBy: OrderItem[] = [];
    let interpolate: InterpolateClause | undefined;
    let limit: number | undefined;
    let offset: number | undefined;
    let limitWithTies = false;
    let limitBy: LimitByClause | undefined;
    let settings: QuerySetting[] | undefined;
    let format: string | undefined;

    if (this.consumeWord('FROM')) {
      const target = this.tableSource();
      database = target.database;
      table = target.name;
      final = this.consumeWord('FINAL');
      if (final && (target.tableFunction !== undefined || target.subquery !== undefined)) {
        throw this.error('FINAL is not supported for table functions or subqueries');
      }
      sample = this.parseSampleClause();
      if (sample !== undefined && (target.tableFunction !== undefined || target.subquery !== undefined)) {
        throw this.error('SAMPLE requires a MergeTree table');
      }
      const tableAlias = this.optionalTableAlias(true);
      alias = tableAlias.name;
      aliasColumns = target.subquery === undefined || target.subquery.valuesTable?.kind === 'function'
        ? undefined : tableAlias.columns;
      if (!final) final = this.consumeWord('FINAL');
      if (sample === undefined) sample = this.parseSampleClause();
      if (final && (target.tableFunction !== undefined || target.subquery !== undefined)) {
        throw this.error('FINAL is not supported for table functions or subqueries');
      }
      tableFunction = target.tableFunction;
      subquery = target.subquery;

      while (true) {
        if (this.isArrayJoinStart()) {
          if (arrayJoin !== undefined) throw this.error('ARRAY JOIN can only be specified once');
          const left = this.consumeWord('LEFT');
          this.expectWord('ARRAY');
          this.expectWord('JOIN');
          const joinItems: { expression: Expression; alias?: string }[] = [];
          do {
            const expression = this.expression();
            const itemAlias = this.consumeWord('AS') ? this.identifier() : undefined;
            joinItems.push({ expression, ...(itemAlias === undefined ? {} : { alias: itemAlias }) });
          } while (this.consumeSymbol(','));
          arrayJoin = { left, items: joinItems };
          continue;
        }

        let type: JoinType;
        let strictness: JoinStrictness = 'ALL';
        let implicitStrictness = true;
        let natural = false;
        let asofLeft = false;
        const global = this.consumeWord('GLOBAL');
        if (this.consumeSymbol(',')) {
          type = 'CROSS';
        } else if (this.consumeWord('JOIN')) {
          type = 'INNER';
        } else if (this.consumeWord('ASOF')) {
          type = 'ASOF';
          asofLeft = this.consumeWord('LEFT');
          if (asofLeft) this.consumeWord('OUTER');
          else this.consumeWord('INNER');
          this.expectWord('JOIN');
        } else if (this.consumeWord('NATURAL')) {
          natural = true;
          type = 'INNER';
          if (['INNER', 'LEFT', 'RIGHT', 'FULL'].some((word) => this.matchWord(word))) {
            type = this.identifier().toUpperCase() as JoinType;
            this.consumeWord('OUTER');
          }
          this.expectWord('JOIN');
        } else if (['SEMI', 'ANTI', 'ANY', 'ALL'].some((word) => this.matchWord(word))) {
          strictness = this.identifier().toUpperCase() as JoinStrictness;
          implicitStrictness = false;
          if (this.matchWord('JOIN')) {
            type = strictness === 'SEMI' || strictness === 'ANTI' ? 'LEFT' : 'INNER';
          } else {
            if (!['INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS'].some((word) => this.matchWord(word))) {
              throw this.error(`${strictness} JOIN requires a join direction`);
            }
            type = this.identifier().toUpperCase() as JoinType;
            this.consumeWord('OUTER');
          }
          this.expectWord('JOIN');
        } else if (['INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS'].some((word) => this.matchWord(word))) {
          type = this.identifier().toUpperCase() as JoinType;
          if ((type === 'INNER' || type === 'LEFT') && this.consumeWord('ASOF')) {
            asofLeft = type === 'LEFT';
            type = 'ASOF';
            if (asofLeft) this.consumeWord('OUTER');
          } else if (!this.consumeWord('OUTER') && ['SEMI', 'ANTI', 'ANY', 'ALL'].some((word) => this.matchWord(word))) {
            strictness = this.identifier().toUpperCase() as JoinStrictness;
            implicitStrictness = false;
            this.consumeWord('OUTER');
          }
          this.expectWord('JOIN');
        } else {
          if (global) throw this.error('GLOBAL must be followed by a JOIN');
          break;
        }

        if ((strictness === 'SEMI' || strictness === 'ANTI') && type !== 'LEFT' && type !== 'RIGHT') {
          throw this.error(`${strictness} JOIN requires LEFT or RIGHT`);
        }
        if (strictness === 'ANY' && type !== 'INNER' && type !== 'LEFT' && type !== 'RIGHT' && type !== 'FULL') {
          throw this.error(`ANY JOIN is not supported with ${type}`);
        }

        const joinedTable = this.tableSource();
        let joinedFinal = this.consumeWord('FINAL');
        if (joinedFinal && (joinedTable.tableFunction !== undefined || joinedTable.subquery !== undefined)) {
          throw this.error('FINAL is not supported for table functions or subqueries');
        }
        let joinedSample = this.parseSampleClause();
        if (joinedSample !== undefined && (joinedTable.tableFunction !== undefined || joinedTable.subquery !== undefined)) {
          throw this.error('SAMPLE requires a MergeTree table');
        }
        const joinedTableAlias = this.optionalTableAlias(true);
        const joinedAlias = joinedTableAlias.name;
        if (!joinedFinal) joinedFinal = this.consumeWord('FINAL');
        if (joinedSample === undefined) joinedSample = this.parseSampleClause();
        if (joinedFinal && (joinedTable.tableFunction !== undefined || joinedTable.subquery !== undefined)) {
          throw this.error('FINAL is not supported for table functions or subqueries');
        }
        let on: Expression | undefined;
        let using: string[] | undefined;
        if (!natural && type !== 'CROSS') {
          if (this.consumeWord('ON')) {
            on = this.expression();
          } else if (this.consumeWord('USING')) {
            const parenthesized = this.consumeSymbol('(');
            using = [this.identifier()];
            while (this.consumeSymbol(',')) using.push(this.identifier());
            if (parenthesized) this.expectSymbol(')');
          } else {
            throw this.error(`${type} JOIN requires ON or USING`);
          }
        }
        joins.push({
          type,
          strictness,
          ...(global ? { global: true } : {}),
          ...(implicitStrictness && type !== 'CROSS' && type !== 'ASOF' ? { implicitStrictness: true } : {}),
          ...(natural ? { natural: true } : {}),
          ...(joinedTable.database === undefined ? {} : { database: joinedTable.database }),
          table: joinedTable.name,
          ...(joinedTable.tableFunction === undefined ? {} : { tableFunction: joinedTable.tableFunction }),
          ...(joinedTable.subquery === undefined ? {} : { subquery: joinedTable.subquery }),
          ...(joinedAlias === undefined ? {} : { alias: joinedAlias }),
          ...(joinedTableAlias.columns === undefined || joinedTable.subquery === undefined ||
            joinedTable.subquery.valuesTable?.kind === 'function'
            ? {} : { aliasColumns: joinedTableAlias.columns }),
          ...(joinedFinal ? { final: true } : {}),
          ...(joinedSample === undefined ? {} : { sample: joinedSample }),
          ...(asofLeft ? { asofLeft: true } : {}),
          ...(on === undefined ? {} : { on }),
          ...(using === undefined ? {} : { using }),
        });
      }
    }

    let advanced = true;
    while (advanced) {
      advanced = false;
      if (this.consumeWord('PREWHERE')) {
        if (prewhere !== undefined) throw this.error('PREWHERE can only be specified once');
        if (where !== undefined) throw this.error('PREWHERE must appear before WHERE');
        prewhere = this.expression();
        advanced = true;
      } else if (this.consumeWord('WHERE')) {
        if (where !== undefined) throw this.error('WHERE can only be specified once');
        where = this.expression();
        advanced = true;
      } else if (this.consumeWord('WINDOW')) {
        if (windows.length > 0) throw this.error('WINDOW can only be specified once');
        const names = new Set<string>();
        do {
          const name = this.identifier();
          const normalizedName = name.toLowerCase();
          if (names.has(normalizedName)) throw this.error(`Window ${name} is defined more than once`);
          names.add(normalizedName);
          this.expectWord('AS');
          this.expectSymbol('(');
          const specification = this.parseWindowSpecification();
          this.expectSymbol(')');
          windows.push({ name, ...specification });
        } while (this.consumeSymbol(','));
        advanced = true;
      } else if (this.consumeWord('GROUP')) {
        this.expectWord('BY');
        groupBy = [];
        groupByAll = this.consumeWord('ALL');
        groupByModifier = undefined;
        groupingSets = undefined;
        withTotals = false;
        if (groupByAll) {
          groupBy = [];
        } else if (this.consumeWord('ROLLUP')) {
          groupByModifier = 'ROLLUP';
          groupBy = this.groupingExpressionList();
        } else if (this.consumeWord('CUBE')) {
          groupByModifier = 'CUBE';
          groupBy = this.groupingExpressionList();
        } else if (this.consumeWord('GROUPING')) {
          this.expectWord('SETS');
          groupByModifier = 'GROUPING SETS';
          groupingSets = this.groupingSetList();
          groupBy = groupingSets.flat();
        } else {
          groupBy = [this.expression()];
          while (this.consumeSymbol(',')) groupBy.push(this.expression());
        }
        while (this.consumeWord('WITH')) {
          if (this.consumeWord('TOTALS')) {
            if (withTotals) throw this.error('WITH TOTALS can only be specified once');
            withTotals = true;
          } else if (groupByModifier === undefined && this.consumeWord('ROLLUP')) {
            groupByModifier = 'ROLLUP';
          } else if (groupByModifier === undefined && this.consumeWord('CUBE')) {
            groupByModifier = 'CUBE';
          } else {
            throw this.error('GROUP BY WITH requires TOTALS, ROLLUP, or CUBE');
          }
        }
        advanced = true;
      } else if (this.consumeWord('HAVING')) {
        having = this.expression();
        advanced = true;
      } else if (this.consumeWord('QUALIFY')) {
        qualify = this.expression();
        advanced = true;
      } else if (this.consumeWord('ORDER')) {
        this.expectWord('BY');
        const all = this.matchWord('ALL');
        orderBy = [{ ...this.orderItem(), ...(all ? { all: true } : {}) }];
        while (this.consumeSymbol(',')) orderBy.push(this.orderItem());
        advanced = true;
      } else if (this.consumeWord('INTERPOLATE')) {
        if (interpolate !== undefined) throw this.error('INTERPOLATE can only be specified once');
        if (this.consumeSymbol('(')) {
          const interpolationItems: InterpolateItem[] = [];
          if (this.consumeSymbol(')')) throw this.error('INTERPOLATE requires at least one column');
          const interpolationNames = new Set<string>();
          do {
            const column = this.identifier();
            if (interpolationNames.has(column)) {
              throw this.error(`INTERPOLATE column ${column} is specified more than once`);
            }
            interpolationNames.add(column);
            const expression = this.consumeWord('AS') ? this.expression() : undefined;
            interpolationItems.push({
              column,
              ...(expression === undefined ? {} : { expression }),
            });
          } while (this.consumeSymbol(','));
          this.expectSymbol(')');
          interpolate = { items: interpolationItems };
        } else {
          interpolate = {};
        }
        advanced = true;
      } else if (this.consumeWord('LIMIT')) {
        const first = this.numberLiteral();
        let parsedOffset = 0;
        let parsedLimit = first;
        if (this.consumeSymbol(',')) {
          parsedOffset = first;
          parsedLimit = this.numberLiteral();
        } else if (this.consumeWord('OFFSET')) {
          parsedOffset = this.numberLiteral();
        }
        if (
          !Number.isSafeInteger(parsedLimit) || parsedLimit < 0 ||
          !Number.isSafeInteger(parsedOffset) || parsedOffset < 0
        ) {
          throw this.error('LIMIT must be a non-negative integer');
        }
        const withTies = this.consumeWord('WITH');
        if (withTies) this.expectWord('TIES');
        if (this.consumeWord('BY')) {
          if (withTies) throw this.error('WITH TIES cannot be used with LIMIT BY');
          const all = this.consumeWord('ALL');
          const expressions = all ? [] : [this.expression()];
          if (!all) while (this.consumeSymbol(',')) expressions.push(this.expression());
          limitBy = { limit: parsedLimit, offset: parsedOffset, expressions, ...(all ? { all: true } : {}) };
        } else {
          limit = parsedLimit;
          offset = parsedOffset === 0 ? undefined : parsedOffset;
          limitWithTies = withTies;
        }
        advanced = true;
      } else if (this.consumeWord('SETTINGS')) {
        if (settings !== undefined) throw this.error('SETTINGS can only be specified once');
        settings = [];
        const names = new Set<string>();
        do {
          const name = this.identifier();
          const normalizedName = name.toLowerCase();
          if (names.has(normalizedName)) throw this.error(`Setting ${name} is specified more than once`);
          names.add(normalizedName);
          const value = this.consumeOperator('=') ? this.expression() : undefined;
          settings.push({ name, ...(value === undefined ? {} : { value }) });
        } while (this.consumeSymbol(','));
        advanced = true;
      } else if (this.consumeWord('FORMAT')) {
        format = this.identifier();
        advanced = true;
      }
    }

    if (prewhere !== undefined && table === undefined && tableFunction === undefined && subquery === undefined) {
      throw this.error('PREWHERE requires a table in FROM');
    }

    this.inlineAliasScopes.pop();
    return {
      kind: 'select',
      items,
      ...(inlineAliases.length === 0 && !groupedAliasOverridden ? {} : { inlineAliases }),
      ...(distinct ? { distinct: true } : {}),
      ...(database === undefined ? {} : { database }),
      ...(table === undefined ? {} : { table }),
      ...(tableFunction === undefined ? {} : { tableFunction }),
      ...(subquery === undefined ? {} : { subquery }),
      ...(alias === undefined ? {} : { alias }),
      ...(aliasColumns === undefined ? {} : { aliasColumns }),
      ...(final ? { final: true } : {}),
      ...(sample === undefined ? {} : { sample }),
      joins,
      ...(arrayJoin === undefined ? {} : { arrayJoin }),
      ...(prewhere === undefined ? {} : { prewhere }),
      ...(where === undefined ? {} : { where }),
      groupBy,
      ...(groupByAll ? { groupByAll: true } : {}),
      ...(groupByModifier === undefined ? {} : { groupByModifier }),
      ...(groupingSets === undefined ? {} : { groupingSets }),
      ...(windows.length === 0 ? {} : { windows }),
      ...(withTotals ? { withTotals: true } : {}),
      ...(having === undefined ? {} : { having }),
      ...(qualify === undefined ? {} : { qualify }),
      orderBy,
      ...(interpolate === undefined ? {} : { interpolate }),
      ...(limit === undefined ? {} : { limit }),
      ...(offset === undefined ? {} : { offset }),
      ...(limitWithTies ? { limitWithTies: true } : {}),
      ...(limitBy === undefined ? {} : { limitBy }),
      ...(settings === undefined ? {} : { settings }),
      ...(format === undefined ? {} : { format }),
    };
  }

  private parseSetOperationBranches(): { branches: UnionBranch[]; format?: string } {
    const branches: UnionBranch[] = [];
    let format: string | undefined;
    while (true) {
      let operator: SetOperationOperator;
      if (this.consumeWord('UNION')) operator = 'UNION';
      else if (this.consumeWord('INTERSECT')) operator = 'INTERSECT';
      else if (this.consumeWord('EXCEPT')) operator = 'EXCEPT';
      else break;
      let mode: UnionMode | undefined;
      if (this.consumeWord('ALL')) mode = 'ALL';
      else if (this.consumeWord('DISTINCT')) mode = 'DISTINCT';
      else if (operator !== 'UNION') mode = 'ALL';
      if (this.consumeSymbol('(')) {
        const query = this.parseGroupedQueryBody();
        if (query.format !== undefined) format = query.format;
        branches.push({ operator, ...(mode === undefined ? {} : { mode }), query });
        continue;
      }
      let branch: SelectStatement;
      if (this.consumeWord('SELECT')) branch = this.parseSelectCore();
      else if (this.consumeWord('WITH')) branch = this.parseWithSelect(false);
      else throw this.error('Expected SELECT, WITH, or a parenthesized query');
      if (branch.format !== undefined) format = branch.format;
      branches.push({ operator, ...(mode === undefined ? {} : { mode }), query: branch });
    }
    return { branches, ...(format === undefined ? {} : { format }) };
  }

  private parseGroupedSelect(): SelectStatement {
    const head = this.parseGroupedQueryBody();
    const { branches, format } = this.parseSetOperationBranches();
    if (branches.length === 0) return head;
    return {
      kind: 'select', items: [], joins: [], groupBy: [], orderBy: [],
      unionHead: head, union: branches, ...(format === undefined ? {} : { format }),
    };
  }

  private parseGroupedQueryBody(): SelectStatement {
    const query = this.parseSelectQuery();
    this.expectSymbol(')');
    let settings: readonly QuerySetting[] | undefined;
    let format: string | undefined;
    while (true) {
      if (this.consumeWord('SETTINGS')) {
        if (settings !== undefined) throw this.error('SETTINGS can only be specified once');
        settings = this.parseQuerySettings();
      } else if (this.consumeWord('FORMAT')) {
        if (format !== undefined) throw this.error('FORMAT can only be specified once');
        format = this.identifier();
      } else break;
    }
    return {
      ...query,
      ...(settings === undefined ? {} : { outerSettings: [...(query.outerSettings ?? []), ...settings] }),
      ...(format === undefined ? {} : { format }),
    };
  }

  private groupingExpressionList(): Expression[] {
    this.expectSymbol('(');
    const expressions: Expression[] = [];
    if (!this.consumeSymbol(')')) {
      expressions.push(this.expression());
      while (this.consumeSymbol(',')) expressions.push(this.expression());
      this.expectSymbol(')');
    }
    return expressions;
  }

  private groupingSetList(): Expression[][] {
    this.expectSymbol('(');
    const sets = [this.groupingExpressionList()];
    while (this.consumeSymbol(',')) sets.push(this.groupingExpressionList());
    this.expectSymbol(')');
    return sets;
  }

  private parseWithSelect(includeSetOperations = true): SelectStatement {
    const inlineAliases: WithExpressionDefinition[] = [];
    this.inlineAliasScopes.push(inlineAliases);
    const recursive = this.consumeWord('RECURSIVE');
    const tableScope = this.captureTables ? new Set<string>() : undefined;
    if (tableScope !== undefined) this.tableScopes.push(tableScope);
    const ctes: CommonTableExpression[] = [];
    const withExpressions: WithExpressionDefinition[] = [];
    do {
      if (this.isWithCteDefinition()) {
        const name = this.identifier();
        tableScope?.add(name);
        this.expectWord('AS');
        const materialized = this.consumeWord('MATERIALIZED');
        this.expectSymbol('(');
        const query = this.parseSelectQuery();
        this.expectSymbol(')');
        ctes.push({ name, query, ...(recursive ? { recursive: true as const } : {}),
          ...(materialized ? { materialized: true as const } : {}) });
      } else {
        const expression = this.expression();
        this.expectWord('AS');
        const name = this.identifier();
        withExpressions.push({ name, expression });
      }
    } while (this.consumeSymbol(','));
    this.expectWord('SELECT');
    this.inlineAliasScopes.pop();
    const query = includeSetOperations ? this.parseSelect() : this.parseSelectCore();
    const result: SelectStatement = {
      ...query,
      ...(inlineAliases.length === 0 ? {} : { inlineAliases: [...inlineAliases, ...query.inlineAliases ?? []] }),
      ...(ctes.length === 0 ? {} : { ctes }),
      ...(withExpressions.length === 0 ? {} : { withExpressions }),
    };
    if (tableScope !== undefined) this.tableScopes.pop();
    return result;
  }

  private isWithCteDefinition(): boolean {
    const name = this.peek();
    const as = this.tokens[this.position + 1];
    const modifier = this.tokens[this.position + 2];
    const openParenthesis = modifier?.kind === 'word' && modifier.text.toUpperCase() === 'MATERIALIZED'
      ? this.tokens[this.position + 3] : modifier;
    return (name.kind === 'word' || name.kind === 'quotedIdentifier') &&
      as?.kind === 'word' && as.text.toUpperCase() === 'AS' &&
      openParenthesis?.kind === 'symbol' && openParenthesis.text === '(';
  }

  private consumeWordBeforeOpenParenthesis(word: string): boolean {
    const next = this.tokens[this.position + 1];
    if (!this.matchWord(word) || next?.kind !== 'symbol' || next.text !== '(') return false;
    this.position += 1;
    return true;
  }

  private parseSelectQuery(): SelectStatement {
    if (this.consumeSymbol('(')) return this.parseGroupedSelect();
    if (this.consumeWord('WITH')) return this.parseWithSelect();
    this.expectWord('SELECT');
    return this.parseSelect();
  }

  private orderItem(allowFill = true): OrderItem {
    const expression = this.expression();
    let direction: 'ASC' | 'DESC' = 'ASC';
    if (this.consumeWord('ASC')) direction = 'ASC';
    else if (this.consumeWord('DESC')) direction = 'DESC';
    let nulls: OrderItem['nulls'];
    if (this.consumeWord('NULLS')) {
      if (this.consumeWord('FIRST')) nulls = 'FIRST';
      else if (this.consumeWord('LAST')) nulls = 'LAST';
      else throw this.error('Expected FIRST or LAST after NULLS');
    }
    let fill: OrderItem['fill'];
    if (this.consumeWord('WITH')) {
      if (!allowFill) throw this.error('WITH FILL is only supported in the SELECT ORDER BY clause');
      this.expectWord('FILL');
      const from = this.consumeWord('FROM') ? this.expression() : undefined;
      const to = this.consumeWord('TO') ? this.expression() : undefined;
      const step = this.consumeWord('STEP') ? this.expression() : undefined;
      const staleness = this.consumeWord('STALENESS') ? this.expression() : undefined;
      if (from !== undefined && staleness !== undefined) {
        throw this.error('WITH FILL cannot combine FROM and STALENESS');
      }
      fill = {
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(step === undefined ? {} : { step }),
        ...(staleness === undefined ? {} : { staleness }),
      };
    }
    return { expression, direction, ...(nulls === undefined ? {} : { nulls }), ...(fill === undefined ? {} : { fill }) };
  }

  private tableSource(): {
    readonly database?: string;
    readonly name: string;
    readonly tableFunction?: SelectTableFunction;
    readonly subquery?: SelectStatement;
  } {
    if (this.consumeSymbol('(')) {
      if (this.consumeWord('VALUES')) {
        const subquery = this.parseValuesTableQuery();
        this.expectSymbol(')');
        return { name: 'values', subquery };
      }
      const subquery = this.parseSelectQuery();
      this.expectSymbol(')');
      return { name: 'subquery', subquery };
    }
    const sourcePosition = this.peek().position;
    const first = this.identifier();
    if (first.toUpperCase() === 'VALUES' && this.consumeSymbol('(')) {
      const arguments_: Expression[] = [];
      if (!this.consumeSymbol(')')) {
        arguments_.push(this.expression());
        while (this.consumeSymbol(',')) arguments_.push(this.expression());
        this.expectSymbol(')');
      }
      if (arguments_.length === 0) throw this.error('VALUES requires at least one argument');
      const firstArgument = arguments_[0]!;
      return { name: 'values', subquery: {
        kind: 'select', items: [{ expression: { kind: 'star' } }], joins: [], groupBy: [], orderBy: [],
        valuesTable: {
          kind: 'function', arguments: arguments_,
          schemaCandidate: arguments_.length > 1 && firstArgument.kind === 'literal' &&
            typeof firstArgument.value === 'string',
        },
      } };
    }
    if (this.consumeSymbol('(')) {
      return { name: first.toLowerCase(), tableFunction: this.parseTableFunction(first) };
    }
    if (this.consumeSymbol('.')) return { database: first, name: this.identifier() };
    if (this.captureTables) this.tableReferences.push({ position: sourcePosition, name: first, scopes: [...this.tableScopes] });
    return { name: first };
  }

  private parseTableFunction(name: string): SelectTableFunction {
    const normalizedName = name.toLowerCase();
    if (normalizedName === 'generaterandom') {
      const args: Expression[] = [];
      let settings: QuerySetting[] | undefined;
      if (!this.consumeSymbol(')')) {
        do {
          if (this.consumeWord('SETTINGS')) {
            settings = this.parseQuerySettings();
            break;
          }
          args.push(this.expression());
        } while (this.consumeSymbol(','));
        this.expectSymbol(')');
      }
      if (args.length > 4) throw this.error('generateRandom accepts at most four arguments');
      return { kind: 'generateRandom', arguments: args, ...(settings === undefined ? {} : { settings }) };
    }
    if (normalizedName === 'merge') {
      const args = [this.expression()];
      if (this.consumeSymbol(',')) args.push(this.expression());
      this.expectSymbol(')');
      return { kind: 'merge', arguments: args };
    }
    if (normalizedName === 'input') {
      const structure = this.expression();
      this.expectSymbol(')');
      return { kind: 'input', structure };
    }
    if (normalizedName === 'format') {
      const args: Expression[] = [];
      if (!this.consumeSymbol(')')) {
        args.push(this.expression());
        while (this.consumeSymbol(',')) args.push(this.expression());
        this.expectSymbol(')');
      }
      if (args.length < 1 || args.length > 3) throw this.error('format requires one to three arguments');
      if (args.length > 1 && args[0]?.kind === 'identifier') {
        args[0] = { kind: 'literal', value: args[0].name };
      }
      return { kind: 'format', arguments: args };
    }
    if (normalizedName === 'file') {
      let path: string | readonly string[];
      if (this.consumeSymbol('[')) {
        const paths: string[] = [];
        if (!this.consumeSymbol(']')) {
          paths.push(this.engineStringOrIdentifier());
          while (this.consumeSymbol(',')) paths.push(this.engineStringOrIdentifier());
          this.expectSymbol(']');
        }
        if (paths.length === 0) throw this.error('file requires at least one path');
        path = paths;
      } else path = this.engineStringOrIdentifier();
      const format = this.consumeSymbol(',') ? this.engineStringOrIdentifier() : undefined;
      const structure = this.consumeSymbol(',') ? this.engineStringOrIdentifier() : undefined;
      const compression = this.consumeSymbol(',') ? this.engineStringOrIdentifier() : undefined;
      this.expectSymbol(')');
      return {
        kind: 'file', path,
        ...(format === undefined ? {} : { format }),
        ...(structure === undefined ? {} : { structure }),
        ...(compression === undefined ? {} : { compression }),
      };
    }
    if (normalizedName === 'cluster') {
      const clusterName = this.engineStringOrIdentifier();
      this.expectSymbol(',');
      const database = this.engineStringOrIdentifier();
      this.expectSymbol(',');
      const table = this.engineStringOrIdentifier();
      const shardingKey = this.consumeSymbol(',') ? this.expression() : undefined;
      this.expectSymbol(')');
      return {
        kind: 'cluster',
        clusterName,
        database,
        table,
        ...(shardingKey === undefined ? {} : { shardingKey }),
      };
    }
    if (normalizedName === 'remote' || normalizedName === 'remotesecure') {
      const address = this.engineStringOrIdentifier();
      this.expectSymbol(',');
      const database = this.engineStringOrIdentifier();
      this.expectSymbol(',');
      const table = this.engineStringOrIdentifier();
      if (!this.consumeSymbol(',')) throw this.error(`${name} requires an explicit remote user`);
      const user = this.engineStringOrIdentifier();
      if (user.length === 0) throw this.error(`${name} requires a nonempty remote user`);
      let password = '';
      let shardingKey: Expression | undefined;
      if (this.consumeSymbol(',')) {
        if (this.peek().kind === 'string') {
          password = this.stringLiteral();
          if (this.consumeSymbol(',')) shardingKey = this.expression();
        } else {
          shardingKey = this.expression();
        }
      }
      this.expectSymbol(')');
      return {
        kind: 'remote',
        address,
        database,
        table,
        user,
        password,
        secure: normalizedName === 'remotesecure',
        ...(shardingKey === undefined ? {} : { shardingKey }),
      };
    }
    if (normalizedName !== 'numbers' && normalizedName !== 'numbers_mt' &&
        normalizedName !== 'zeros' && normalizedName !== 'zeros_mt' &&
        normalizedName !== 'generate_series' && normalizedName !== 'generateseries') {
      throw this.error(`Unsupported table function ${name}`);
    }
    const arguments_: Expression[] = [];
    if (!this.consumeSymbol(')')) {
      arguments_.push(this.expression());
      while (this.consumeSymbol(',')) arguments_.push(this.expression());
      this.expectSymbol(')');
    }
    const isZeros = normalizedName === 'zeros' || normalizedName === 'zeros_mt';
    const isSeries = normalizedName === 'generate_series' || normalizedName === 'generateseries';
    if (isZeros && arguments_.length > 1) throw this.error(`${name} accepts at most one argument`);
    if (isSeries && (arguments_.length < 2 || arguments_.length > 3)) {
      throw this.error(`${name} accepts two or three arguments`);
    }
    if (arguments_.length > 3) throw this.error('numbers accepts at most three arguments');
    const sourceName = isSeries ? 'generate_series' :
      normalizedName === 'numbers_mt' || normalizedName === 'zeros' || normalizedName === 'zeros_mt'
        ? normalizedName : undefined;
    const source: Pick<NumbersTableFunction, 'sourceName'> = sourceName === undefined ? {} : { sourceName };
    return { ...source, arguments: arguments_, start: 0n, step: 1n };
  }

  private optionalTableAlias(allowColumnAliases = false): {
    readonly name?: string;
    readonly columns?: readonly string[];
  } {
    let name: string | undefined;
    if (this.consumeWord('AS')) {
      name = this.identifier();
    } else {
      const token = this.peek();
      if (token.kind !== 'word' && token.kind !== 'quotedIdentifier') return {};
      const reserved = new Set([
        'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'FORMAT', 'UNION', 'JOIN', 'INNER', 'LEFT', 'RIGHT',
        'FULL', 'CROSS', 'OUTER', 'SEMI', 'ANTI', 'ANY', 'ALL', 'ASOF', 'NATURAL', 'ON', 'USING', 'ARRAY', 'PREWHERE',
        'SAMPLE', 'FINAL', 'SETTINGS', 'INTERSECT', 'EXCEPT', 'WINDOW', 'QUALIFY', 'INTERPOLATE', 'GLOBAL',
      ]);
      if (reserved.has(token.text.toUpperCase())) return {};
      name = this.identifier();
    }
    if (!allowColumnAliases || !this.consumeSymbol('(')) return { name };
    const columns = [this.identifier()];
    while (this.consumeSymbol(',')) columns.push(this.identifier());
    this.expectSymbol(')');
    return { name, columns };
  }

  private parseValuesTableQuery(): SelectStatement {
    const rows: Expression[][] = [];
    do {
      this.expectSymbol('(');
      const row = [this.expression()];
      while (this.consumeSymbol(',')) row.push(this.expression());
      this.expectSymbol(')');
      if (rows.length > 0 && row.length !== rows[0]!.length) {
        throw this.error('VALUES rows must have the same number of columns');
      }
      rows.push(row);
    } while (this.consumeSymbol(','));

    return {
      kind: 'select', items: [{ expression: { kind: 'star' } }], joins: [], groupBy: [], orderBy: [],
      valuesTable: { kind: 'rows', rows },
    };
  }

  private isArrayJoinStart(): boolean {
    const offset = this.matchWord('LEFT') ? 1 : 0;
    return this.tokens[this.position + offset]?.kind === 'word' &&
      this.tokens[this.position + offset]?.text.toUpperCase() === 'ARRAY' &&
      this.tokens[this.position + offset + 1]?.kind === 'word' &&
      this.tokens[this.position + offset + 1]?.text.toUpperCase() === 'JOIN';
  }

  private expression(minimumPrecedence = 0): Expression {
    const first = this.peek();
    const start = first.position;
    let left = this.postfix(this.primary(), first);
    while (true) {
      if (this.matchWord('IS')) {
        const precedence = 3;
        if (precedence < minimumPrecedence) break;
        this.consumeWord('IS');
        const negated = this.consumeWord('NOT');
        if (this.consumeWord('DISTINCT')) {
          this.expectWord('FROM');
          const right = this.expression(precedence + 1);
          left = { kind: 'function', name: negated ? 'isnotdistinctfrom' : 'isdistinctfrom',
            originalName: negated ? 'isNotDistinctFrom' : 'isDistinctFrom', arguments: [left, right] };
        } else if (this.consumeWord('UNKNOWN')) {
          left = { kind: 'unary', operator: negated ? 'IS NOT NULL' : 'IS NULL', operand: left };
        } else if (this.matchWord('TRUE') || this.matchWord('FALSE')) {
          const value = this.consumeWord('TRUE');
          if (!value) this.expectWord('FALSE');
          left = { kind: 'function', name: negated ? 'isdistinctfrom' : 'isnotdistinctfrom',
            originalName: negated ? 'isDistinctFrom' : 'isNotDistinctFrom',
            arguments: [left, { kind: 'literal', value }] };
        } else {
          this.expectWord('NULL');
          left = { kind: 'unary', operator: negated ? 'IS NOT NULL' : 'IS NULL', operand: left };
        }
        continue;
      }
      const notBetween = this.matchWord('NOT') &&
        this.tokens[this.position + 1]?.kind === 'word' &&
        this.tokens[this.position + 1]?.text.toUpperCase() === 'BETWEEN';
      if (this.matchWord('BETWEEN') || notBetween) {
        const precedence = 3;
        if (precedence < minimumPrecedence) break;
        this.position += notBetween ? 2 : 1;
        const lower = this.expression(precedence + 1);
        this.expectWord('AND');
        const upper = this.expression(precedence + 1);
        left = {
          kind: 'binary',
          operator: notBetween ? 'NOT BETWEEN' : 'BETWEEN',
          left,
          right: { kind: 'tuple', elements: [lower, upper] },
        };
        continue;
      }
      const notLike = this.matchWord('NOT') &&
        this.tokens[this.position + 1]?.kind === 'word' &&
        ['LIKE', 'ILIKE'].includes(this.tokens[this.position + 1]?.text.toUpperCase() ?? '');
      const matchOperator = notLike
        ? this.tokens[this.position + 1]?.text.toUpperCase()
        : this.matchWord('LIKE') || this.matchWord('ILIKE')
          ? this.peek().text.toUpperCase()
          : undefined;
      if (matchOperator !== undefined) {
        const precedence = 3;
        if (precedence < minimumPrecedence) break;
        this.position += notLike ? 2 : 1;
        const pattern = this.expression(precedence + 1);
        const escape = this.consumeWord('ESCAPE') ? this.expression(precedence + 1) : undefined;
        left = {
          kind: 'binary',
          operator: `${notLike ? 'NOT ' : ''}${matchOperator}`,
          left,
          right: escape === undefined
            ? pattern
            : { kind: 'tuple', elements: [pattern, escape] },
        };
        continue;
      }
      const notIn = this.matchWord('NOT') &&
        this.tokens[this.position + 1]?.kind === 'word' &&
        this.tokens[this.position + 1]?.text.toUpperCase() === 'IN';
      const nextWord = (offset: number) => this.tokens[this.position + offset]?.kind === 'word'
        ? this.tokens[this.position + offset]?.text.toUpperCase() : undefined;
      const globalIn = this.matchWord('GLOBAL') &&
        (nextWord(1) === 'IN' || nextWord(1) === 'NOT' && nextWord(2) === 'IN');
      const globalNotIn = globalIn && nextWord(1) === 'NOT';
      if (this.matchWord('IN') || notIn || globalIn) {
        const precedence = 3;
        if (precedence < minimumPrecedence) break;
        this.position += globalIn ? globalNotIn ? 3 : 2 : notIn ? 2 : 1;
        const negated = notIn || globalNotIn;
        const global = globalIn ? { global: true as const } : {};
        if (this.matchSymbol('(') && this.tokens[this.position + 1]?.text === ')') {
          this.position += 2;
          left = { kind: 'membership', operand: left, values: [], negated, ...global };
          continue;
        }
        const rightStart = this.position;
        const right = this.expression(precedence + 1);
        left = right.kind === 'scalarSubquery'
          ? { kind: 'membership', operand: left, values: [], subquery: right.query, subquerySql: right.displayName, negated, ...global }
          : {
              kind: 'membership', operand: left,
              values: right.kind === 'tuple' && this.parenthesizedListHasComma(rightStart) ? right.elements : [right],
              negated, ...global,
            };
        continue;
      }
      const operator = this.peekOperator();
      if (operator === undefined) break;
      if (operator === '->') {
        if (minimumPrecedence > 0) break;
        const parameters = lambdaParameters(left);
        if (parameters === undefined) throw this.error('Lambda parameters must be identifiers');
        this.consumeOperator('->');
        if (new Set(parameters).size !== parameters.length) {
          throw this.error('Lambda parameter names must be unique');
        }
        return { kind: 'lambda', parameters, body: this.expression() };
      }
      const precedence = operatorPrecedence(operator);
      if (precedence < minimumPrecedence) break;
      const operatorToken = this.peek();
      this.position += 1;
      const right = this.expression(precedence + 1);
      if (operator === '/' && this.divisionRewrites !== undefined) {
        this.divisionRewrites.set(operatorToken.position, {
          start: operatorToken.position, end: operatorToken.end, replacement: ',',
          wrapStart: start, wrapEnd: this.tokens[this.position - 1]!.end,
        });
      }
      left = { kind: 'binary', operator: operator.toUpperCase(), left, right };
    }
    return left;
  }

  private postfix(initial: Expression, first: Token): Expression {
    let left = initial;
    while (true) {
      const tupleIndex = this.peek();
      if (tupleIndex.kind === 'number' && /^\.[0-9]+$/.test(tupleIndex.text)) {
        this.position += 1;
        left = { kind: 'function', name: 'tupleelement', arguments: [
          left, { kind: 'literal', value: Number(tupleIndex.text.slice(1)) },
        ] };
        continue;
      }
      if (this.consumeSymbol('.')) {
        const field = this.identifier();
        left = { kind: 'function', name: 'tupleelement', arguments: [left, { kind: 'literal', value: field }] };
        continue;
      }
      if (this.consumeSymbol('[')) {
        const key = this.expression();
        this.expectSymbol(']');
        left = { kind: 'function', name: 'arrayelement', arguments: [left, key] };
        continue;
      }
      const end = this.tokens[this.position - 1]?.end ?? first.end;
      if (this.consumeOperator('::')) {
        const text = this.sourceSql.slice(first.position, end);
        const literal = (first.kind === 'number' || first.text === '-' && /^-\d|^-\./.test(text) ||
          first.text === '[' || first.text === '(' && left.kind === 'tuple') && isCastLiteral(left);
        const value: Expression = literal
          ? { kind: 'literal', value: /^-0+$/.test(text) ? text.slice(1) : text }
          : left;
        const type = this.dataType();
        left = { kind: 'function', name: 'cast', arguments: [value, { kind: 'literal', value: type }] };
        continue;
      }
      return left;
    }
  }

  private parenthesizedListHasComma(start: number): boolean {
    if (this.tokens[start]?.text !== '(') return false;
    let depth = 0;
    for (let index = start; index < this.position; index += 1) {
      const token = this.tokens[index]!;
      if (token.kind !== 'symbol') continue;
      if (token.text === '(' || token.text === '[' || token.text === '{') depth += 1;
      else if (token.text === ')' || token.text === ']' || token.text === '}') {
        depth -= 1;
        if (depth === 0) return false;
      } else if (token.text === ',' && depth === 1) return true;
    }
    return false;
  }

  private primary(): Expression {
    if (this.consumeOperator('-')) {
      const sign = this.tokens[this.position - 1]!;
      const token = this.peek();
      const literalSign = token.kind === 'number';
      if (literalSign && /^\d+$/.test(token.text) && BigInt(token.text) > (1n << 63n)) {
        this.position += 1;
        const value = -Number(token.text);
        if (!Number.isFinite(value)) throw this.error('Number is outside the supported range');
        return { kind: 'literal', value, dataType: 'Float64' };
      }
      const operand = this.primary();
      return { kind: 'unary', operator: '-', operand: literalSign && sign.end === token.position
        ? operand : this.postfix(operand, token), ...(literalSign ? { literalSign: true } : {}) };
    }
    if (this.consumeOperator('+')) {
      const sign = this.tokens[this.position - 1]!;
      const token = this.peek();
      const literalSign = token.kind === 'number';
      const operand = this.primary();
      return { kind: 'unary', operator: '+', operand: literalSign && sign.end === token.position
        ? operand : this.postfix(operand, token), ...(literalSign ? { literalSign: true } : {}) };
    }
    if (this.consumeWord('NOT')) {
      return { kind: 'unary', operator: 'NOT', operand: this.primary() };
    }
    if (this.consumeWord('INTERVAL')) {
      let sign = 1;
      if (this.consumeOperator('-')) sign = -1;
      else this.consumeOperator('+');
      const offset = sign * this.numberLiteral();
      if (!Number.isSafeInteger(offset)) {
        throw this.error('INTERVAL offsets must be safe integers');
      }
      const unit = this.identifier().toUpperCase();
      const units: readonly string[] = [
        'NANOSECOND', 'MICROSECOND', 'MILLISECOND', 'SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR',
      ];
      if (!units.includes(unit)) {
        throw this.error(`Unsupported INTERVAL unit ${unit}`);
      }
      return {
        kind: 'function',
        name: `tointerval${unit.toLowerCase()}`,
        arguments: [{ kind: 'literal', value: offset }],
      };
    }
    if (this.consumeSymbol('[')) return this.parseArrayExpression();
    if (this.matchSymbol('{')) {
      const parameter = this.tryParseQueryParameter();
      if (parameter !== undefined) return parameter;
      this.expectSymbol('{');
      return this.parseMapExpression();
    }
    if (this.matchWord('CASE')) {
      const start = this.peek().position;
      this.consumeWord('CASE');
      const operand = this.matchWord('WHEN') ? undefined : this.expression();
      const branches: { condition: Expression; result: Expression }[] = [];
      while (this.consumeWord('WHEN')) {
        const condition = this.expression();
        this.expectWord('THEN');
        const result = this.expression();
        branches.push({ condition, result });
      }
      if (branches.length === 0) throw this.error('CASE requires at least one WHEN branch');
      const elseExpression = this.consumeWord('ELSE') ? this.expression() : undefined;
      const closing = this.peek();
      this.expectWord('END');
      return {
        kind: 'case',
        ...(operand === undefined ? {} : { operand }),
        branches,
        ...(elseExpression === undefined ? {} : { elseExpression }),
        displayName: this.sourceSql.slice(start, closing.position + closing.text.length),
      };
    }
    if (this.consumeSymbol('(')) {
      if (this.consumeSymbol(')')) return { kind: 'tuple', elements: [] };
      if (this.matchWord('SELECT') || this.matchWord('WITH')) {
        const opening = this.tokens[this.position - 1];
        const query = this.parseSelectQuery();
        const closing = this.peek();
        this.expectSymbol(')');
        return {
          kind: 'scalarSubquery',
          query,
          displayName: this.sourceSql.slice(opening?.position ?? 0, closing.position + 1),
        };
      }
      const original = this.expression();
      const expression = this.parseInlineAlias(original);
      if (this.consumeSymbol(',')) {
        const elements = [expression];
        while (!this.matchSymbol(')')) {
          elements.push(this.parseInlineAlias(this.expression()));
          if (!this.consumeSymbol(',')) break;
        }
        this.expectSymbol(')');
        return { kind: 'tuple', elements };
      }
      this.expectSymbol(')');
      if (expression !== original) {
        const definition = this.inlineAliasScopes.at(-1)?.findLast((item) => item.name ===
          (expression.kind === 'identifier' ? expression.name : undefined));
        if (definition !== undefined) this.groupedAliases.set(expression, definition);
      }
      return expression;
    }

    const token = this.peek();
    if (token.kind === 'string') {
      this.position += 1;
      return { kind: 'literal', value: token.literalValue ?? token.text };
    }
    if (token.kind === 'number') {
      this.position += 1;
      return {
        kind: 'literal',
        value: parseNumber(token.text),
        ...(/[.eE]/.test(token.text) ? { numericText: token.text } : {}),
      };
    }
    if (this.consumeWord('NULL')) return { kind: 'literal', value: null };
    if (this.consumeWord('TRUE')) return { kind: 'literal', value: true };
    if (this.consumeWord('FALSE')) return { kind: 'literal', value: false };
    if (token.kind === 'word' && /^(?:nan|inf|infinity)$/i.test(token.text) &&
        this.tokens[this.position + 1]?.text !== '(') {
      this.position += 1;
      return { kind: 'literal', value: /^nan$/i.test(token.text) ? NaN : Infinity, dataType: 'Float64' };
    }
    if (this.consumeOperator('*')) return { kind: 'star' };
    if (this.matchWord('EXISTS')) {
      const start = this.peek().position;
      this.consumeWord('EXISTS');
      this.expectSymbol('(');
      const query = this.parseSelectQuery();
      const closing = this.peek();
      this.expectSymbol(')');
      return {
        kind: 'existsSubquery',
        query,
        displayName: this.sourceSql.slice(start, closing.position + 1),
      };
    }

    if (token.kind === 'word' || token.kind === 'quotedIdentifier') {
      const start = token.position;
      const name = this.identifier();
      if (name.toLowerCase() === 'array' && this.consumeSymbol('[')) return this.parseArrayExpression();
      if (this.consumeSymbol('(')) {
        if (name === 'divide' && this.divisionRewrites !== undefined) {
          this.divisionRewrites.set(token.position, {
            start: token.position, end: token.end, replacement: 'divideExact',
          });
        }
        let args: Expression[] = [];
        if (!this.consumeSymbol(')')) {
          args.push(this.parseNamedLambda() ?? this.expression());
          if (name.toLowerCase() === 'cast' && this.consumeWord('AS')) {
            args.push({ kind: 'literal', value: this.dataType() });
            this.expectSymbol(')');
            return { kind: 'function', name: 'cast', arguments: args };
          }
          args[0] = this.parseInlineAlias(args[0]!);
          while (this.consumeSymbol(',')) args.push(this.parseInlineAlias(this.expression()));
          this.expectSymbol(')');
        }
        let parameters: Expression[] | undefined;
        if (this.consumeSymbol('(')) {
          parameters = args;
          args = [];
          if (!this.consumeSymbol(')')) {
            args.push(this.parseInlineAlias(this.parseNamedLambda() ?? this.expression()));
            while (this.consumeSymbol(',')) args.push(this.parseInlineAlias(this.expression()));
            this.expectSymbol(')');
          }
        }
        const normalizedName = normalizeAggregateFunctionAlias(name);
        if (normalizedName === 'groupconcat' && args.length === 2) {
          const separator = args[1]!;
          if (separator.kind !== 'literal' || typeof separator.value !== 'string' && !(separator.value instanceof Uint8Array)) {
            throw this.error('groupConcat expects a constant String delimiter');
          }
          parameters = [separator, ...(parameters?.slice(1) ?? [])];
          args = [args[0]!];
        }
        let nullTreatment: 'IGNORE' | 'RESPECT' | undefined;
        if (this.consumeWord('IGNORE')) {
          this.expectWord('NULLS');
          nullTreatment = 'IGNORE';
        } else if (this.consumeWord('RESPECT')) {
          this.expectWord('NULLS');
          nullTreatment = 'RESPECT';
        }
        if (this.consumeWord('OVER')) {
          let windowName: string | undefined;
          let specification: WindowSpecification;
          let displayName: string;
          if (this.consumeSymbol('(')) {
            specification = this.parseWindowSpecification();
            const closing = this.peek();
            this.expectSymbol(')');
            displayName = this.sourceSql.slice(start, closing.position + 1);
          } else {
            windowName = this.identifier();
            specification = { partitionBy: [], orderBy: [] };
            displayName = this.sourceSql.slice(start, this.peek().position).trim();
          }
          const functionName = normalizeAggregateFunctionAlias(name);
          if (['row_number', 'rank', 'dense_rank'].includes(functionName) && args.length !== 0) {
            throw this.error(`Unsupported window function ${name}`);
          }
          return {
            kind: 'windowFunction',
            name: functionName,
            arguments: args,
            ...(parameters === undefined ? {} : { parameters }),
            ...specification,
            ...(windowName === undefined ? {} : { windowName }),
            ...(nullTreatment === undefined ? {} : { nullTreatment }),
            displayName,
          };
        }
        if (nullTreatment !== undefined) throw this.error('NULLS treatment requires a window function');
        return { kind: 'function', name: normalizedName, arguments: args,
          ...(normalizedName === name.toLowerCase() ? {} : { displayName: name }),
          ...(normalizedName.startsWith('windowfunnel') || /^sequence(?:match|count)/.test(normalizedName) ? { originalName: name } :
            name === normalizedName && !/^(?:groupconcat|retention|groupbitmap|bitmap|subbitmap|simplelinearregression|timeseries|argand(?:min|max)|avgweighted|quantiles?(?:tdigest|timing|deterministic|dd)(?:weighted)?)/.test(normalizedName) ? {} : { originalName: name }),
          ...(parameters === undefined ? {} : { parameters }) };
      }
      let fullName = name;
      while (this.consumeSymbol('.')) {
        if (this.consumeOperator('*')) return { kind: 'star', qualifier: fullName };
        fullName += `.${this.identifier()}`;
      }
      return { kind: 'identifier', name: fullName };
    }

    throw this.error(`Expected an expression, received ${JSON.stringify(token.text)}`);
  }

  private parseWindowFrame(): WindowFrame | undefined {
    const unit = this.consumeWord('ROWS')
      ? 'ROWS'
      : this.consumeWord('RANGE')
        ? 'RANGE'
        : this.consumeWord('GROUPS')
          ? 'GROUPS'
          : undefined;
    if (unit === undefined) return undefined;
    let start: WindowFrameBound;
    let end: WindowFrameBound = { kind: 'currentRow' };
    if (this.consumeWord('BETWEEN')) {
      start = this.parseWindowFrameBound();
      this.expectWord('AND');
      end = this.parseWindowFrameBound();
    } else {
      start = this.parseWindowFrameBound();
    }
    const hasInterval = start.kind === 'interval' || end.kind === 'interval';
    if (unit !== 'RANGE' && hasInterval) {
      throw this.error('INTERVAL offsets require a RANGE frame');
    }
    if (start.kind === 'unbounded' && start.direction === 'FOLLOWING') {
      throw this.error('UNBOUNDED FOLLOWING cannot start a window frame');
    }
    if (end.kind === 'unbounded' && end.direction === 'PRECEDING') {
      throw this.error('UNBOUNDED PRECEDING cannot end a window frame');
    }
    const hasExpression = (bound: WindowFrameBound) => bound.kind === 'offset' && bound.expression !== undefined;
    if (!hasInterval && !hasExpression(start) && !hasExpression(end) &&
        windowFrameBoundPosition(start) > windowFrameBoundPosition(end)) {
      throw this.error('Window frame start cannot follow its end');
    }
    return { unit, start, end };
  }

  private parseWindowSpecification(): WindowSpecification {
    const partitionBy: Expression[] = [];
    if (this.consumeWord('PARTITION')) {
      this.expectWord('BY');
      partitionBy.push(this.expression());
      while (this.consumeSymbol(',')) partitionBy.push(this.expression());
    }
    const orderBy: OrderItem[] = [];
    if (this.consumeWord('ORDER')) {
      this.expectWord('BY');
      orderBy.push(this.orderItem(false));
      while (this.consumeSymbol(',')) orderBy.push(this.orderItem(false));
    }
    const frame = this.parseWindowFrame();
    if (
      frame?.unit === 'RANGE' &&
      (frame.start.kind === 'offset' || frame.start.kind === 'interval' ||
        frame.end.kind === 'offset' || frame.end.kind === 'interval') &&
      orderBy.length !== 1
    ) {
      throw this.error('RANGE frame offsets require exactly one ORDER BY expression');
    }
    return {
      partitionBy,
      orderBy,
      ...(frame === undefined ? {} : { frame }),
    };
  }

  private parseWindowFrameBound(): WindowFrameBound {
    if (this.consumeWord('UNBOUNDED')) {
      if (this.consumeWord('PRECEDING')) return { kind: 'unbounded', direction: 'PRECEDING' };
      this.expectWord('FOLLOWING');
      return { kind: 'unbounded', direction: 'FOLLOWING' };
    }
    if (this.consumeWord('CURRENT')) {
      this.expectWord('ROW');
      return { kind: 'currentRow' };
    }
    if (this.consumeWord('INTERVAL')) {
      const offset = this.numberLiteral();
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw this.error('Window interval offsets must be non-negative safe integers');
      }
      const unitName = this.identifier().toUpperCase();
      const units: readonly WindowIntervalUnit[] = [
        'SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR',
      ];
      if (!units.includes(unitName as WindowIntervalUnit)) {
        throw this.error(`Unsupported RANGE interval unit ${unitName}`);
      }
      const unit = unitName as WindowIntervalUnit;
      if (this.consumeWord('PRECEDING')) return { kind: 'interval', offset, unit, direction: 'PRECEDING' };
      this.expectWord('FOLLOWING');
      return { kind: 'interval', offset, unit, direction: 'FOLLOWING' };
    }
    const expression = this.expression();
    const direction = this.consumeWord('PRECEDING') ? 'PRECEDING' : 'FOLLOWING';
    if (direction === 'FOLLOWING') this.expectWord('FOLLOWING');
    if (expression.kind === 'literal' && typeof expression.value === 'number' && expression.numericText === undefined) {
      if (!Number.isSafeInteger(expression.value) || expression.value < 0 || expression.value >= 2_147_483_647) {
        throw this.error('Window frame offsets must be nonnegative 32-bit integers');
      }
      return { kind: 'offset', offset: expression.value, direction };
    }
    return { kind: 'offset', offset: 0, expression, direction };
  }

  private dataType(pinVersionedAggregates = false): DataType {
    const typeName = this.identifier();
    if (typeName.toUpperCase() === 'JSON') {
      if (!this.consumeSymbol('(')) return 'JSON';
      const start = this.peek().position;
      let nestedDepth = 0;
      while (true) {
        const token = this.peek();
        if (token.kind === 'eof') throw this.error('Unterminated JSON data type');
        if (token.kind === 'symbol' && token.text === '(') nestedDepth += 1;
        else if (token.kind === 'symbol' && token.text === ')') {
          if (nestedDepth === 0) break;
          nestedDepth -= 1;
        }
        this.position += 1;
      }
      const arguments_ = this.sourceSql.slice(start, this.peek().position).trim();
      this.position += 1;
      const type = arguments_ === '' ? 'JSON' : `JSON(${arguments_})`;
      if (!isDataType(type)) throw this.error(`Invalid JSON data type ${type}`);
      return canonicalJsonType(type);
    }
    if (typeName === 'Decimal') {
      if (!this.consumeSymbol('(')) return 'Decimal(10, 0)';
      const precision = this.numberLiteral();
      const scale = this.consumeSymbol(',') ? this.numberLiteral() : 0;
      this.expectSymbol(')');
      const type = decimalTypeForPrecision(precision, scale);
      if (type === undefined) {
        throw this.error('Decimal precision must be from 1 to 153 and scale must be from 0 to precision');
      }
      return type as DataType;
    }
    if (this.consumeSymbol('(')) {
      if (typeName === 'Enum8' || typeName === 'Enum16') {
        const values: EnumValueDefinition[] = [];
        if (this.consumeSymbol(')')) throw this.error(`${typeName} requires at least one value`);
        while (true) {
          const name = this.stringLiteral();
          if (!this.consumeOperator('=')) throw this.error('Expected = after Enum label');
          const sign = this.consumeOperator('-') ? -1 : this.consumeOperator('+') ? 1 : 1;
          const token = this.peek();
          if (token.kind !== 'number' || !/^\d+$/.test(token.text)) {
            throw this.error('Enum values must be signed integers');
          }
          this.position += 1;
          values.push({ name, value: sign * Number(token.text) });
          if (!this.consumeSymbol(',')) break;
          if (this.peek().kind === 'symbol' && this.peek().text === ')') break;
        }
        this.expectSymbol(')');
        try {
          return enumDataType(typeName as EnumTypeName, values);
        } catch (error) {
          throw this.error(error instanceof Error ? error.message : String(error));
        }
      }
      if (typeName === 'FixedString') {
        const length = this.numberLiteral();
        this.expectSymbol(')');
        const type = `${typeName}(${length})`;
        if (!isDataType(type)) throw this.error(`Unsupported column type ${type}`);
        return type as DataType;
      }
      if (/^Decimal(32|64|128|256|512)$/.test(typeName)) {
        const scale = this.numberLiteral();
        this.expectSymbol(')');
        const precision = ({ Decimal32: 9, Decimal64: 18, Decimal128: 38, Decimal256: 76, Decimal512: 153 } as Record<string, number>)[typeName]!;
        const type = decimalTypeForPrecision(precision, scale);
        if (type === undefined) throw this.error(`Unsupported column type ${typeName}(${scale})`);
        return type as DataType;
      }
      if (typeName === 'Nullable') {
        const nestedType = this.dataType(pinVersionedAggregates);
        this.expectSymbol(')');
        const type = `${typeName}(${nestedType})`;
        if (!isDataType(type)) throw this.error(`Unsupported column type ${type}`);
        return type;
      }
      if (typeName === 'LowCardinality') {
        const nestedType = this.dataType(pinVersionedAggregates);
        this.expectSymbol(')');
        const type = `${typeName}(${nestedType})`;
        if (!isDataType(type)) throw this.error(`Unsupported column type ${type}`);
        return type as DataType;
      }
      if (typeName === 'Array') {
        const elementType = this.dataType(pinVersionedAggregates);
        this.expectSymbol(')');
        const type = `${typeName}(${elementType})`;
        if (!isDataType(type)) throw this.error(`Unsupported column type ${type}`);
        return type;
      }
      if (typeName.toLowerCase() === 'map') {
        const keyType = this.dataType(pinVersionedAggregates);
        this.expectSymbol(',');
        const valueType = this.dataType(pinVersionedAggregates);
        this.expectSymbol(')');
        try {
          return mapDataType(keyType, valueType);
        } catch (error) {
          throw this.error(error instanceof Error ? error.message : String(error));
        }
      }
      if (typeName === 'Variant') {
        const variants: DataType[] = [];
        if (this.consumeSymbol(')')) throw this.error('Variant requires at least one type');
        do { variants.push(this.dataType(pinVersionedAggregates)); } while (this.consumeSymbol(','));
        this.expectSymbol(')');
        try {
          if (variants.some(isVariantDataType)) throw new Error('Nested Variant types are not allowed');
          return variantDataType(variants);
        } catch (error) {
          throw this.error(error instanceof Error ? error.message : String(error));
        }
      }
      if (typeName === 'Tuple') {
        const fields: { name?: string; type: DataType }[] = [];
        if (this.consumeSymbol(')')) throw this.error('Tuple must contain at least one element');
        do {
          const next = this.tokens[this.position + 1];
          const hasName =
            (this.peek().kind === 'word' || this.peek().kind === 'quotedIdentifier') &&
            (next?.kind === 'word' || next?.kind === 'quotedIdentifier');
          if (hasName) {
            const name = this.identifier();
            fields.push({ name, type: this.dataType(pinVersionedAggregates) });
          } else {
            fields.push({ type: this.dataType(pinVersionedAggregates) });
          }
        } while (this.consumeSymbol(','));
        this.expectSymbol(')');
        try {
          return tupleDataType(fields);
        } catch (error) {
          throw this.error(error instanceof Error ? error.message : String(error));
        }
      }
      if (typeName === 'SimpleAggregateFunction') {
        const functionName = this.identifier();
        this.expectSymbol(',');
        const argumentType = this.dataType(pinVersionedAggregates);
        this.expectSymbol(')');
        try {
          return simpleAggregateFunctionDataType(functionName, argumentType);
        } catch (error) {
          throw this.error(error instanceof Error ? error.message : String(error));
        }
      }
      if (typeName === 'AggregateFunction') {
        let version: 0 | 1 = 0;
        let explicitVersion = false;
        if (this.peek().kind === 'number') {
          const value = this.numberLiteral();
          if (value !== 0 && value !== 1) throw this.error('Unsupported aggregate state version');
          version = value;
          explicitVersion = true;
          this.expectSymbol(',');
        }
        const functionName = this.identifier();
        let parameters: AggregateFunctionParameter[] | undefined;
        if (this.consumeSymbol('(')) {
          if (/^(?:(?:grouparrayinsertat|groupconcat|argand(?:min|max)|timeseries[a-z]+togrid)(?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)*)$/.test(normalizeAggregateFunctionAlias(functionName))) {
            const start = this.peek().position;
            let depth = 0;
            while (this.peek().kind !== 'eof') {
              const token = this.peek();
              if (token.kind === 'symbol' && token.text === ')') {
                if (depth === 0) break;
                depth--;
              } else if (token.kind === 'symbol' && token.text === '(') depth++;
              this.position++;
            }
            parameters = parseAggregateParameterList(this.sourceSql.slice(start, this.peek().position));
            if (parameters === undefined) throw this.error('Invalid aggregate parameters');
            this.expectSymbol(')');
          } else {
            parameters = [];
            do {
              const token = this.peek();
              const base = normalizeAggregateFunctionAlias(functionName).replace(/if$/, '');
              if ((base === 'topk' || base === 'topkweighted') && token.kind === 'string' && token.text === 'counts') {
                this.position += 1;
                parameters.push('counts');
                continue;
              }
              if (token.kind !== 'number') throw this.error('Expected a numeric aggregate parameter');
              this.position += 1;
              parameters.push(isGKQuantileFunction(base) ? parameters.length === 0 ? BigInt(token.text) : Number(token.text) : (isExactQuantileFunction(base) || isWeightedExactQuantileFunction(base) || isReservoirQuantileFunction(base) || isTDigestQuantileFunction(base) || isTimingQuantileFunction(base) || isDeterministicQuantileFunction(base) || isDDQuantileFunction(base) || isBFloat16QuantileFunction(base) || isPrometheusHistogramQuantileFunction(base)) ? Number(token.text) : BigInt(token.text));
            } while (this.consumeSymbol(','));
            this.expectSymbol(')');
          }
        }
        const argumentTypes: DataType[] = [];
        while (this.consumeSymbol(',')) argumentTypes.push(this.dataType(pinVersionedAggregates));
        this.expectSymbol(')');
        try {
          const nested = nestedAggregateInfo({ functionName: normalizeAggregateFunctionAlias(functionName), argumentTypes });
          const base = conditionalAggregateBase(nested.functionName) ?? nested.functionName;
          const stateVersion = explicitVersion ? version : isDeterministicQuantileFunction(base)
            ? pinVersionedAggregates ? undefined : 0 : base === 'uniq' ? version : undefined;
          return aggregateFunctionDataType(functionName, argumentTypes, parameters, stateVersion);
        } catch (error) {
          throw this.error(error instanceof Error ? error.message : String(error));
        }
      }
      if (typeName === 'Time64') {
        const precision = this.numberLiteral();
        this.expectSymbol(')');
        const type = `Time64(${precision})`;
        if (!isDataType(type)) throw this.error(`Unsupported column type ${type}`);
        return type;
      }
      if (typeName === 'DateTime64') {
        const precision = this.numberLiteral();
        if (!Number.isSafeInteger(precision) || precision < 0 || precision > 9) {
          throw this.error('DateTime64 precision must be an integer from 0 to 9');
        }
        const timezone = this.consumeSymbol(',') ? this.stringLiteral() : undefined;
        this.expectSymbol(')');
        const type = timezone === undefined
          ? `DateTime64(${precision})`
          : `DateTime64(${precision}, '${timezone}')`;
        if (!isDataType(type)) throw this.error(`Unsupported column type ${type}`);
        return type;
      }
      if (typeName !== 'DateTime') throw this.error(`Unsupported column type ${typeName}`);
      const timezone = this.stringLiteral();
      this.expectSymbol(')');
      const type = `${typeName}('${timezone}')`;
      if (!isDataType(type)) throw this.error(`Unsupported column type ${type}`);
      return type;
    }
    if (typeName === 'Time64') return 'Time64(3)';
    if (!isDataType(typeName)) throw this.error(`Unsupported column type ${typeName}`);
    if (typeName === 'DateTime64') return 'DateTime64(3)';
    return typeName;
  }

  private compressionCodec(): CompressionCodec {
    this.expectSymbol('(');
    const method = this.identifier().toUpperCase();
    if (method === 'NONE') {
      this.expectSymbol(')');
      return { method: 'NONE' };
    }
    if (method === 'ZSTD') {
      let level = 3;
      if (this.consumeSymbol('(')) {
        level = this.numberLiteral();
        this.expectSymbol(')');
      }
      if (!Number.isSafeInteger(level) || level < 1 || level > 22) {
        throw this.error('ZSTD compression level must be an integer from 1 to 22');
      }
      this.expectSymbol(')');
      return { method: 'ZSTD', level };
    }
    throw this.error(`Unsupported column compression codec ${method}`);
  }

  private parseArrayExpression(): Expression {
    const elements: Expression[] = [];
    if (!this.consumeSymbol(']')) {
      elements.push(this.parseInlineAlias(this.expression()));
      while (this.consumeSymbol(',')) elements.push(this.parseInlineAlias(this.expression()));
      this.expectSymbol(']');
    }
    return { kind: 'function', name: 'array', arguments: elements, arrayLiteral: true };
  }

  private parseInlineAlias(expression: Expression): Expression {
    const scope = this.inlineAliasScopes.at(-1);
    if (scope === undefined || !this.consumeWord('AS')) return expression;
    const name = this.identifier();
    const grouped = this.groupedAliases.get(expression);
    if (grouped !== undefined) {
      const index = scope.indexOf(grouped);
      if (index >= 0) scope.splice(index, 1);
      expression = grouped.expression;
    }
    if (expression.kind === 'identifier' && expression.name === name) return expression;
    scope.push({ name, expression });
    return { kind: 'identifier', name };
  }

  private parseMapExpression(): Expression {
    const arguments_: Expression[] = [];
    if (!this.consumeSymbol('}')) {
      do {
        arguments_.push(this.expression());
        this.expectSymbol(':');
        arguments_.push(this.expression());
      } while (this.consumeSymbol(','));
      this.expectSymbol('}');
    }
    return { kind: 'function', name: 'map', arguments: arguments_ };
  }

  private tryParseQueryParameter(): Extract<Expression, { readonly kind: 'queryParameter' }> | undefined {
    const start = this.position;
    if (!this.consumeSymbol('{')) return undefined;
    const nameToken = this.peek();
    if (nameToken.kind !== 'word' && nameToken.kind !== 'quotedIdentifier') {
      this.position = start;
      return undefined;
    }
    const name = this.identifier();
    if (!this.consumeSymbol(':')) {
      this.position = start;
      return undefined;
    }
    try {
      const dataType = this.dataType();
      if (!this.consumeSymbol('}')) {
        this.position = start;
        return undefined;
      }
      return { kind: 'queryParameter', name, dataType };
    } catch {
      this.position = start;
      return undefined;
    }
  }

  private parseNamedLambda(): Expression | undefined {
    const start = this.position;
    const first = this.peek();
    if (first.kind !== 'word' && first.kind !== 'quotedIdentifier') return undefined;
    const parameters = [this.identifier()];
    while (this.consumeSymbol(',')) {
      const next = this.peek();
      if (next.kind !== 'word' && next.kind !== 'quotedIdentifier') {
        this.position = start;
        return undefined;
      }
      parameters.push(this.identifier());
    }
    if (!this.consumeOperator('->')) {
      this.position = start;
      return undefined;
    }
    if (new Set(parameters).size !== parameters.length) {
      throw this.error('Lambda parameter names must be unique');
    }
    return { kind: 'lambda', parameters, body: this.expression() };
  }

  private parseArrayLiteralValues(): InsertValue[] {
    const values: InsertValue[] = [];
    if (!this.consumeSymbol(']')) {
      values.push(this.literal());
      while (this.consumeSymbol(',')) values.push(this.literal());
      this.expectSymbol(']');
    }
    return values;
  }

  private partitionLiteral(): PartitionValue {
    const value = this.literal();
    const isPartitionValue = (item: InsertValue): item is PartitionValue => {
      if (Array.isArray(item)) return item.every(isPartitionValue);
      return item === null || typeof item === 'string' || typeof item === 'number' ||
        typeof item === 'bigint' || typeof item === 'boolean' || item instanceof Uint8Array ||
        isExactNumericLiteral(item);
    };
    if (isPartitionValue(value)) return value;
    throw this.error('PARTITION requires a scalar or tuple value');
  }

  private literal(): InsertValue {
    if (this.consumeWord('DEFAULT')) return DEFAULT_INSERT_VALUE;
    if (this.consumeSymbol('[')) return this.parseArrayLiteralValues();
    if (this.consumeWord('ARRAY')) {
      this.expectSymbol('[');
      return this.parseArrayLiteralValues();
    }
    return this.literalExpressionValue(this.expression());
  }

  private literalExpressionValue(expression: Expression): InsertValue {
    if (expression.kind === 'queryParameter') return expression;
    if (expression.kind === 'literal') {
      if (typeof expression.value === 'number' && expression.numericText !== undefined && /[.eE]/.test(expression.numericText)) {
        return exactNumericLiteral(expression.numericText);
      }
      if (typeof expression.value === 'object' && expression.value !== null &&
          !(expression.value instanceof Uint8Array)) {
        throw this.error('INSERT values must be scalar, Array, or Tuple literals');
      }
      return expression.value;
    }
    if (expression.kind === 'tuple') {
      return expression.elements.map((element) => this.literalExpressionValue(element));
    }
    if (expression.kind === 'function' && expression.name.toLowerCase() === 'array') {
      return expression.arguments.map((argument) => this.literalExpressionValue(argument));
    }
    if (expression.kind === 'function' && expression.name.toLowerCase() === 'tuple') {
      return expression.arguments.map((argument) => this.literalExpressionValue(argument));
    }
    if (expression.kind === 'function' && expression.name.toLowerCase() === 'map') {
      if (expression.arguments.length % 2 !== 0) throw this.error('map expects alternating key and value arguments');
      const entries: InsertValue[] = [];
      for (let index = 0; index < expression.arguments.length; index += 2) {
        entries.push([
          this.literalExpressionValue(expression.arguments[index]!),
          this.literalExpressionValue(expression.arguments[index + 1]!),
        ]);
      }
      return entries;
    }
    if (expression.kind === 'unary' && expression.operator === '-') {
      if (expression.operand.kind === 'literal' && expression.operand.numericText !== undefined) {
        return exactNumericLiteral(`-${expression.operand.numericText}`);
      }
      if (expression.operand.kind === 'literal' && typeof expression.operand.value === 'number') {
        return -expression.operand.value;
      }
      if (expression.operand.kind === 'literal' && typeof expression.operand.value === 'bigint') {
        return -expression.operand.value;
      }
    }
    if (expression.kind === 'unary' && expression.operator === '+') {
      if (expression.operand.kind === 'literal' && expression.operand.numericText !== undefined) {
        return exactNumericLiteral(expression.operand.numericText);
      }
      if (
        expression.operand.kind === 'literal' &&
        (typeof expression.operand.value === 'number' || typeof expression.operand.value === 'bigint')
      ) return expression.operand.value;
    }
    const insertExpression: InsertExpression = { kind: 'insertExpression', expression };
    return insertExpression;
  }

  private qualifiedName(): { readonly database?: string; readonly name: string } {
    const first = this.identifier();
    if (!this.consumeSymbol('.')) return { name: first };
    return { database: first, name: this.identifier() };
  }

  private parseGrant(): Statement {
    const targets = [this.grantTargetName()];
    while (this.consumeSymbol(',')) targets.push(this.grantTargetName());
    if (this.consumeWord('ON')) {
      const privileges = targets.map((target) => this.accessPrivilege(target));
      const scope = this.parseAccessScope();
      this.expectWord('TO');
      const grantees = this.identifierList();
      let withGrantOption = false;
      if (this.consumeWord('WITH')) {
        this.expectWord('GRANT');
        this.expectWord('OPTION');
        withGrantOption = true;
      }
      return {
        kind: 'grant',
        privileges,
        ...scope,
        grantees,
        withGrantOption,
      };
    }
    this.expectWord('TO');
    return { kind: 'grant', roles: targets, grantees: this.identifierList(), withGrantOption: false };
  }

  private parseRevoke(): Statement {
    const targets = [this.grantTargetName()];
    while (this.consumeSymbol(',')) targets.push(this.grantTargetName());
    if (this.consumeWord('ON')) {
      const privileges = targets.map((target) => this.accessPrivilege(target));
      const scope = this.parseAccessScope();
      this.expectWord('FROM');
      return { kind: 'revoke', privileges, ...scope, grantees: this.identifierList() };
    }
    this.expectWord('FROM');
    return { kind: 'revoke', roles: targets, grantees: this.identifierList() };
  }

  private grantTargetName(): string {
    const first = this.identifier();
    if (first.toUpperCase() === 'ALTER') {
      if (this.consumeWord('SETTING') || this.consumeWord('SETTINGS')) return 'ALTER SETTINGS';
      if (this.consumeWord('MODIFY')) {
        this.expectWord('SETTING');
        return 'ALTER SETTINGS';
      }
    }
    if (first.toUpperCase() === 'MODIFY' || first.toUpperCase() === 'RESET') {
      this.expectWord('SETTING');
      return 'ALTER SETTINGS';
    }
    if (first.toUpperCase() === 'ACCESS' && this.consumeWord('MANAGEMENT')) return 'ACCESS MANAGEMENT';
    if (first.toUpperCase() === 'SHOW') {
      if (this.consumeWord('TABLES')) return 'SHOW TABLES';
      if (this.consumeWord('COLUMNS')) return 'SHOW COLUMNS';
    }
    if (first.toUpperCase() === 'CREATE' || first.toUpperCase() === 'DROP') {
      if (this.consumeWord('DICTIONARY')) return first.toUpperCase() + ' DICTIONARY';
      if (this.consumeWord('FUNCTION')) return first.toUpperCase() + ' FUNCTION';
    }
    if (first.toUpperCase() === 'SYSTEM') {
      if (this.consumeWord('RELOAD')) {
        this.expectWord('DICTIONARY');
        return 'SYSTEM RELOAD DICTIONARY';
      }
      if (this.peek().kind !== 'word' || this.matchWord('ON')) return 'SYSTEM';
      if (this.consumeWord('SYNC')) {
        this.expectWord('REPLICA');
        return 'SYSTEM SYNC REPLICA';
      }
      return 'SYSTEM ' + this.backgroundAction();
    }
    if (first.toUpperCase() === 'ALL') this.consumeWord('PRIVILEGES');
    return first;
  }

  private accessPrivilege(value: string): AccessPrivilege {
    const privilege = value.toUpperCase();
    if (
      privilege === 'SELECT' || privilege === 'INSERT' || privilege === 'CREATE' ||
      privilege === 'DROP' || privilege === 'ALTER' || privilege === 'ALTER SETTINGS' || privilege === 'OPTIMIZE' || privilege === 'TRUNCATE' ||
      privilege === 'SHOW TABLES' || privilege === 'SHOW COLUMNS' ||
      privilege === 'ACCESS MANAGEMENT' || privilege === 'CLUSTER' || privilege === 'REMOTE' || privilege === 'FILE' || privilege === 'ALL' ||
      privilege === 'CREATE DICTIONARY' || privilege === 'DROP DICTIONARY' || privilege === 'DICTGET' ||
      privilege === 'CREATE FUNCTION' || privilege === 'DROP FUNCTION' ||
      privilege === 'SYSTEM RELOAD DICTIONARY' || privilege === 'SYSTEM SYNC REPLICA' || privilege === 'SYSTEM' ||
      BACKGROUND_ACTIONS.some((action) => privilege === 'SYSTEM ' + action)
    ) return privilege as AccessPrivilege;
    throw this.error(`Unsupported privilege ${value}`);
  }

  private parseAccessScope(): { readonly database?: string; readonly table: string } {
    const first = this.consumeOperator('*') ? '*' : this.identifier();
    if (this.consumeSymbol('.')) {
      const table = this.consumeOperator('*') ? '*' : this.identifier();
      return { database: first, table };
    }
    return { table: first };
  }

  private identifierList(): string[] {
    const values = [this.identifier()];
    while (this.consumeSymbol(',')) values.push(this.identifier());
    return values;
  }

  private identifier(): string {
    const token = this.peek();
    if (token.kind !== 'word' && token.kind !== 'quotedIdentifier') {
      throw this.error(`Expected an identifier, received ${JSON.stringify(token.text)}`);
    }
    this.position += 1;
    return token.text;
  }

  private stringLiteral(): string {
    const token = this.peek();
    if (token.kind !== 'string') throw this.error('Expected a string literal');
    this.position += 1;
    return token.text;
  }

  private engineStringOrIdentifier(): string {
    return this.peek().kind === 'string' ? this.stringLiteral() : this.identifier();
  }

  private numberLiteral(): number {
    const token = this.peek();
    if (token.kind !== 'number') throw this.error('Expected a number');
    this.position += 1;
    const value = Number(token.text);
    if (!Number.isFinite(value)) throw this.error('Number is outside the supported range');
    return value;
  }

  private consumeIfNotExists(): boolean {
    if (!this.consumeWord('IF')) return false;
    this.expectWord('NOT');
    this.expectWord('EXISTS');
    return true;
  }

  private consumeIfExists(): boolean {
    if (!this.consumeWord('IF')) return false;
    this.expectWord('EXISTS');
    return true;
  }

  private peekOperator(): string | undefined {
    const token = this.peek();
    if (token.kind === 'operator') return token.text;
    if (token.kind === 'word' && ['AND', 'OR'].includes(token.text.toUpperCase())) {
      return token.text;
    }
    return undefined;
  }

  private matchWord(word: string): boolean {
    return this.peek().kind === 'word' && this.peek().text.toUpperCase() === word;
  }

  private matchSymbol(symbol: string): boolean {
    return this.peek().kind === 'symbol' && this.peek().text === symbol;
  }

  private consumeWord(word: string): boolean {
    if (!this.matchWord(word)) return false;
    this.position += 1;
    return true;
  }

  private expectWord(word: string): void {
    if (!this.consumeWord(word)) throw this.error(`Expected ${word}`);
  }

  private consumeOperator(operator: string): boolean {
    const token = this.peek();
    if (token.kind !== 'operator' || token.text !== operator) return false;
    this.position += 1;
    return true;
  }

  private consumeSymbol(symbol: string): boolean {
    const token = this.peek();
    if (token.kind !== 'symbol' || token.text !== symbol) return false;
    this.position += 1;
    return true;
  }

  private expectSymbol(symbol: string): void {
    if (!this.consumeSymbol(symbol)) throw this.error(`Expected ${JSON.stringify(symbol)}`);
  }

  finish(): void {
    this.consumeSymbol(';');
    if (!this.isEof()) {
      throw this.error(`Unexpected token ${JSON.stringify(this.peek().text)}`);
    }
  }

  isEof(): boolean {
    return this.peek().kind === 'eof';
  }

  peek(): Token {
    return this.tokens[this.position] ?? this.tokens[this.tokens.length - 1]!;
  }

  error(message: string): Error {
    return new Error(`${message} at position ${this.peek().position}`);
  }
}

function operatorPrecedence(operator: string): number {
  switch (operator.toUpperCase()) {
    case 'OR': return 1;
    case 'AND': return 2;
    case '=':
    case '==':
    case '!=':
    case '<>':
    case '<':
    case '<=':
    case '>':
    case '>=': return 3;
    case '+':
    case '-': return 4;
    case '*':
    case '/':
    case '%': return 5;
    default: return -1;
  }
}

function lambdaParameters(expression: Expression): readonly string[] | undefined {
  const parameters = expression.kind === 'identifier'
    ? [expression.name]
    : expression.kind === 'tuple' && expression.elements.every((element) => element.kind === 'identifier')
      ? expression.elements.map((element) => element.kind === 'identifier' ? element.name : '')
      : undefined;
  if (parameters === undefined || parameters.some((parameter) => parameter.includes('.'))) return undefined;
  return parameters;
}

function isCastLiteral(expression: Expression): boolean {
  if (expression.kind === 'literal') return true;
  if (expression.kind === 'unary') {
    return (expression.operator === '-' || expression.operator === '+') && expression.operand.kind === 'literal';
  }
  if (expression.kind === 'tuple') return expression.elements.every(isCastLiteral);
  return expression.kind === 'function' && expression.name === 'array' && expression.arrayLiteral === true &&
    expression.arguments.every(isCastLiteral);
}

function parseNumber(text: string): number | bigint {
  if (/[.eE]/.test(text)) {
    const value = Number(text);
    if (!Number.isFinite(value)) throw new Error(`Number is outside the supported range: ${text}`);
    return value;
  }
  const integer = BigInt(text);
  if (integer > (1n << 64n) - 1n) {
    const value = Number(text);
    if (!Number.isFinite(value)) throw new Error(`Number is outside the supported range: ${text}`);
    return value;
  }
  if (integer <= BigInt(Number.MAX_SAFE_INTEGER) && integer >= BigInt(Number.MIN_SAFE_INTEGER)) {
    return Number(integer);
  }
  return integer;
}

function windowFrameBoundPosition(bound: WindowFrameBound): number {
  if (bound.kind === 'unbounded') return bound.direction === 'PRECEDING' ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  if (bound.kind === 'currentRow') return 0;
  if (bound.kind === 'interval') return 0;
  return bound.direction === 'PRECEDING' ? -bound.offset : bound.offset;
}
