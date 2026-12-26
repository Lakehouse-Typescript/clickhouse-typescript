import {
  aggregateFunctionDataType,
  type AggregateFunctionParameter,
  type ArrayDataType,
  arrayElementDataType,
  type ColumnDefaultKind,
  type CompressionCodec,
  conditionalAggregateBase,
  type DataType,
  type DictionaryDefinition,
  type DictionaryLayout,
  exactNumericLiteral,
  isBFloat16QuantileFunction,
  isDataType,
  isDDQuantileFunction,
  isDeterministicQuantileFunction,
  isExactNumericLiteral,
  isExactQuantileFunction,
  isGKQuantileFunction,
  isPrometheusHistogramQuantileFunction,
  isReservoirQuantileFunction,
  isTDigestQuantileFunction,
  isTimingQuantileFunction,
  isVariantDataType,
  isWeightedExactQuantileFunction,
  mapDataType,
  nestedAggregateInfo,
  normalizeAggregateFunctionAlias,
  type PartitionValue,
  simpleAggregateFunctionDataType,
  tupleDataType,
  tupleFields,
  variantDataType,
} from '../storage/types.js';
import { nullsModifierTarget, registeredAggregate } from '../storage/aggregates/registry.js';
import type { AccessPrivilege } from '../storage/access-control.js';
import { BACKGROUND_ACTIONS, type BackgroundAction } from '../storage/background-actions.js';
import { decimalTypeForPrecision } from '../storage/decimal.js';
import { DEFAULT_JSON_DATA_TYPE_OPTIONS, parseJsonDataTypeOptions, type JsonDataTypeOptions } from '../storage/json-data.js';
import { quoteClickHouseString } from '../storage/text-escaping.js';
import { parseAggregateParameterList } from '../storage/aggregate-parameters.js';
import { parseExplainAstHeader } from './explain-ast.js';
import { parseExplainSyntaxHeader } from './explain-syntax.js';
import {
  checkedDataType, checkedDecimalType, checkEnumRange, checkTupleNames, checkTypeArgumentCount, checkVariantTypes, wrongTypeArgument,
} from './type-errors.js';
import { ClickHouseError } from '../error-definitions.js';
import { multiStatementError, syntaxError } from './syntax-error.js';
import { isInsertTableFunction, isMissingTableFunction } from './table-function-names.js';
import { isMisspelledFunctionName } from './function-catalog.js';
import { functionAliasTarget } from './functions/aliases.js';
import { enumDataType } from '../storage/enums.js';
import type { EnumTypeName, EnumValueDefinition } from '../storage/enums.js';
import type {
  ArrayJoinClause,
  Expression,
  CommonTableExpression,
  JoinClause,
  JoinStrictness,
  JoinType,
  InsertExpression,
  InsertValue,
  InterpolateClause,
  InterpolateItem,
  LimitByClause,
  MutationAssignment,
  NumbersTableFunction,
  InsertTableFunction,
  SelectTableFunction,
  OrderItem,
  QuerySetting,
  RemoteSource,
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
  WindowSpecification,
  ReplicaActionStatement,
} from './ast.js';
import { DEFAULT_INSERT_VALUE } from './ast.js';
import { tokenize, type Token } from './lexer.js';
import { parseAlterTable, parseInPartition } from './alter-commands.js';
import { parseCluster, parseCreateTable, parseIndexDeclaration, type IndexDeclaration } from './create-table.js';
import { parseCreateView } from './create-view.js';
import { parseViewAction } from './view-actions.js';
import { parseAlterDatabase, parseCreateDatabase } from './database-statements.js';
import {
  parseAttach, parseCheck, parseCreateIndex, parseDetach, parseDropIndex, parseDropObject, parseExchange, parseOptimize, parseRename, parseTruncate,
  parseUndrop,
} from './object-statements.js';
import { parseInsertColumns } from './insert-columns.js';
import { viewArguments } from './parameterized-views.js';
import { parseShowStatement } from './show-statements.js';
import type { StatementCursor } from './statement-cursor.js';
import { expressionColumnName, isGrouped, markGrouped, numberSubqueries, stringLiteralName, withColumnName } from './column-names.js';
import { compoundInterval, datePart, intervalText, windowIntervalUnit, type DatePart } from './syntax-units.js';
import { typeText } from './type-text.js';
import { expressionSetting } from './expression-settings.js';
import { ignoresLength, LONGEST_TYPE_NAME, typeFamily, unsignedFamily } from './type-names.js';

const SELECT_ALIAS_KEYWORDS = new Set([
  'FROM', 'PREWHERE', 'WHERE', 'GROUP', 'HAVING', 'WINDOW', 'QUALIFY', 'ORDER', 'LIMIT', 'OFFSET',
  'SETTINGS', 'FORMAT', 'UNION', 'INTERSECT', 'EXCEPT', 'INTO', 'WITH', 'FETCH', 'JOIN', 'ON', 'USING',
  'AND', 'OR', 'NOT', 'IS', 'IN', 'LIKE', 'ILIKE', 'BETWEEN',
]);

/** Statements whose own parser reads the FORMAT and SETTINGS clauses. */
const STATEMENTS_WITH_OWN_CLAUSES: ReadonlySet<Statement['kind']> = new Set([
  'select', 'insert', 'insertSelect', 'explain', 'explainAst', 'explainSyntax', 'setSettings', 'killQuery', 'killMutation', 'mutateTable',
]);

export function parseStatement(sql: string): Statement {
  const explain = parseExplainAstHeader(sql) ?? parseExplainSyntaxHeader(sql);
  if (explain !== undefined) return explain;
  const parser = new Parser(tokenize(sql), sql);
  const statement = parser.parse();
  parser.finish();
  numberSubqueries(statement);
  if (parser.misspelledFunctions.size > 0) misspelledFunctions.set(statement, parser.misspelledFunctions);
  return statement;
}

const misspelledFunctions = new WeakMap<Statement, ReadonlySet<string>>();

/** Names in a statement that match a function only if the letter case is ignored. */
export function misspelledFunctionNames(statement: Statement): ReadonlySet<string> {
  return misspelledFunctions.get(statement) ?? new Set();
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

export function parseExpression(sql: string): Expression {
  const parser = new Parser(tokenize(sql), sql);
  const expression = parser.parseExpressionOnly();
  parser.finish();
  return expression;
}

/** Reads the definition of a skipping index as SHOW CREATE TABLE prints it. */
export function parseIndexDefinition(sql: string): IndexDeclaration {
  return new Parser(tokenize(sql), sql).indexDefinition();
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
  return jsonTypeWith(options);
}

/** The name of the JSON type with these options, in the order in which ClickHouse writes them. */
export function jsonTypeWith(options: JsonDataTypeOptions): DataType {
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
  const nested = new Set<string>();
  const columns = parser.parseColumnListOnly(false, nested);
  parser.finish();
  if (nested.size === 0 || expressionSetting('flatten_nested') === false) return columns;
  // A Nested column is an array column for each of its fields.
  return columns.flatMap((column) => !nested.has(column.name) ? [column] :
    tupleFields(arrayElementDataType(column.type as ArrayDataType)).map((field) => ({ name: `${column.name}.${field.name}`, type: `Array(${field.type})` as DataType })));
}

/** The names that the elements of a tuple can take, if each one is a column or has an alias. */
function namedElements(elements: readonly Expression[]): { readonly elementNames?: readonly string[] } {
  const names = elements.map((element) => element.kind === 'identifier' ? element.name.slice(element.name.lastIndexOf('.') + 1) : '');
  return new Set(names).size === names.length && names.every((name) => /^\w+$/.test(name)) ? { elementNames: names } : {};
}

class Parser {
  readonly misspelledFunctions = new Set<string>();
  private position = 0;
  /** Whether IN PARTITION after an expression belongs to the command around it. */
  private partitionEndsExpression = false;
  /** The tokens of a FROM clause that stands before SELECT. */
  private leadingFrom: { readonly start: number; readonly end: number } | undefined;
  private readonly inlineAliasScopes: WithExpressionDefinition[][] = [];
  private readonly groupedAliases = new WeakMap<Expression, WithExpressionDefinition>();
  /** Results of the || operator, whose operands merge into one call. */
  private readonly concatenations = new WeakSet<Expression>();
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

  /** `nested` gets the names of the columns of type Nested. */
  parseColumnListOnly(pinVersionedAggregates = true, nested?: Set<string>): ReturnType<Parser['parseColumnDefinition']>[] {
    const columns: ReturnType<Parser['parseColumnDefinition']>[] = [];
    do {
      const isNested = /^nested$/i.test(this.tokens[this.position + 1]?.text ?? '') && this.tokens[this.position + 2]?.text === '(';
      const column = this.parseColumnDefinition(pinVersionedAggregates);
      if (isNested) nested?.add(column.name);
      columns.push(column);
    } while (this.consumeSymbol(','));
    if (new Set(columns.map((column) => column.name)).size !== columns.length) {
      throw this.error('Column names must be unique');
    }
    return columns;
  }

  parse(): Statement {
    const statement = this.parseCore();
    if (!STATEMENTS_WITH_OWN_CLAUSES.has(statement.kind)) {
      let result = statement;
      for (let clause = 0; clause < 3; clause++) {
        if (result.intoOutfile !== true && result.outputFormat === undefined && this.consumeOutfile()) {
          result = { ...result, intoOutfile: true };
        } else if (result.outputFormat === undefined && this.consumeWord('FORMAT')) {
          result = { ...result, outputFormat: this.identifier() };
        } else if (result.querySettings === undefined && this.consumeWord('SETTINGS')) {
          result = { ...result, querySettings: this.parseQuerySettings() };
        } else break;
      }
      return result;
    }
    if (statement.kind !== 'select' || statement.format !== undefined || !this.consumeOutfile()) return statement;
    const format = this.consumeWord('FORMAT') ? this.identifier() : undefined;
    const settings = this.consumeWord('SETTINGS') ? this.parseQuerySettings() : [];
    return {
      ...statement, intoOutfile: true, ...(format === undefined ? {} : { format }),
      ...(settings.length === 0 ? {} : { outerSettings: [...statement.outerSettings ?? [], ...settings] }),
    };
  }

  /** The file is written by the client. */
  private consumeOutfile(): boolean {
    if (!this.matchWord('INTO') || this.wordAt(1) !== 'OUTFILE') return false;
    this.position += 2;
    this.stringLiteral();
    if (!this.consumeWord('APPEND')) this.consumeWord('TRUNCATE');
    if (this.consumeWord('AND')) this.expectWord('STDOUT');
    if (this.consumeWord('COMPRESSION')) {
      this.stringLiteral();
      if (this.consumeWord('LEVEL')) this.numberLiteral();
    }
    return true;
  }

  private parseCore(): Statement {
    if (this.consumeWord('EXPLAIN')) return this.parseExplain();
    if (this.consumeWord('CREATE')) return this.parseCreate();
    if (this.consumeWord('REPLACE')) {
      const temporary = this.consumeWord('TEMPORARY');
      this.expectWord('TABLE');
      return parseCreateTable(this.cursor(), { ifNotExists: false, orReplace: true, mustExist: true, ...(temporary ? { temporary } : {}) });
    }
    if (this.consumeWord('ALTER')) return this.parseAlter();
    if (this.consumeWord('DROP')) return this.parseDrop();
    if (this.consumeWord('GRANT')) return this.parseGrant();
    if (this.consumeWord('REVOKE')) return this.parseRevoke();
    if (this.consumeWord('UPDATE')) return this.parseUpdate();
    if (this.consumeWord('DELETE')) return this.parseDelete();
    if (this.consumeWord('SET')) return this.parseSet();
    if (this.consumeWord('TRUNCATE')) return parseTruncate(this.cursor());
    if (this.consumeWord('RENAME')) return parseRename(this.cursor());
    if (this.consumeWord('EXCHANGE')) return parseExchange(this.cursor());
    if (this.consumeWord('DETACH')) return parseDetach(this.cursor());
    if (this.consumeWord('ATTACH')) return parseAttach(this.cursor());
    if (this.consumeWord('UNDROP')) return parseUndrop(this.cursor());
    if (this.consumeWord('CHECK')) return parseCheck(this.cursor());
    if (this.consumeWord('SHOW')) return this.parseShow();
    if (this.consumeWord('DESCRIBE') || this.consumeWord('DESC')) return this.parseDescribe();
    if (this.consumeWord('INSERT')) return this.parseInsert();
    if (this.consumeWord('WITH')) return this.parseWithSelect();
    if (this.consumeSelect()) return this.parseSelect();
    if (this.consumeSymbol('(')) return this.parseGroupedSelect();
    if (this.consumeWord('OPTIMIZE')) return parseOptimize(this.cursor());
    if (this.consumeWord('SYSTEM')) return this.parseSystem();
    if (this.consumeWord('KILL')) return this.consumeWord('QUERY') ? this.parseKillQuery() : this.parseKillMutation();
    if (this.consumeWord('USE')) return { kind: 'use', database: this.identifier() };
    if (this.consumeWord('EXISTS')) return this.parseExists();
    throw this.error('Expected CREATE, ALTER, DROP, RENAME, GRANT, REVOKE, UPDATE, DELETE, SET, TRUNCATE, SHOW, DESCRIBE, INSERT, EXPLAIN, SYSTEM, KILL, USE, EXISTS, WITH, or SELECT');
  }

  /** The parser as the parsers of data definition statements see it. */
  indexDefinition(): IndexDeclaration {
    this.expectWord('INDEX');
    return parseIndexDeclaration(this.cursor());
  }

  private cursor(): StatementCursor {
    return {
      peek: (offset = 0) => this.tokens[this.position + offset] ?? this.tokens.at(-1)!,
      word: (text) => this.consumeWord(text),
      words: (...texts) => {
        if (!texts.every((text, offset) => this.wordAt(offset) === text)) return false;
        this.position += texts.length;
        return true;
      },
      expectWord: (text) => this.expectWord(text),
      symbol: (text) => this.consumeSymbol(text),
      expectSymbol: (text) => this.expectSymbol(text),
      operator: (text) => this.consumeOperator(text),
      identifier: () => this.identifier(),
      string: () => this.stringLiteral(),
      number: () => this.numberLiteral(),
      qualifiedName: () => this.qualifiedName(),
      expression: () => this.expression(),
      dataType: () => this.dataType(true),
      settings: () => this.parseQuerySettings(),
      partition: () => this.partitionLiteral(),
      mutation: (update) => {
        const statement = update ? this.parseMutationUpdate({ name: '' }, false, 0) : this.parseMutationDelete({ name: '' }, false, 0);
        return statement.partition;
      },
      select: () => this.parseSelectQuery(),
      source: () => this.tableSource(),
      text: (start) => this.sourceSql.slice(start, this.tokens[this.position - 1]?.end ?? start),
      mark: () => this.position,
      reset: (mark) => { this.position = mark; },
      error: (message) => this.error(message),
    };
  }

  private parseKillQuery(): Statement {
    this.expectWord('WHERE');
    const where = this.expression();
    const test = this.consumeWord('TEST');
    const sync = !test && this.consumeWord('SYNC');
    if (!test && !sync) this.consumeWord('ASYNC');
    const settings = this.consumeWord('SETTINGS') ? this.parseQuerySettings() : undefined;
    const format = this.consumeWord('FORMAT') ? this.identifier() : undefined;
    return { kind: 'killQuery', where, test, sync,
      ...(format === undefined ? {} : { format }), ...(settings === undefined ? {} : { settings }) };
  }

  private parseExists(): Statement {
    const temporary = this.consumeWord('TEMPORARY');
    const object = this.consumeWord('DATABASE') ? 'database' : this.consumeWord('VIEW') ? 'view'
      : this.consumeWord('DICTIONARY') ? 'dictionary' : 'table';
    if (object === 'table') this.consumeWord('TABLE');
    const target = object === 'database' ? { name: this.identifier() } : this.qualifiedName();
    const format = this.consumeWord('FORMAT') ? this.identifier() : undefined;
    return { kind: 'existsObject', object, ...target,
      ...(temporary ? { temporary } : {}), ...(format === undefined ? {} : { format }) };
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
    if (!orReplace && this.consumeWord('DATABASE')) return parseCreateDatabase(this.cursor());
    if (!orReplace && this.consumeWord('INDEX')) return parseCreateIndex(this.cursor(), false);
    if (!orReplace && this.cursor().words('UNIQUE', 'INDEX')) return parseCreateIndex(this.cursor(), true);
    if (this.consumeWord('DICTIONARY')) return this.parseCreateDictionary(orReplace);
    const materialized = this.consumeWord('MATERIALIZED');
    if (materialized) this.expectWord('VIEW');
    if (materialized || this.consumeWord('VIEW')) return parseCreateView(this.cursor(), materialized, orReplace);
    const temporary = this.consumeWord('TEMPORARY');
    if (temporary && this.matchWord('VIEW')) throw new ClickHouseError('NOT_IMPLEMENTED', 'Temporary views are not supported');
    if (!this.consumeWord('TABLE')) throw this.error('Expected DATABASE, TABLE, VIEW, or TEMPORARY TABLE after CREATE');
    const ifNotExists = this.consumeIfNotExists();
    if (orReplace && ifNotExists) throw this.error('OR REPLACE cannot be combined with IF NOT EXISTS');
    return parseCreateTable(this.cursor(), {
      ifNotExists, ...(temporary ? { temporary: true } : {}), ...(orReplace ? { orReplace: true } : {}),
    });
  }

  private parseCreateDictionary(orReplace: boolean): Statement {
    const ifNotExists = this.consumeIfNotExists();
    if (orReplace && ifNotExists) throw this.error('OR REPLACE and IF NOT EXISTS cannot be combined');
    const target = this.qualifiedName();
    const onClusterName = parseCluster(this.cursor());
    const start = this.peek().position;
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
    let comment: string | undefined;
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
      } else if (comment === undefined && this.consumeWord('COMMENT')) {
        comment = this.stringLiteral();
      } else break;
    }
    if (keys === undefined || source === undefined || layout === undefined || lifetime === undefined) {
      throw this.error('Dictionary requires PRIMARY KEY, SOURCE, LAYOUT, and LIFETIME');
    }
    return {
      kind: 'createDictionary', ...target, ifNotExists, orReplace, columns,
      ...(onClusterName === undefined ? {} : { onClusterName }), definitionSql: this.sourceSql.slice(start, this.peek().position).trim(),
      definition: { keys, source, layout, lifetime, ...(layoutParameters === undefined ? {} : { layoutParameters }),
        ...(range === undefined ? {} : { range }),
        ...(hierarchical === undefined ? {} : { hierarchical }), ...(injective.length === 0 ? {} : { injective }) },
      ...(sourceCurrentDatabase === undefined ? {} : { sourceCurrentDatabase }),
      ...(comment === undefined || comment === '' ? {} : { comment }),
    };
  }

  private parseSystem(): Statement {
    const viewAction = parseViewAction(this.cursor());
    if (viewAction !== undefined) return viewAction;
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
    if (this.consumeWord('RESTART')) {
      if (this.consumeWord('REPLICAS')) return { kind: 'replicaAction', action: 'RESTART', ...this.onCluster(), target: { kind: 'all' } };
      this.expectWord('REPLICA');
      return { kind: 'replicaAction', action: 'RESTART', ...this.onCluster(), target: { kind: 'table', ...this.qualifiedName() } };
    }
    if (this.consumeWord('RESTORE')) {
      this.expectWord('REPLICA');
      return { kind: 'replicaAction', action: 'RESTORE', ...this.onCluster(), target: { kind: 'table', ...this.qualifiedName() } };
    }
    if (this.consumeWord('DROP')) {
      this.expectWord('REPLICA');
      const replica = this.stringLiteral();
      return { kind: 'replicaAction', action: 'DROP', replica, target: this.replicaTarget() };
    }
    this.expectWord('RELOAD');
    if (this.consumeWord('DICTIONARIES')) return { kind: 'reloadDictionary' };
    this.expectWord('DICTIONARY');
    return { kind: 'reloadDictionary', ...this.qualifiedName() };
  }

  private onCluster(): { readonly clusterName?: string } {
    const clusterName = parseCluster(this.cursor());
    return clusterName === undefined ? {} : { clusterName };
  }

  private replicaTarget(): ReplicaActionStatement['target'] {
    if (!this.consumeWord('FROM')) return { kind: 'all' };
    if (this.consumeWord('DATABASE')) return { kind: 'database', database: this.identifier() };
    if (this.consumeWord('ZKPATH')) return { kind: 'path', path: this.stringLiteral() };
    this.expectWord('TABLE');
    return { kind: 'table', ...this.qualifiedName() };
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

  private parseDrop(): Statement {
    if (this.consumeWord('FUNCTION')) {
      const ifExists = this.consumeIfExists();
      return { kind: 'dropFunction', name: this.identifier(), ifExists };
    }
    if (this.consumeWord('INDEX')) return parseDropIndex(this.cursor());
    if (this.consumeWord('DATABASE')) {
      if (this.matchWord('IF') && this.wordAt(1) === 'EMPTY') {
        throw new ClickHouseError('NOT_IMPLEMENTED', 'DROP IF EMPTY is not implemented for databases.');
      }
      const ifExists = this.consumeIfExists();
      const name = this.identifier();
      let clusterName: string | undefined;
      if (this.consumeWord('ON')) {
        this.expectWord('CLUSTER');
        clusterName = this.identifier();
      }
      const sync = this.consumeWord('SYNC') || this.cursor().words('NO', 'DELAY');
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
    return parseDropObject(this.cursor());
  }

  private parseAlter(): Statement {
    if (this.consumeWord('DATABASE')) return parseAlterDatabase(this.cursor());
    if (this.consumeWord('USER')) {
      const name = this.identifier();
      this.expectWord('IDENTIFIED');
      this.expectWord('BY');
      return { kind: 'alterUserPassword', name, password: this.stringLiteral() };
    }
    const temporary = this.consumeWord('TEMPORARY');
    this.expectWord('TABLE');
    const start = this.position;
    const target = this.qualifiedName();
    const mutationStart = this.peek().position;
    const isUpdate = this.consumeWord('UPDATE');
    if (isUpdate || this.consumeWord('DELETE')) {
      const statement = isUpdate ? this.parseMutationUpdate(target, false, mutationStart) : this.parseMutationDelete(target, false, mutationStart);
      if (!this.matchSymbol(',') && !temporary) return statement;
    }
    this.position = start;
    return parseAlterTable(this.cursor(), temporary);
  }

  private parseUpdate(): Statement {
    return this.withCluster(this.qualifiedName(), (target) => this.parseMutationUpdate(target, true));
  }

  /** Reads the rest of a mutation, whose text the other servers of a cluster need. */
  private withCluster(
    target: { readonly database?: string; readonly name: string },
    parse: (target: { readonly database?: string; readonly name: string }) => Extract<Statement, { kind: 'mutateTable' }>,
  ): Statement {
    const onClusterName = parseCluster(this.cursor());
    const start = this.peek().position;
    const statement = parse(target);
    return onClusterName === undefined ? statement
      : { ...statement, onClusterName, changesSql: this.sourceSql.slice(start, this.peek().position).trim() };
  }

  private parseMutationUpdate(
    target: { readonly database?: string; readonly name: string },
    requireSet: boolean,
    mutationStart?: number,
  ): Extract<Statement, { kind: 'mutateTable' }> {
    if (requireSet) this.expectWord('SET');
    this.partitionEndsExpression = mutationStart !== undefined;
    const assignments: MutationAssignment[] = [this.parseMutationAssignment()];
    while (this.consumeSymbol(',')) assignments.push(this.parseMutationAssignment());
    this.partitionEndsExpression = false;
    const partition = mutationStart === undefined ? undefined : parseInPartition(this.cursor()).partition;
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
      ...(partition === undefined ? {} : { partition }),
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
    return this.withCluster(this.qualifiedName(), (target) => this.parseMutationDelete(target, true));
  }

  private parseMutationDelete(
    target: { readonly database?: string; readonly name: string },
    lightweight = false,
    mutationStart?: number,
  ): Extract<Statement, { kind: 'mutateTable' }> {
    const partition = mutationStart === undefined ? undefined : parseInPartition(this.cursor()).partition;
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
      ...(partition === undefined ? {} : { partition }),
      ...(lightweight ? { lightweight: true } : {}),
      where,
      ...(settings === undefined ? {} : { settings }),
    };
  }

  private parseShow(): Statement {
    if (this.consumeWord('FUNCTIONS')) {
      const caseInsensitive = this.consumeWord('ILIKE');
      if (caseInsensitive || this.consumeWord('LIKE')) {
        return { kind: 'showFunctions', pattern: this.stringLiteral(), caseInsensitive };
      }
      return { kind: 'showFunctions' };
    }
    const statement = parseShowStatement(this.cursor());
    if (statement === undefined) throw this.error('Unknown SHOW statement');
    return statement;
  }

  private parseDescribe(): Statement {
    this.consumeWord('TABLE');
    if (this.matchWord('SELECT') || this.matchWord('WITH')) return { kind: 'describeTable', name: '', query: this.parseSelectQuery() };
    const target = this.tableSource();
    if (target.subquery !== undefined) return { kind: 'describeTable', name: '', query: target.subquery };
    return {
      kind: 'describeTable',
      ...(target.database === undefined ? {} : { database: target.database }),
      name: target.name,
      ...(target.tableFunction === undefined ? {} : { tableFunction: target.tableFunction }),
    };
  }

  private parseInsert(): Statement {
    this.expectWord('INTO');
    let target: { readonly database?: string; readonly name: string; readonly tableFunction?: InsertTableFunction };
    // TABLE is optional here, and a table can have that name too.
    const next = this.tokens[this.position + 1];
    if (next?.kind === 'quotedIdentifier' || next?.kind === 'word' && !/^(?:VALUES|SELECT|WITH|FORMAT|SETTINGS|RETURNING)$/i.test(next.text)) {
      this.consumeWord('TABLE');
    }
    if (this.consumeWord('FUNCTION')) {
      const functionName = this.identifier();
      this.expectSymbol('(');
      const tableFunction = this.parseTableFunction(functionName);
      if (!isInsertTableFunction(tableFunction)) {
        throw new ClickHouseError('NOT_IMPLEMENTED', `Method write is not supported by table function ${functionName}`);
      }
      if ('source' in tableFunction && tableFunction.source !== undefined) {
        throw new ClickHouseError('NOT_IMPLEMENTED', `INSERT into the table function ${tableFunction.table} on another server is not supported`);
      }
      target = tableFunction.kind === 'file' || tableFunction.kind === 'null' ? { name: tableFunction.kind, tableFunction } : {
        database: tableFunction.database, name: tableFunction.table, tableFunction,
      };
    } else {
      target = this.qualifiedName();
    }
    const columns = !this.startsInsertQuery() && this.consumeSymbol('(') ? parseInsertColumns(this.cursor()) : undefined;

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

    // clickhouse-client reads the file itself, and sends its rows.
    const infile = this.matchWord('FROM') && this.wordAt(1) === 'INFILE';
    if (infile) {
      this.position += 2;
      this.stringLiteral();
      if (this.consumeWord('COMPRESSION')) this.stringLiteral();
    }
    const settings = this.consumeWord('SETTINGS') ? this.parseQuerySettings() : undefined;

    if (infile && this.isEof() || this.consumeWord('FORMAT')) {
      const format = infile && this.isEof() ? 'Native' : this.identifier();
      return {
        kind: 'insert',
        ...(infile ? { infile } : {}),
        ...(target.database === undefined ? {} : { database: target.database }),
        name: target.name,
        ...(target.tableFunction === undefined ? {} : { tableFunction: target.tableFunction }),
        ...(columns === undefined ? {} : { columns }),
        ...(settings === undefined ? {} : { settings }),
        format,
        ...(returning === undefined ? {} : { returning }),
      };
    }

    if (this.startsInsertQuery()) {
      const select = this.parseSelectQuery();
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
    const valuesStart = this.tokens[this.position]?.position ?? this.sourceSql.length;
    const values: InsertValue[][] = [];
    while (this.consumeSymbol('(')) {
      const row: InsertValue[] = [];
      if (!this.consumeSymbol(')')) {
        row.push(this.literal());
        while (this.consumeSymbol(',')) row.push(this.literal());
        this.expectSymbol(')');
      }
      values.push(row);
      this.consumeSymbol(',');
    }
    const valuesText = this.sourceSql.slice(valuesStart, this.tokens[this.position]?.position);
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
      valuesText,
      ...((settings ?? trailingSettings) === undefined ? {} : { settings: settings ?? trailingSettings! }),
      ...(returning === undefined ? {} : { returning }),
    };
  }

  /** Whether the query of an INSERT comes next. In parentheses it could also be a list of columns with such names. */
  private startsInsertQuery(): boolean {
    let offset = 0;
    while (this.tokens[this.position + offset]?.text === '(') offset += 1;
    const next = this.tokens[this.position + offset + 1]?.text;
    return ['SELECT', 'WITH', 'FROM'].includes(this.wordAt(offset) ?? '') && (offset === 0 || next !== ',' && next !== ')');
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

  /** Parses the transformers that follow `*` or COLUMNS(...): EXCEPT, REPLACE, APPLY and LIKE. */
  private columnModifiers(): SelectModifier[] {
    const modifiers: SelectModifier[] = [];
    while (true) {
      const next = this.tokens[this.position + 1];
      const like = this.wordAt(this.matchWord('NOT') ? 1 : 0);
      if (like === 'LIKE' || like === 'ILIKE') {
        const negated = this.consumeWord('NOT');
        this.position += 1;
        modifiers.push({ kind: 'like', pattern: this.stringLiteral(), caseInsensitive: like === 'ILIKE', negated });
      } else if (this.matchWord('EXCEPT') && next !== undefined && !(next.kind === 'word' &&
          ['SELECT', 'ALL', 'DISTINCT', 'WITH'].includes(next.text.toUpperCase())) &&
          !(next.text === '(' && ['SELECT', 'WITH'].includes(this.wordAt(2) ?? ''))) {
        this.position += 1;
        const strict = this.consumeWord('STRICT') ? { strict: true as const } : {};
        const parenthesized = this.consumeSymbol('(');
        if (this.peek().kind === 'string') {
          modifiers.push({ kind: 'except', columns: [], pattern: this.stringLiteral() });
        } else {
          const columns = [this.identifier()];
          while (parenthesized && this.consumeSymbol(',')) columns.push(this.identifier());
          modifiers.push({ kind: 'except', columns, ...strict });
        }
        if (parenthesized) this.expectSymbol(')');
      } else if (this.consumeWord('REPLACE')) {
        this.consumeWord('STRICT');
        const parenthesized = this.consumeSymbol('(');
        const replacements = [];
        do {
          const expression = this.expression();
          this.expectWord('AS');
          replacements.push({ column: this.identifier(), expression });
        } while (parenthesized && this.consumeSymbol(','));
        if (parenthesized) this.expectSymbol(')');
        modifiers.push({ kind: 'replace', replacements });
      } else if (this.consumeWord('APPLY')) {
        const parenthesized = this.consumeSymbol('(');
        const lambda = parenthesized ? this.parseNamedLambda() : undefined;
        if (lambda?.kind === 'lambda') {
          if (lambda.parameters.length !== 1) throw this.error('APPLY expects a lambda with one parameter');
          modifiers.push({ kind: 'apply', functionName: '', lambda });
        } else {
          const originalName = this.identifier();
          const parameters: Expression[] = [];
          if (this.consumeSymbol('(') && !this.consumeSymbol(')')) {
            do parameters.push(this.expression());
            while (this.consumeSymbol(','));
            this.expectSymbol(')');
          }
          const functionName = normalizeAggregateFunctionAlias(functionAliasTarget(originalName) ?? originalName);
          modifiers.push({ kind: 'apply', functionName, ...(originalName === functionName ? {} : { originalName }),
            ...(parameters.length === 0 ? {} : { parameters }) });
        }
        if (parenthesized) this.expectSymbol(')');
      } else return modifiers;
    }
  }

  /** Reads SELECT, or the FROM clause of a query that starts with it. */
  private consumeSelect(): boolean {
    if (this.consumeWord('SELECT')) return true;
    if (!this.matchWord('FROM')) return false;
    const start = this.position;
    let depth = 0;
    for (let index = start + 1; index < this.tokens.length; index += 1) {
      const token = this.tokens[index]!;
      if (token.kind === 'symbol') {
        if (token.text === '(' || token.text === '[' || token.text === '{') depth += 1;
        else if (token.text === ')' || token.text === ']' || token.text === '}') depth -= 1;
      }
      if (depth < 0) break;
      if (depth === 0 && token.kind === 'word' && token.text.toUpperCase() === 'SELECT') {
        this.leadingFrom = { start, end: index };
        this.position = index + 1;
        return true;
      }
    }
    return false;
  }

  private parseSelectCore(): SelectStatement {
    const leadingFrom = this.leadingFrom;
    this.leadingFrom = undefined;
    const inlineAliases: WithExpressionDefinition[] = [];
    let groupedAliasOverridden = false;
    this.inlineAliasScopes.push(inlineAliases);
    let distinct = false;
    let distinctOn: Expression[] | undefined;
    if (!this.consumeWord('ALL') && this.consumeWord('DISTINCT')) {
      if (this.matchWord('ON') && this.tokens[this.position + 1]?.text === '(') {
        this.position += 2;
        distinctOn = [this.expression()];
        while (this.consumeSymbol(',')) distinctOn.push(this.expression());
        this.expectSymbol(')');
      } else {
        distinct = true;
        this.consumeWord('ALL');
      }
    }
    let top: number | undefined;
    let topWithTies = false;
    if (this.matchWord('TOP') && (this.tokens[this.position + 1]?.kind === 'number' || this.tokens[this.position + 1]?.text === '(' &&
        this.tokens[this.position + 2]?.kind === 'number' && this.tokens[this.position + 3]?.text === ')')) {
      this.position += 1;
      const parenthesized = this.consumeSymbol('(');
      top = this.numberLiteral();
      if (parenthesized) this.expectSymbol(')');
      if (this.consumeWord('WITH')) {
        this.expectWord('TIES');
        topWithTies = true;
      }
    }
    const items: SelectItem[] = [];
    do {
      // One comma may follow the last column.
      if (items.length > 0 && this.matchWord('FROM') && (this.tokens[this.position + 1]?.kind === 'quotedIdentifier' ||
          this.wordAt(1) !== undefined || this.tokens[this.position + 1]?.text === '(' && this.wordAt(2) === 'SELECT')) break;
      let expression = this.expression();
      let modifiers: readonly SelectModifier[] = [];
      if (expression.kind === 'function' && expression.modifiers !== undefined) {
        const { modifiers: own, ...matcher } = expression;
        modifiers = own;
        expression = matcher.arguments.length === 1 && matcher.arguments[0]!.kind === 'star' ? matcher.arguments[0]! : matcher;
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
      const named = expression;
      items.push({
        expression,
        ...(alias === undefined ? {} : { alias }),
        ...(alias === undefined && expression.kind !== 'star' && expression.kind !== 'identifier'
          ? { columnName: (identifier?: (name: string) => string) => expressionColumnName(named, identifier) } : {}),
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
    let limitExpression: Expression | undefined;
    let offsetExpression: Expression | undefined;
    let limitWithTies = false;
    let limitBy: LimitByClause | undefined;
    let settings: QuerySetting[] | undefined;
    let format: string | undefined;

    const afterItems = this.position;
    if (leadingFrom !== undefined) this.position = leadingFrom.start;
    if (this.consumeWord('FROM')) {
      const target = this.tableSource();
      database = target.database;
      table = target.name;
      final = this.consumeWord('FINAL');
      if (final && (target.tableFunction !== undefined || target.subquery !== undefined)) {
        throw finalError(target);
      }
      sample = this.parseSampleClause();
      if (sample !== undefined && (target.tableFunction !== undefined || target.subquery !== undefined)) {
        throw new ClickHouseError('SAMPLING_NOT_SUPPORTED', "Table functions and subqueries don't support sampling");
      }
      const tableAlias = this.optionalTableAlias(true);
      alias = tableAlias.name;
      aliasColumns = target.subquery === undefined || target.subquery.valuesTable?.kind === 'function'
        ? undefined : tableAlias.columns;
      if (!final) final = this.consumeWord('FINAL');
      if (sample === undefined) sample = this.parseSampleClause();
      if (final && (target.tableFunction !== undefined || target.subquery !== undefined)) {
        throw finalError(target);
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
          throw finalError(joinedTable);
        }
        let joinedSample = this.parseSampleClause();
        if (joinedSample !== undefined && (joinedTable.tableFunction !== undefined || joinedTable.subquery !== undefined)) {
          throw new ClickHouseError('SAMPLING_NOT_SUPPORTED', "Table functions and subqueries don't support sampling");
        }
        const joinedTableAlias = this.optionalTableAlias(true);
        const joinedAlias = joinedTableAlias.name;
        if (!joinedFinal) joinedFinal = this.consumeWord('FINAL');
        if (joinedSample === undefined) joinedSample = this.parseSampleClause();
        if (joinedFinal && (joinedTable.tableFunction !== undefined || joinedTable.subquery !== undefined)) {
          throw finalError(joinedTable);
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

    if (leadingFrom !== undefined) {
      if (this.position !== leadingFrom.end) throw this.error('Unexpected token');
      this.position = afterItems;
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
        orderBy = [all ? { ...this.orderItem('all'), all: true } : this.orderItem()];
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
        let limitValue = this.expression();
        let offsetValue: Expression | undefined;
        if (this.consumeSymbol(',')) {
          offsetValue = limitValue;
          limitValue = this.expression();
        } else if (this.consumeWord('OFFSET')) {
          offsetValue = this.expression();
        }
        const parsedLimit = rowCount(limitValue);
        const parsedOffset = offsetValue === undefined ? 0 : rowCount(offsetValue);
        const withTies = this.consumeWord('WITH');
        if (withTies) this.expectWord('TIES');
        if (this.consumeWord('BY')) {
          if (withTies) throw this.error('WITH TIES cannot be used with LIMIT BY');
          const all = this.consumeWord('ALL');
          const expressions = all ? [] : [this.expression()];
          if (!all) while (this.consumeSymbol(',')) expressions.push(this.expression());
          limitBy = { limit: parsedLimit ?? 0, offset: parsedOffset ?? 0, expressions, ...(all ? { all: true } : {}),
            ...(parsedLimit === undefined ? { limitExpression: limitValue } : {}),
            ...(parsedOffset === undefined && offsetValue !== undefined ? { offsetExpression: offsetValue } : {}) };
        } else {
          if (limit !== undefined || limitExpression !== undefined) throw this.error('LIMIT can only be specified once');
          limit = parsedLimit;
          limitExpression = parsedLimit === undefined ? limitValue : undefined;
          offset = parsedOffset === 0 ? undefined : parsedOffset;
          offsetExpression = parsedOffset === undefined ? offsetValue : undefined;
          limitWithTies = withTies;
        }
        advanced = true;
      } else if (this.consumeWord('OFFSET')) {
        const value = this.expression();
        offset = rowCount(value);
        offsetExpression = offset === undefined ? value : undefined;
        if (!this.consumeWord('ROWS')) this.consumeWord('ROW');
        advanced = true;
      } else if (this.matchWord('FETCH') && ['FIRST', 'NEXT'].includes(this.wordAt(1) ?? '')) {
        if (limit !== undefined || limitExpression !== undefined) throw this.error('FETCH and LIMIT cannot be used together');
        this.position += 2;
        const value = this.expression();
        limit = rowCount(value);
        limitExpression = limit === undefined ? value : undefined;
        if (!this.consumeWord('ROWS')) this.expectWord('ROW');
        if (this.consumeWord('WITH')) {
          this.expectWord('TIES');
          limitWithTies = true;
        } else this.expectWord('ONLY');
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

    if (distinctOn !== undefined) {
      if (limitBy !== undefined) throw this.error('DISTINCT ON and LIMIT BY cannot be used together');
      limitBy = { limit: 1, offset: 0, expressions: distinctOn };
    }
    if (top !== undefined) {
      if (limit !== undefined) throw this.error('TOP and LIMIT cannot be used together');
      limit = top;
      limitWithTies = topWithTies;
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
      ...(limitExpression === undefined ? {} : { limitExpression }),
      ...(offsetExpression === undefined ? {} : { offsetExpression }),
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
      if (this.consumeSymbol('(')) {
        const query = this.parseGroupedQueryBody();
        if (query.format !== undefined) format = query.format;
        branches.push({ operator, ...(mode === undefined ? {} : { mode }), query });
        continue;
      }
      let branch: SelectStatement;
      if (this.consumeSelect()) branch = this.parseSelectCore();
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
    const lambdaNames: string[] = [];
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
        if (expression.kind === 'lambda') lambdaNames.push(name);
      }
    } while (this.consumeSymbol(','));
    if (!this.consumeSelect()) this.expectWord('SELECT');
    this.inlineAliasScopes.pop();
    const query = includeSetOperations ? this.parseSelect() : this.parseSelectCore();
    const result: SelectStatement = {
      ...query,
      ...(inlineAliases.length === 0 ? {} : { inlineAliases: [...inlineAliases, ...query.inlineAliases ?? []] }),
      ...(ctes.length === 0 ? {} : { ctes }),
      ...(withExpressions.length === 0 ? {} : { withExpressions }),
    };
    if (tableScope !== undefined) this.tableScopes.pop();
    for (const name of lambdaNames) this.misspelledFunctions.delete(name);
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

  private parseSelectQuery(): SelectStatement {
    if (this.consumeSymbol('(')) return this.parseGroupedSelect();
    if (this.consumeWord('WITH')) return this.parseWithSelect();
    if (!this.consumeSelect()) this.expectWord('SELECT');
    return this.parseSelect();
  }

  private orderItem(place: 'query' | 'window' | 'all' = 'query'): OrderItem {
    const expression = this.expression();
    let direction: 'ASC' | 'DESC' = 'ASC';
    if (this.consumeWord('DESC') || this.consumeWord('DESCENDING')) direction = 'DESC';
    else if (!this.consumeWord('ASC')) this.consumeWord('ASCENDING');
    let nulls: OrderItem['nulls'];
    if (this.consumeWord('NULLS')) {
      if (this.consumeWord('FIRST')) nulls = 'FIRST';
      else if (this.consumeWord('LAST')) nulls = 'LAST';
      else throw this.error('Expected FIRST or LAST after NULLS');
    }
    const collation = place !== 'all' && this.consumeWord('COLLATE') ? this.stringLiteral() : undefined;
    let fill: OrderItem['fill'];
    if (place !== 'all' && this.consumeWord('WITH')) {
      if (place === 'window') throw this.error('WITH FILL is only supported in the SELECT ORDER BY clause');
      this.expectWord('FILL');
      const from = this.consumeWord('FROM') ? this.expression() : undefined;
      const to = this.consumeWord('TO') ? this.expression() : undefined;
      const step = this.consumeWord('STEP') ? this.expression() : undefined;
      const staleness = this.consumeWord('STALENESS') ? this.expression() : undefined;
      fill = {
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(step === undefined ? {} : { step }),
        ...(staleness === undefined ? {} : { staleness }),
      };
    }
    return {
      expression, direction, ...(nulls === undefined ? {} : { nulls }), ...(collation === undefined ? {} : { collation }),
      ...(fill === undefined ? {} : { fill }),
    };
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
      if (arguments_.length === 0) throw new ClickHouseError('TOO_FEW_ARGUMENTS_FOR_FUNCTION', "Table function 'values' requires at least 1 argument");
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
      const name = first.toLowerCase();
      if (name === 'view' || name === 'viewifpermitted') return this.viewTableFunction(first);
      if (name === 'dictionary') {
        const [table = '', database] = this.engineStringOrIdentifier().split('.').reverse();
        this.expectSymbol(')');
        return { ...(database === undefined ? {} : { database }), name: table };
      }
      return { name, tableFunction: this.parseTableFunction(first) };
    }
    if (this.consumeSymbol('.')) {
      const name = this.identifier();
      if (!this.consumeSymbol('(')) return { database: first, name };
      return { name, tableFunction: this.parseViewFunction(name, first) };
    }
    if (this.captureTables) this.tableReferences.push({ position: sourcePosition, name: first, scopes: [...this.tableScopes] });
    return { name: first };
  }

  /** Reads `parameter = value, ...)` after the name of a view and the opening parenthesis. */
  private parseViewFunction(name: string, database?: string): SelectTableFunction {
    const args: Expression[] = [];
    if (!this.consumeSymbol(')')) {
      do args.push(this.expression()); while (this.consumeSymbol(','));
      this.expectSymbol(')');
    }
    return { kind: 'view', name, parameters: viewArguments(args), ...(database === undefined ? {} : { database }) };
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
    if (normalizedName === 'null') {
      const structure = this.expression();
      this.expectSymbol(')');
      if (structure.kind !== 'literal' || typeof structure.value !== 'string') {
        throw new ClickHouseError('BAD_ARGUMENTS', "Argument 'structure' must be a literal with type String");
      }
      return { kind: 'null', structure: structure.value };
    }
    if (normalizedName === 'primes') return { kind: 'primes', arguments: this.tableFunctionArguments() };
    if (normalizedName === 'cluster' || normalizedName === 'clusterallreplicas') {
      const clusterName = this.engineStringOrIdentifier();
      const target = this.remoteTableName();
      const shardingKey = this.consumeSymbol(',') ? this.expression() : undefined;
      this.expectSymbol(')');
      return {
        kind: 'cluster',
        clusterName,
        ...(normalizedName === 'cluster' ? {} : { allReplicas: true }),
        ...target,
        ...(shardingKey === undefined ? {} : { shardingKey }),
      };
    }
    if (normalizedName === 'remote' || normalizedName === 'remotesecure') {
      const address = this.engineStringOrIdentifier();
      const target = this.remoteTableName();
      let user = 'default';
      let password = '';
      let shardingKey: Expression | undefined;
      if (this.consumeSymbol(',')) {
        user = this.engineStringOrIdentifier();
        if (user.length === 0) throw this.error(`${name} requires a nonempty remote user`);
        if (this.consumeSymbol(',')) {
          if (this.peek().kind === 'string') {
            password = this.stringLiteral();
            if (this.consumeSymbol(',')) shardingKey = this.expression();
          } else {
            shardingKey = this.expression();
          }
        }
      }
      this.expectSymbol(')');
      return {
        kind: 'remote',
        address,
        ...target,
        user,
        password,
        secure: normalizedName === 'remotesecure',
        ...(shardingKey === undefined ? {} : { shardingKey }),
      };
    }
    if (normalizedName !== 'numbers' && normalizedName !== 'numbers_mt' &&
        normalizedName !== 'zeros' && normalizedName !== 'zeros_mt' &&
        normalizedName !== 'generate_series' && normalizedName !== 'generateseries') {
      if (isMissingTableFunction(name) || isMissingTableFunction(normalizedName)) {
        throw new ClickHouseError('NOT_IMPLEMENTED', `Table function ${name} is not implemented`);
      }
      return this.parseViewFunction(name);
    }
    const arguments_ = this.tableFunctionArguments();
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

  private tableFunctionArguments(): Expression[] {
    const arguments_: Expression[] = [];
    if (this.consumeSymbol(')')) return arguments_;
    do arguments_.push(this.expression()); while (this.consumeSymbol(','));
    this.expectSymbol(')');
    return arguments_;
  }

  /** Reads `, database, table`, `, database.table`, in quotes or not, or `, tableFunction(...)`. Without a name it means system.one. */
  private remoteTableName(): { readonly database: string; readonly table: string; readonly source?: RemoteSource } {
    if (!this.consumeSymbol(',')) return { database: 'system', table: 'one' };
    const start = this.peek();
    if (start.kind === 'word' && this.tokens[this.position + 1]?.text === '(') {
      const name = this.identifier();
      this.expectSymbol('(');
      const inner = /^view(?:ifpermitted)?$/i.test(name) ? { query: this.viewTableFunction(name).subquery } : { tableFunction: this.parseTableFunction(name) };
      const text = this.sourceSql.slice(start.position, this.tokens[this.position - 1]!.end);
      return { database: '', table: name, source: { text, ...inner } };
    }
    const quoted = this.peek().kind === 'string';
    const first = this.engineStringOrIdentifier();
    if (this.consumeSymbol('.')) return { database: first, table: this.identifier() };
    const dot = quoted ? first.indexOf('.') : -1;
    if (dot >= 0) return { database: first.slice(0, dot), table: first.slice(dot + 1) };
    this.expectSymbol(',');
    return { database: first, table: this.engineStringOrIdentifier() };
  }

  /** Reads the arguments of view() and viewIfPermitted(). */
  private viewTableFunction(name: string): { readonly name: string; readonly subquery: SelectStatement } {
    const subquery = this.parseSelectQuery();
    if (name.toLowerCase() === 'viewifpermitted') {
      // A user without the needed privileges gets an error, where ClickHouse would read the second table.
      this.expectWord('ELSE');
      const fallback = this.identifier();
      this.expectSymbol('(');
      this.parseTableFunction(fallback);
    }
    this.expectSymbol(')');
    return { name: 'view', subquery };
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
        'OFFSET', 'FETCH', 'SELECT', 'INTO',
      ]);
      if (token.kind === 'word' && reserved.has(token.text.toUpperCase())) return {};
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

  /**
   * Parses operators with the priorities of ClickHouse: a higher number binds tighter.
   * Every binary operator groups from the left.
   */
  private expression(minimumPrecedence = 0): Expression {
    const first = this.peek();
    let left = this.postfix(this.modifiedMatcher(this.primary()), first);
    while (true) {
      const next = this.infixOperator(left, minimumPrecedence, first);
      if (next === undefined) return left;
      left = next;
    }
  }

  /** Reads what follows `*` or COLUMNS(...). A changed `*` becomes COLUMNS(*). */
  private modifiedMatcher(matcher: Expression): Expression {
    if (matcher.kind !== 'star' && !(matcher.kind === 'function' && matcher.name === 'columns')) return matcher;
    const modifiers = this.columnModifiers();
    if (modifiers.length === 0) return matcher;
    return { ...matcher.kind === 'star' ? { kind: 'function', name: 'columns', originalName: 'COLUMNS', arguments: [matcher] } : matcher, modifiers };
  }

  /** The words at the current position in capitals, as long as they are plain words. */
  private wordAt(offset: number): string | undefined {
    const token = this.tokens[this.position + offset];
    return token?.kind === 'word' ? token.text.toUpperCase() : undefined;
  }

  private infixOperator(left: Expression, minimum: number, first: Token): Expression | undefined {
    const token = this.peek();
    if (token.kind === 'word') return this.wordOperator(left, minimum, first);
    if (token.kind !== 'operator') return undefined;
    const operator = token.text;
    if (operator === '->') {
      if (minimum > 0) return undefined;
      const parameters = lambdaParameters(left);
      if (parameters === undefined) throw this.error('Lambda parameters must be identifiers');
      this.position += 1;
      if (new Set(parameters).size !== parameters.length) throw this.error('Lambda parameter names must be unique');
      return { kind: 'lambda', parameters, body: this.expression() };
    }
    if (operator === '?') {
      if (minimum > PRECEDENCE.conditional) return undefined;
      this.position += 1;
      const yes = this.expression(PRECEDENCE.or);
      this.expectSymbol(':');
      const no = this.expression(PRECEDENCE.and);
      return { kind: 'function', name: 'if', arguments: [left, yes, no] };
    }
    if (operator === '||') {
      if (minimum > PRECEDENCE.concat) return undefined;
      this.position += 1;
      const right = this.expression(PRECEDENCE.concat + 1);
      const parts = this.concatenations.has(left) && left.kind === 'function' && !isGrouped(left) ? left.arguments : [left];
      const result = functionCall('concat', [...parts, right]);
      this.concatenations.add(result);
      return result;
    }
    const matcher = MATCH_OPERATORS[operator];
    if (matcher !== undefined) {
      if (minimum > PRECEDENCE.comparison) return undefined;
      this.position += 1;
      return functionCall(matcher, [left, this.expression(PRECEDENCE.comparison + 1)]);
    }
    const precedence = operatorPrecedence(operator);
    if (precedence < 0 || precedence < minimum) return undefined;
    this.position += 1;
    if (precedence === PRECEDENCE.comparison) {
      const quantified = this.quantifiedComparison(left, operator);
      if (quantified !== undefined) return quantified;
    }
    const right = this.expression(precedence + 1);
    if (operator === '/' && this.divisionRewrites !== undefined) {
      this.divisionRewrites.set(token.position, {
        start: token.position, end: token.end, replacement: ',',
        wrapStart: first.position, wrapEnd: this.tokens[this.position - 1]!.end,
      });
    }
    return { kind: 'binary', operator, left, right };
  }

  private wordOperator(left: Expression, minimum: number, _first: Token): Expression | undefined {
    const word = this.wordAt(0)!;
    // After a column matcher these words select columns by name.
    if ((left.kind === 'star' || left.kind === 'function' && left.name === 'columns') &&
        /^I?LIKE$/.test(this.wordAt(word === 'NOT' ? 1 : 0) ?? '')) return undefined;
    if (word === 'AND' || word === 'OR') {
      const precedence = word === 'AND' ? PRECEDENCE.and : PRECEDENCE.or;
      if (precedence < minimum) return undefined;
      this.position += 1;
      return { kind: 'binary', operator: word, left, right: this.expression(precedence + 1) };
    }
    if (word === 'DIV' || word === 'MOD') {
      if (PRECEDENCE.multiplicative < minimum) return undefined;
      this.position += 1;
      const right = this.expression(PRECEDENCE.multiplicative + 1);
      return word === 'MOD' ? { kind: 'binary', operator: '%', left, right } : functionCall('intDiv', [left, right]);
    }
    if (word === 'REGEXP') {
      if (PRECEDENCE.comparison < minimum) return undefined;
      this.position += 1;
      return functionCall('match', [left, this.expression(PRECEDENCE.comparison + 1)]);
    }
    if (word === 'IS') return PRECEDENCE.is < minimum ? undefined : this.isOperator(left);

    const global = word === 'GLOBAL';
    const negated = this.wordAt(global ? 1 : 0) === 'NOT';
    const length = (global ? 1 : 0) + (negated ? 1 : 0);
    const operator = this.wordAt(length);
    if (operator === 'IN') {
      if (PRECEDENCE.comparison < minimum || this.partitionEndsExpression && this.wordAt(length + 1) === 'PARTITION') return undefined;
      this.position += length + 1;
      return this.membership(left, negated, global);
    }
    if (global) return undefined;
    if (operator === 'BETWEEN') {
      if (PRECEDENCE.between < minimum) return undefined;
      this.position += length + 1;
      const lower = this.expression(PRECEDENCE.between + 1);
      this.expectWord('AND');
      const upper = this.expression(PRECEDENCE.between + 1);
      return {
        kind: 'binary', operator: negated ? 'NOT BETWEEN' : 'BETWEEN', left,
        right: { kind: 'tuple', elements: [lower, upper] },
      };
    }
    if (operator === 'LIKE' || operator === 'ILIKE') {
      if (PRECEDENCE.comparison < minimum) return undefined;
      this.position += length + 1;
      const pattern = this.expression(PRECEDENCE.comparison + 1);
      const escape = this.consumeWord('ESCAPE') ? this.expression(PRECEDENCE.comparison + 1) : undefined;
      return {
        kind: 'binary', operator: `${negated ? 'NOT ' : ''}${operator}`, left,
        right: escape === undefined ? pattern : { kind: 'tuple', elements: [pattern, escape] },
      };
    }
    if (operator === 'SIMILAR' && this.wordAt(length + 1) === 'TO') {
      if (PRECEDENCE.comparison < minimum) return undefined;
      this.position += length + 2;
      const pattern = this.expression(PRECEDENCE.comparison + 1);
      const escape = this.consumeWord('ESCAPE') ? [this.expression(PRECEDENCE.comparison + 1)] : [];
      return functionCall(negated ? 'notSimilarTo' : 'similarTo', [left, pattern, ...escape]);
    }
    return undefined;
  }

  private isOperator(left: Expression): Expression {
    this.expectWord('IS');
    const negated = this.consumeWord('NOT');
    if (this.consumeWord('DISTINCT')) {
      this.expectWord('FROM');
      const right = this.expression(PRECEDENCE.is + 1);
      return functionCall(negated ? 'isNotDistinctFrom' : 'isDistinctFrom', [left, right]);
    }
    if (this.matchWord('TRUE') || this.matchWord('FALSE')) {
      const value = this.consumeWord('TRUE');
      if (!value) this.expectWord('FALSE');
      return functionCall(negated ? 'isDistinctFrom' : 'isNotDistinctFrom', [left, { kind: 'literal', value }]);
    }
    if (!this.consumeWord('UNKNOWN')) this.expectWord('NULL');
    return { kind: 'unary', operator: negated ? 'IS NOT NULL' : 'IS NULL', operand: left };
  }

  private membership(operand: Expression, negated: boolean, isGlobal: boolean): Expression {
    const global = isGlobal ? { global: true as const } : {};
    if (this.matchSymbol('(') && this.tokens[this.position + 1]?.text === ')') {
      this.position += 2;
      return { kind: 'membership', operand, values: [], valueList: true, negated, ...global };
    }
    const start = this.position;
    const right = this.expression(PRECEDENCE.comparison + 1);
    if (right.kind === 'scalarSubquery') {
      return { kind: 'membership', operand, values: [], subquery: right.query, subquerySql: right.displayName, negated, ...global };
    }
    return right.kind === 'tuple' && this.parenthesizedListHasComma(start)
      ? { kind: 'membership', operand, values: right.elements, valueList: true, negated, ...global }
      : { kind: 'membership', operand, values: [right], negated, ...global };
  }

  /** Parses the right side of comparisons such as `= ANY (SELECT ...)` and `> ALL (SELECT ...)`. */
  private quantifiedComparison(left: Expression, operator: string): Expression | undefined {
    const word = this.wordAt(0);
    if (word !== 'ANY' && word !== 'SOME' && word !== 'ALL' || this.tokens[this.position + 1]?.text !== '(' ||
        this.wordAt(2) !== 'SELECT' && this.wordAt(2) !== 'WITH') return undefined;
    this.position += 2;
    const start = this.peek().position;
    const query = this.parseSelectQuery();
    const sql = this.sourceSql.slice(start, this.peek().position);
    this.expectSymbol(')');
    const all = word === 'ALL';
    const equal = operator === '=' || operator === '==';
    const unequal = operator === '!=' || operator === '<>';
    if (equal && !all || unequal && all) {
      return { kind: 'membership', operand: left, values: [], subquery: query, subquerySql: `(${sql})`, negated: unequal };
    }
    const smallest = operator.startsWith('>') !== all;
    const aggregate = equal || unequal ? 'singleValueOrNull' : smallest ? 'min' : 'max';
    const text = `SELECT ${aggregate}(value) FROM (${sql}) AS compared(value)`;
    const reduced = new Parser(tokenize(text), text).parseSelectQuery();
    if (equal || unequal) {
      return { kind: 'membership', operand: left, values: [], subquery: reduced, subquerySql: `(${text})`, negated: unequal };
    }
    return { kind: 'binary', operator, left, right: { kind: 'scalarSubquery', query: reduced, displayName: `(${text})` } };
  }

  private postfix(initial: Expression, first: Token): Expression {
    let left = initial;
    while (true) {
      const token = this.peek();
      if (token.kind === 'symbol' && token.text === '.') {
        this.position += 1;
        const negative = this.consumeOperator('-');
        const field = this.peek();
        if (field.kind === 'number') {
          this.position += 1;
          const index = Number(field.text.replaceAll('_', ''));
          const literal: Expression = { kind: 'literal', value: negative ? -index : index };
          left = functionCall('tupleElement', [left, negative ? withColumnName(literal, `negate(${index})`) : literal]);
          continue;
        }
        if (negative) throw this.error('Expected the position of a tuple element');
        left = functionCall('tupleElement', [left, { kind: 'literal', value: this.identifier() }]);
        continue;
      }
      if (token.kind === 'symbol' && token.text === '[') {
        this.position += 1;
        const key = this.expression();
        this.expectSymbol(']');
        left = functionCall('arrayElement', [left, key]);
        continue;
      }
      if (token.kind === 'operator' && token.text === '::') {
        const end = this.tokens[this.position - 1]?.end ?? first.end;
        this.position += 1;
        const text = this.sourceSql.slice(first.position, end);
        const literal = (first.kind === 'number' || first.text === '-' && /^-\s*[\d.]/.test(text) ||
          first.text === '[' || first.text === '(' && left.kind === 'tuple') && isCastLiteral(left);
        left = this.castCall(literal
          ? { kind: 'literal', value: /^-\s*0+$/.test(text) ? '0' : text.replace(/^-\s+/, '-') }
          : left);
        continue;
      }
      return left;
    }
  }

  /** Parses the type of CAST(value AS type) or value::type. */
  private castCall(value: Expression): Extract<Expression, { kind: 'function' }> {
    const start = this.peek().position;
    const type: Expression = { kind: 'literal', value: this.dataType() };
    const text = typeText(this.sourceSql.slice(start, this.tokens[this.position - 1]!.end));
    return { kind: 'function', name: 'cast', arguments: [value, withColumnName(type, stringLiteralName(text))] };
  }

  /** Parses the end of CAST(value AS type). Numbers for a Decimal are read as text, because a float has fewer digits. */
  private castAs(value: Expression, start: number): Extract<Expression, { kind: 'function' }> {
    const first = this.tokens[start]!;
    const text = this.sourceSql.slice(first.position, this.tokens[this.position - 1]!.end);
    if (!this.consumeWord('AS')) throw this.error('Expected AS');
    const cast = this.castCall(value);
    const type = (cast.arguments[1] as Extract<Expression, { kind: 'literal' }>).value as string;
    const isNumbers = /^(?:[-+\d.eE,\s[\]]|NULL)+$/i.test(text) && isCastLiteral(value);
    if (!isNumbers || !/^Array\((?:(?:Array|Nullable)\()*Decimal/.test(type)) return cast;
    return { ...cast, arguments: [{ kind: 'literal', value: text }, cast.arguments[1]!] };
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

  /** Runs a parser and returns to the start if the text does not have that form. */
  private attempt<Result>(parse: () => Result | undefined): Result | undefined {
    const start = this.position;
    const aliases = this.inlineAliasScopes.at(-1)?.length;
    try {
      const result = parse();
      if (result !== undefined) return result;
    } catch (error) {
      if (!(error instanceof ClickHouseError)) throw error;
    }
    this.position = start;
    if (aliases !== undefined) this.inlineAliasScopes.at(-1)!.length = aliases;
    return undefined;
  }

  private signed(operator: '+' | '-'): Expression {
    const sign = this.tokens[this.position - 1]!;
    const token = this.peek();
    const literalSign = token.kind === 'number' || token.kind === 'word' && /^(?:inf|infinity|nan)$/i.test(token.text);
    if (operator === '-' && token.kind === 'number') {
      const value = parseNumber(token.text);
      if (typeof value === 'bigint' && value > (1n << 63n)) {
        this.position += 1;
        return { kind: 'literal', value: -Number(value), dataType: 'Float64' };
      }
    }
    const operand = this.primary();
    const isLiteral = literalSign && operand.kind === 'literal';
    return { kind: 'unary', operator, operand: isLiteral && (sign.end === token.position || operator === '-')
      ? operand : this.postfix(operand, token), ...(isLiteral ? { literalSign: true } : {}) };
  }

  private intervalCall(part: DatePart, value: Expression): Expression {
    return functionCall(`toInterval${part}`, [value]);
  }

  private intervalParts(parts: readonly (readonly [DatePart, number])[]): Expression {
    const calls = parts.map(([part, value]) => this.intervalCall(part, { kind: 'literal', value }));
    return calls.length === 1 ? calls[0]! : { kind: 'tuple', elements: calls };
  }

  /** Parses what follows the word INTERVAL. */
  private intervalOperand(): Expression | undefined {
    const token = this.peek();
    const nextWord = this.wordAt(1);
    const unit = nextWord === undefined ? undefined : datePart(nextWord);
    if (token.kind === 'string') {
      const text = token.text;
      if (unit === undefined) {
        const parts = intervalText(text);
        if (parts === undefined) return undefined;
        this.position += 1;
        return this.intervalParts(parts);
      }
      if (this.wordAt(2) === 'TO') {
        const last = datePart(this.wordAt(3) ?? '');
        const parts = last === undefined ? undefined : compoundInterval(text, unit, last);
        if (parts === undefined) return undefined;
        this.position += 4;
        return this.intervalParts(parts);
      }
      if (/^\s*[+-]?\d/.test(text)) {
        this.position += 2;
        const literal: Expression = { kind: 'literal', value: /^[+-]?\d{1,15}$/.test(text) ? Number(text) : text };
        return this.intervalCall(unit, withColumnName(literal, stringLiteralName(text)));
      }
      return undefined;
    }
    let value = this.expression();
    const word = this.wordAt(0);
    const part = word === undefined ? undefined : datePart(word);
    if (part === undefined) return undefined;
    this.position += 1;
    if (value.kind === 'unary' && value.literalSign && value.operand.kind === 'literal' &&
        typeof value.operand.value === 'number' && value.operand.numericText === undefined) {
      value = { kind: 'literal', value: value.operator === '-' ? -value.operand.value : value.operand.value };
    }
    return this.intervalCall(part, value);
  }

  private caseExpression(): Expression {
    const start = this.peek().position;
    this.expectWord('CASE');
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

  private parenthesized(): Expression {
    if (this.consumeSymbol(')')) return { kind: 'tuple', elements: [] };
    if (this.matchWord('SELECT') || this.matchWord('WITH') || this.matchWord('FROM')) {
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
      return { kind: 'tuple', elements, ...namedElements(elements) };
    }
    this.expectSymbol(')');
    if (expression !== original) {
      const definition = this.inlineAliasScopes.at(-1)?.findLast((item) => item.name ===
        (expression.kind === 'identifier' ? expression.name : undefined));
      if (definition !== undefined) this.groupedAliases.set(expression, definition);
    }
    if (expression.kind === 'binary' || this.concatenations.has(expression)) markGrouped(expression);
    return expression;
  }

  private primary(): Expression {
    const token = this.peek();
    if (token.kind === 'operator') {
      if (token.text === '-' || token.text === '+') {
        this.position += 1;
        return this.signed(token.text);
      }
      if (token.text === '*') {
        this.position += 1;
        return { kind: 'star' };
      }
      if (token.text === '@@') {
        this.position += 1;
        const scope = this.identifier();
        const name = this.consumeSymbol('.') ? this.identifier() : scope;
        return withColumnName(functionCall('globalVariable', [{ kind: 'literal', value: name }]), `@@${name}`);
      }
      throw this.error('Expected an expression');
    }
    if (token.kind === 'symbol') {
      if (this.consumeSymbol('(')) return this.parenthesized();
      if (this.consumeSymbol('[')) return this.parseArrayExpression();
      if (token.text === '{') {
        const parameter = this.tryParseQueryParameter();
        if (parameter !== undefined) return parameter;
        this.expectSymbol('{');
        return this.parseMapExpression();
      }
      throw this.error('Expected an expression');
    }
    if (token.kind === 'string') {
      this.position += 1;
      return { kind: 'literal', value: token.literalValue ?? token.text };
    }
    if (token.kind === 'number') {
      this.position += 1;
      const numericText = floatText(token.text);
      return { kind: 'literal', value: parseNumber(token.text), ...(numericText === undefined ? {} : { numericText }) };
    }
    if (token.kind === 'word') {
      const special = this.keywordExpression(token);
      if (special !== undefined) return special;
    }
    if (token.kind === 'word' || token.kind === 'quotedIdentifier') return this.nameExpression(token);
    throw this.error('Expected an expression');
  }

  private keywordExpression(token: Token): Expression | undefined {
    const next = this.tokens[this.position + 1];
    switch (token.text.toUpperCase()) {
      case 'NOT':
        this.position += 1;
        return { kind: 'unary', operator: 'NOT', operand: this.expression(PRECEDENCE.not + 1) };
      case 'NULL':
        this.position += 1;
        return { kind: 'literal', value: null };
      case 'TRUE':
      case 'FALSE':
        this.position += 1;
        return { kind: 'literal', value: token.text.toUpperCase() === 'TRUE' };
      case 'NAN':
      case 'INF':
      case 'INFINITY':
        if (next?.text === '(') return undefined;
        this.position += 1;
        return { kind: 'literal', value: /^nan$/i.test(token.text) ? NaN : Infinity, dataType: 'Float64' };
      case 'INTERVAL':
        return this.attempt(() => {
          this.position += 1;
          return this.intervalOperand();
        });
      case 'CASE': return this.attempt(() => this.caseExpression()) ??
        (next?.text === ',' || next?.kind === 'eof' ? undefined : this.caseExpression());
      case 'DATE':
      case 'TIMESTAMP':
        if (next?.kind !== 'string') return undefined;
        this.position += 2;
        return functionCall(token.text.toUpperCase() === 'DATE' ? 'toDate' : 'toDateTime',
          [{ kind: 'literal', value: next.literalValue ?? next.text }]);
      case 'EXISTS': {
        if (next?.text !== '(' || this.wordAt(2) !== 'SELECT' && this.wordAt(2) !== 'WITH') return undefined;
        this.position += 2;
        const query = this.parseSelectQuery();
        const closing = this.peek();
        this.expectSymbol(')');
        return { kind: 'existsSubquery', query, displayName: this.sourceSql.slice(token.position, closing.position + 1) };
      }
      case 'ARRAY':
        if (next?.text !== '[') return undefined;
        this.position += 2;
        return this.parseArrayExpression();
      default:
        if (next?.text !== '(') return undefined;
        return /^cast$/i.test(token.text) ? this.castSyntax() : this.attempt(() => this.standardSyntax(token));
    }
  }

  /** CAST(value AS type). Here AS can also name the value, as in CAST(1 AS one, 'UInt8'). */
  private castSyntax(): Expression | undefined {
    const start = this.position;
    this.position += 2;
    const value = this.attempt(() => this.expression());
    if (value === undefined || !this.matchWord('AS') || this.tokens[this.position + 2]?.text === ',') {
      this.position = start;
      return undefined;
    }
    const result = this.castAs(value, start + 2);
    this.expectSymbol(')');
    return result;
  }

  /** Function calls that SQL writes with words between the arguments, such as SUBSTRING(text FROM 2 FOR 3). */
  private standardSyntax(token: Token): Expression | undefined {
    this.position += 2;
    const name = token.text.toUpperCase();
    const close = (result: Expression): Expression => {
      this.expectSymbol(')');
      return result;
    };
    switch (name) {
      case 'TRY_CAST': {
        const start = this.position;
        const value = this.expression();
        if (!this.matchWord('AS')) return undefined;
        const cast = close(this.castAs(value, start)) as Extract<Expression, { kind: 'function' }>;
        return functionCall('accurateCastOrNull', cast.arguments);
      }
      case 'EXTRACT': {
        const unit = this.identifier().toUpperCase();
        if (!this.consumeWord('FROM')) return undefined;
        const value = this.expression();
        return this.extractPart(unit, close(value));
      }
      case 'SUBSTRING': {
        const text = this.expression();
        if (!this.consumeWord('FROM')) return undefined;
        const args = [text, this.expression()];
        if (this.consumeWord('FOR')) args.push(this.expression());
        return close(functionCall('substring', args));
      }
      case 'OVERLAY': {
        const args = [this.expression()];
        if (!this.consumeWord('PLACING')) return undefined;
        args.push(this.expression());
        this.expectWord('FROM');
        args.push(this.expression());
        if (this.consumeWord('FOR')) args.push(this.expression());
        return close(functionCall('overlay', args));
      }
      case 'POSITION': {
        const needle = this.expression(PRECEDENCE.comparison + 1);
        return this.consumeWord('IN') ? close(functionCall('position', [this.expression(), needle])) : undefined;
      }
      case 'TRIM': {
        const side = this.consumeWord('BOTH') ? 'trimBoth' : this.consumeWord('LEADING') ? 'trimLeft'
          : this.consumeWord('TRAILING') ? 'trimRight' : undefined;
        if (side === undefined) return undefined;
        const characters = this.expression();
        this.expectWord('FROM');
        return close(functionCall(side, [this.expression(), characters]));
      }
      case 'DATEADD': case 'DATE_ADD': case 'TIMESTAMPADD': case 'TIMESTAMP_ADD':
      case 'DATESUB': case 'DATE_SUB': case 'TIMESTAMPSUB': case 'TIMESTAMP_SUB': {
        const operator = name.includes('SUB') ? '-' : '+';
        const part = this.tokens[this.position + 1]?.text === ',' ? datePart(this.wordAt(0) ?? '') : undefined;
        if (part !== undefined) {
          this.position += 2;
          const offset = this.expression();
          this.expectSymbol(',');
          return close({ kind: 'binary', operator, left: this.expression(), right: this.intervalCall(part, offset) });
        }
        const left = this.expression();
        this.expectSymbol(',');
        return close({ kind: 'binary', operator, left, right: this.expression() });
      }
      case 'DATEDIFF': case 'DATE_DIFF': case 'TIMESTAMPDIFF': case 'TIMESTAMP_DIFF': {
        const part = this.tokens[this.position + 1]?.text === ',' ? datePart(this.wordAt(0) ?? '') : undefined;
        const args: Expression[] = [];
        if (part !== undefined) {
          this.position += 1;
          args.push({ kind: 'literal', value: part.toLowerCase() });
        } else args.push(this.expression());
        while (this.consumeSymbol(',')) args.push(this.expression());
        return close(functionCall('dateDiff', args));
      }
      default: return undefined;
    }
  }

  private extractPart(unit: string, value: Expression): Expression | undefined {
    const integer = (number: number): Expression => ({ kind: 'literal', value: number });
    const periodStart = (years: number): Expression => ({
      kind: 'binary', operator: '+', right: integer(1),
      left: functionCall('intDiv', [
        { kind: 'binary', operator: '-', left: functionCall('__toYearCalendarOnly', [value]), right: integer(1) }, integer(years),
      ]),
    });
    switch (unit) {
      case 'EPOCH': return functionCall('toUnixTimestamp', [value]);
      case 'DOW': return functionCall('toDayOfWeek', [value, integer(2)]);
      case 'ISODOW': return functionCall('toDayOfWeek', [value]);
      case 'DOY': return functionCall('toDayOfYear', [value]);
      case 'ISOYEAR': return functionCall('toISOYear', [value]);
      case 'CENTURY': return periodStart(100);
      case 'MILLENNIUM': return periodStart(1000);
      case 'DECADE': return functionCall('intDiv', [functionCall('__toYearCalendarOnly', [value]), integer(10)]);
      default: {
        const part = datePart(unit);
        if (part === undefined) return undefined;
        return functionCall(part === 'Day' ? 'toDayOfMonth' : part === 'Week' ? 'toISOWeek' : `to${part}`, [value]);
      }
    }
  }

  private nameExpression(token: Token): Expression {
    const name = this.identifier();
    if (this.consumeSymbol('(')) return this.functionExpression(name, token);
    let fullName = name;
    while (this.matchSymbol('.') && this.tokens[this.position + 1]?.kind !== 'number' &&
        this.tokens[this.position + 1]?.text !== '-') {
      this.position += 1;
      if (this.consumeOperator('*')) return { kind: 'star', qualifier: fullName };
      if (this.matchWord('COLUMNS') && this.tokens[this.position + 1]?.text === '(') {
        const matcher = this.nameExpression(this.peek());
        if (matcher.kind === 'function') {
          return { ...matcher, arguments: [...matcher.arguments, { kind: 'star', qualifier: fullName }] };
        }
      }
      fullName += this.consumeOperator('^') ? `.^${this.jsonNamePart()}` : this.consumeSymbol(':') ? `.:${this.jsonNamePart()}` : `.${this.identifier()}`;
      while (this.matchSymbol('[') && this.tokens[this.position + 1]?.text === ']') {
        this.position += 2;
        fullName += '.:`Array(JSON)`';
      }
    }
    return { kind: 'identifier', name: fullName };
  }

  /** The object after `json.^` or the type after `json.path.:`, in backquotes. */
  private jsonNamePart(): string {
    return `\`${this.identifier().replace(/[\\`]/g, '\\$&')}\``;
  }

  private argumentList(): Expression[] {
    const args: Expression[] = [];
    if (this.consumeSymbol(')')) return args;
    args.push(this.parseInlineAlias(this.parseNamedLambda() ?? this.expression()));
    while (this.consumeSymbol(',')) args.push(this.parseInlineAlias(this.expression()));
    this.expectSymbol(')');
    return args;
  }

  private functionExpression(spelling: string, token: Token): Expression {
    const start = token.position;
    let name = PRINTED_AS[spelling.toLowerCase()] ?? spelling;
    if (name === 'divide' && this.divisionRewrites !== undefined) {
      this.divisionRewrites.set(token.position, { start: token.position, end: token.end, replacement: 'divideExact' });
    }
    if (name === spelling && isMisspelledFunctionName(name)) this.misspelledFunctions.add(name);
    // ALL and DISTINCT come before the arguments of an aggregate function, but they can also be column names.
    const quantifier = (): boolean => {
      const word = this.wordAt(0);
      const next = this.tokens[this.position + 1];
      if (word !== 'DISTINCT' && word !== 'ALL' || next === undefined || next.text === ',' || next.text === ')' ||
          next.text === '.' || next.kind === 'operator' && next.text !== '*' && next.text !== '-' && next.text !== '+') return false;
      this.position += 1;
      return word === 'DISTINCT';
    };
    let distinct = quantifier();
    let args = this.argumentList();
    let parameters: Expression[] | undefined;
    if (this.consumeSymbol('(')) {
      // An empty list says as much as none.
      if (args.length > 0) parameters = args;
      distinct = quantifier();
      args = this.argumentList();
    }
    if (distinct) name += 'Distinct';
    if (this.matchWord('FILTER') && this.tokens[this.position + 1]?.text === '(' && this.wordAt(2) === 'WHERE') {
      this.position += 3;
      name += 'If';
      args = [...args.filter((argument) => argument.kind !== 'star'), this.expression()];
      this.expectSymbol(')');
    }

    const aliasTarget = functionAliasTarget(name);
    let normalizedName = normalizeAggregateFunctionAlias(aliasTarget ?? name);
    // Keep the written name so count_distinct_implementation can override these defaults.
    if (normalizedName === 'countdistinct') normalizedName = 'uniqexact';
    if (normalizedName === 'countifdistinct') normalizedName = 'uniqexactif';
    if (normalizedName === 'groupconcat' && args.length === 2) {
      const separator = args[1]!;
      if (separator.kind !== 'literal' || typeof separator.value !== 'string' && !(separator.value instanceof Uint8Array)) {
        throw this.error('groupConcat expects a constant String delimiter');
      }
      parameters = [separator, ...(parameters?.slice(1) ?? [])];
      args = [args[0]!];
    }
    let nullTreatment: 'IGNORE' | 'RESPECT' | undefined;
    const modifierStart = this.peek().position;
    if (this.consumeWord('IGNORE')) {
      this.expectWord('NULLS');
      nullTreatment = 'IGNORE';
    } else if (this.consumeWord('RESPECT')) {
      this.expectWord('NULLS');
      nullTreatment = 'RESPECT';
    }
    const modifierEnd = this.peek().position;
    if (nullTreatment !== undefined) normalizedName = nullsModifierTarget(normalizedName, nullTreatment, name);
    if (this.consumeWord('OVER')) {
      let windowName: string | undefined;
      let specification: WindowSpecification;
      let displayName: string;
      if (this.consumeSymbol('(')) {
        specification = this.parseWindowSpecification();
        const closing = this.peek();
        this.expectSymbol(')');
        displayName = this.sourceSql.slice(start, modifierStart) + this.sourceSql.slice(modifierEnd, closing.position + 1);
      } else {
        windowName = this.identifier();
        specification = { partitionBy: [], orderBy: [] };
        displayName = (this.sourceSql.slice(start, modifierStart) + this.sourceSql.slice(modifierEnd, this.peek().position)).trim();
      }
      const functionName = ['dense_rank', 'percent_rank', 'first_value', 'last_value'].includes(name.toLowerCase())
        ? name.toLowerCase() : normalizedName;
      return {
        kind: 'windowFunction',
        name: functionName,
        arguments: args,
        ...(parameters === undefined ? {} : { parameters }),
        ...specification,
        ...(windowName === undefined ? {} : { windowName }),
        ...(nullTreatment === undefined || !/^(?:first|last)_value$/.test(functionName) ? {} : { nullTreatment }),
        ...(functionName === name ? {} : { originalName: name }),
        displayName,
      };
    }
    if (name === 'caseWithExpression' || aliasTarget === 'caseWithExpression') return caseWithOperand(args);
    if (name === '_CAST') return { kind: 'function', name: 'cast', arguments: args, displayName: name };
    if (aliasTarget !== undefined) {
      return { kind: 'function', name: normalizedName, arguments: args, displayName: name, originalName: aliasTarget,
        ...(parameters === undefined ? {} : { parameters }) };
    }
    return { kind: 'function', name: normalizedName, arguments: args,
      ...(normalizedName === name.toLowerCase() ? {} : { displayName: name }),
      ...(normalizedName.startsWith('windowfunnel') || /^sequence(?:match|count)/.test(normalizedName) ||
        registeredAggregate(normalizedName) !== undefined ? { originalName: name } :
        name === normalizedName && !/^(?:groupconcat|retention|groupbitmap|bitmap|subbitmap|simplelinearregression|timeseries|argand(?:min|max)|avgweighted|quantiles?(?:tdigest|timing|deterministic|dd)(?:weighted)?)/.test(normalizedName) ? {} : { originalName: name }),
      ...(/^formatrow/i.test(normalizedName) ? { argumentNames: args.map((argument) => expressionColumnName(argument)) } : {}),
      ...(normalizedName === 'tuple' ? namedElements(args) : {}),
      ...(parameters === undefined ? {} : { parameters }) };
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
    return { unit, start, end };
  }

  private parseWindowSpecification(): WindowSpecification {
    const first = this.peek();
    const base = first.kind === 'quotedIdentifier' || first.kind === 'word' &&
      !['PARTITION', 'ORDER', 'ROWS', 'RANGE', 'GROUPS'].includes(first.text.toUpperCase()) ? this.identifier() : undefined;
    const partitionBy: Expression[] = [];
    if (this.consumeWord('PARTITION')) {
      this.expectWord('BY');
      partitionBy.push(this.expression());
      while (this.consumeSymbol(',')) partitionBy.push(this.expression());
    }
    const orderBy: OrderItem[] = [];
    if (this.consumeWord('ORDER')) {
      this.expectWord('BY');
      orderBy.push(this.orderItem('window'));
      while (this.consumeSymbol(',')) orderBy.push(this.orderItem('window'));
    }
    const frame = this.parseWindowFrame();
    return {
      ...(base === undefined ? {} : { base }),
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
      const unitName = this.identifier();
      const part = datePart(unitName);
      const unit = part === undefined ? undefined : windowIntervalUnit(part);
      if (unit === undefined) throw this.error(`Unsupported RANGE interval unit ${unitName}`);
      if (this.consumeWord('PRECEDING')) return { kind: 'interval', offset, unit, direction: 'PRECEDING' };
      this.expectWord('FOLLOWING');
      return { kind: 'interval', offset, unit, direction: 'FOLLOWING' };
    }
    const expression = this.expression();
    const direction = this.consumeWord('PRECEDING') ? 'PRECEDING' : 'FOLLOWING';
    if (direction === 'FOLLOWING') this.expectWord('FOLLOWING');
    if (expression.kind === 'literal' && typeof expression.value === 'number' && expression.numericText === undefined) {
      return { kind: 'offset', offset: expression.value, direction };
    }
    return { kind: 'offset', offset: 0, expression, direction };
  }

  private dataType(pinVersionedAggregates = false): DataType {
    const spelling = this.peek();
    const typeName = this.typeName();
    if (typeName === 'JSON') {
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
      checkTypeArgumentCount(typeName, this.typeArgumentCount());
      if (this.consumeSymbol(')')) return 'Decimal(10, 0)';
      const precision = this.typeNumber(typeName, 0);
      const scale = this.consumeSymbol(',') ? this.typeNumber(typeName, 1) : 0;
      this.expectSymbol(')');
      const type = decimalTypeForPrecision(precision, scale);
      if (type === undefined) {
        throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', 'Wrong precision or scale: the precision must be between 1 and 153, and the scale from 0 to the precision');
      }
      return type as DataType;
    }
    if (this.consumeSymbol('(')) {
      const count = this.typeArgumentCount();
      checkTypeArgumentCount(typeName, count);
      if (count === 0 && isDataType(typeName) && !/^(?:Enum\d*|Variant|Tuple)$/.test(typeName)) {
        this.expectSymbol(')');
        return typeName === 'DateTime64' ? 'DateTime64(3)' : typeName === 'Time64' ? 'Time64(3)' : typeName;
      }
      if (typeName === 'Enum' || typeName === 'Enum8' || typeName === 'Enum16') {
        const values: EnumValueDefinition[] = [];
        if (count === 0) throw new ClickHouseError('EMPTY_DATA_PASSED', 'Enum data type cannot be empty');
        const wrongElement = (): ClickHouseError => new ClickHouseError('UNEXPECTED_AST_STRUCTURE', 'Elements of Enum data type must be of form: ' +
          "'name' = number or 'name', where name is string literal and number is an integer");
        while (true) {
          if (this.peek().kind !== 'string') throw wrongElement();
          const name = this.stringLiteral();
          if (this.consumeOperator('=')) {
            const sign = this.consumeOperator('-') ? -1 : this.consumeOperator('+') ? 1 : 1;
            const token = this.peek();
            if (token.kind !== 'number' || !/^\d+$/.test(token.text)) throw wrongElement();
            this.position += 1;
            values.push({ name, value: sign * Number(token.text) });
          } else values.push({ name, value: values.length === 0 ? 1 : values.at(-1)!.value + 1 });
          if (!this.consumeSymbol(',')) break;
          if (this.peek().kind === 'symbol' && this.peek().text === ')') break;
        }
        this.expectSymbol(')');
        const enumType = typeName !== 'Enum' ? typeName : values.some(({ value }) => value < -128 || value > 127) ? 'Enum16' : 'Enum8';
        checkEnumRange(enumType as EnumTypeName, values);
        try {
          return enumDataType(enumType as EnumTypeName, values);
        } catch (error) {
          throw error instanceof ClickHouseError ? error : this.error(error instanceof Error ? error.message : String(error));
        }
      }
      if (typeName === 'FixedString') {
        const length = this.typeNumber(typeName, 0);
        this.expectSymbol(')');
        return checkedDataType(typeName, `${typeName}(${length})`);
      }
      if (/^Decimal(32|64|128|256|512)$/.test(typeName)) {
        const scale = this.typeNumber(typeName, 0);
        this.expectSymbol(')');
        const precision = ({ Decimal32: 9, Decimal64: 18, Decimal128: 38, Decimal256: 76, Decimal512: 153 } as Record<string, number>)[typeName]!;
        return checkedDecimalType(decimalTypeForPrecision(precision, scale));
      }
      if (typeName === 'Nullable' || typeName === 'LowCardinality' || typeName === 'Array') {
        const nestedType = this.dataType(pinVersionedAggregates);
        this.expectSymbol(')');
        return checkedDataType(typeName, `${typeName}(${nestedType})`, nestedType);
      }
      if (typeName === 'Dynamic') {
        // The number of types that get columns of their own is a matter of storage, which works in another way here.
        const argument = this.identifier();
        if (!this.consumeOperator('=')) throw this.error('Expected "="');
        const maximum = this.numberLiteral();
        this.expectSymbol(')');
        if (argument.toLowerCase() !== 'max_types') {
          throw new ClickHouseError('UNEXPECTED_AST_STRUCTURE', `Unexpected identifier: ${argument}. Dynamic data type argument should be in a form 'max_types=N'`);
        }
        if (!Number.isInteger(maximum) || maximum > 254) {
          throw new ClickHouseError('UNEXPECTED_AST_STRUCTURE', "'max_types' argument for Dynamic type should be a positive integer between 0 and 254");
        }
        return typeName;
      }
      if (typeName === 'Map') {
        const keyType = this.dataType(pinVersionedAggregates);
        this.expectSymbol(',');
        const valueType = this.dataType(pinVersionedAggregates);
        this.expectSymbol(')');
        try {
          return mapDataType(keyType, valueType);
        } catch {
          throw new ClickHouseError('BAD_ARGUMENTS', `Map cannot have a key of type ${keyType}`);
        }
      }
      if (typeName === 'Variant') {
        const variants: DataType[] = [];
        if (count > 0) do { variants.push(this.dataType(pinVersionedAggregates)); } while (this.consumeSymbol(','));
        this.expectSymbol(')');
        checkVariantTypes(variants);
        try {
          return variantDataType(variants);
        } catch (error) {
          throw error instanceof ClickHouseError ? error : this.error(error instanceof Error ? error.message : String(error));
        }
      }
      if (typeName === 'Tuple' || typeName === 'Nested') {
        const fields: { name?: string; type: DataType }[] = [];
        if (this.consumeSymbol(')')) return 'Tuple()' as DataType;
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
        checkTupleNames(fields.map((field) => field.name));
        try {
          return typeName === 'Nested' ? `Array(${tupleDataType(fields)})` as DataType : tupleDataType(fields);
        } catch (error) {
          throw error instanceof ClickHouseError ? error : this.error(error instanceof Error ? error.message : String(error));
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
          throw error instanceof ClickHouseError ? error : this.error(error instanceof Error ? error.message : String(error));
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
          if (registeredAggregate(functionName.toLowerCase()) !== undefined || /^(?:(?:grouparrayinsertat|groupconcat|argand(?:min|max)|timeseries[a-z]+togrid)(?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)*)$/.test(normalizeAggregateFunctionAlias(functionName))) {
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
          throw error instanceof ClickHouseError ? error : this.error(error instanceof Error ? error.message : String(error));
        }
      }
      if (typeName === 'Time64') {
        const precision = this.typeNumber(typeName, 0);
        this.expectSymbol(')');
        return checkedDataType(typeName, `Time64(${precision})`);
      }
      if (typeName === 'DateTime64') {
        const precision = this.typeNumber(typeName, 0);
        if (!Number.isSafeInteger(precision) || precision < 0 || precision > 9) {
          throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Scale ${precision} is not supported for DateTime64. It must be from 0 to 9`);
        }
        const timezone = this.consumeSymbol(',') ? this.stringLiteral() : '';
        this.expectSymbol(')');
        return checkedDataType(typeName, timezone === '' ? `DateTime64(${precision})` : `DateTime64(${precision}, '${timezone}')`);
      }
      if (typeName !== 'DateTime') {
        if (isDataType(typeName)) {
          throw new ClickHouseError('DATA_TYPE_CANNOT_HAVE_ARGUMENTS', `Data type ${typeName} cannot have arguments`);
        }
        throw this.unknownType(typeName);
      }
      const timezone = this.stringLiteral();
      this.expectSymbol(')');
      return timezone === '' ? typeName : checkedDataType(typeName, `${typeName}('${timezone}')`);
    }
    if (typeName === 'Time64') return 'Time64(3)';
    if (typeName === 'Tuple') return 'Tuple()' as DataType;
    if (!isDataType(typeName)) {
      if (/^(?:Array|Map|Nullable|LowCardinality|FixedString|Variant|Nested|Decimal\d+|Enum\d*|(?:Simple)?AggregateFunction)$/.test(typeName)) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Data type ${typeName} needs arguments`);
      }
      throw this.unknownType(spelling.text);
    }
    if (typeName === 'DateTime64') return 'DateTime64(3)';
    return typeName;
  }

  /** Counts the arguments of a type up to its closing parenthesis. */
  private typeArgumentCount(): number {
    let depth = 0;
    let commas = 0;
    for (let index = this.position; index < this.tokens.length; index += 1) {
      const { kind, text } = this.tokens[index]!;
      if (kind !== 'symbol') continue;
      if (text === '(') depth += 1;
      else if (text === ')' && depth-- === 0) return index === this.position ? 0 : commas + 1;
      else if (text === ',' && depth === 0) commas += 1;
    }
    throw this.error('Unmatched parentheses');
  }

  private typeNumber(name: string, index: number): number {
    if (this.peek().kind !== 'number') throw wrongTypeArgument(name, index);
    return this.numberLiteral();
  }

  private unknownType(name: string): Error {
    return new ClickHouseError('UNKNOWN_TYPE', `Unknown data type family: ${name}`);
  }

  /** Reads the name of a type, which can have several words, and resolves the names of other databases. */
  private typeName(): string {
    if (this.peek().kind === 'quotedIdentifier') return this.identifier();
    const words: string[] = [];
    while (words.length < LONGEST_TYPE_NAME && this.wordAt(words.length) !== undefined) {
      words.push(this.tokens[this.position + words.length]!.text);
    }
    if (words.length === 0) return this.identifier();
    let { family, length } = typeFamily(words);
    this.position += length;
    if (family === 'DateTime32') return 'DateTime';
    if (family === 'DateTime' && this.matchSymbol('(') && this.tokens[this.position + 1]?.kind === 'number') return 'DateTime64';
    if (ignoresLength(family) && this.matchSymbol('(') && this.tokens[this.position + 1]?.kind === 'number') {
      this.position += 1;
      this.numberLiteral();
      if (this.consumeSymbol(',')) this.numberLiteral();
      this.expectSymbol(')');
      if (this.consumeWord('UNSIGNED')) family = unsignedFamily(family) ?? family;
      else this.consumeWord('SIGNED');
    }
    return family;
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
      const typeStart = this.peek().position;
      const dataType = this.dataType();
      const text = this.sourceSql.slice(typeStart, this.tokens[this.position - 1]!.end);
      if (!this.consumeSymbol('}')) {
        this.position = start;
        return undefined;
      }
      return { kind: 'queryParameter', name, dataType, typeText: text };
    } catch (error) {
      if (error instanceof ClickHouseError && error.errorName === 'UNKNOWN_TYPE') throw error;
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
      for (const action of ['DROP', 'RESTART', 'RESTORE']) {
        if (!this.consumeWord(action)) continue;
        this.expectWord('REPLICA');
        return `SYSTEM ${action} REPLICA`;
      }
      if (this.consumeWord('VIEWS')) return 'SYSTEM VIEWS';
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
      privilege === 'SYSTEM RELOAD DICTIONARY' || privilege === 'SYSTEM SYNC REPLICA' || privilege === 'SYSTEM VIEWS' ||
      privilege === 'SYSTEM DROP REPLICA' || privilege === 'SYSTEM RESTART REPLICA' || privilege === 'SYSTEM RESTORE REPLICA' || privilege === 'SYSTEM' ||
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
      throw this.error('Expected an identifier');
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
    const end = this.peek();
    if (this.consumeSymbol(';')) {
      while (this.consumeSymbol(';'));
      if (!this.isEof()) throw multiStatementError(this.sourceSql, end.position);
    }
    if (!this.isEof()) {
      throw this.error('Unexpected token');
    }
  }

  isEof(): boolean {
    return this.peek().kind === 'eof';
  }

  peek(): Token {
    return this.tokens[this.position] ?? this.tokens[this.tokens.length - 1]!;
  }

  error(message: string): Error {
    return syntaxError(this.sourceSql, this.tokens, this.peek(), message);
  }
}

/** Priorities of the operators, in the order of ClickHouse's own table. */
const PRECEDENCE = {
  conditional: 2, or: 3, and: 4, not: 5, is: 6, between: 7, comparison: 9, concat: 10, additive: 11, multiplicative: 12,
} as const;

const MATCH_OPERATORS: Readonly<Record<string, string>> = {
  '<=>': 'isNotDistinctFrom', '~': 'match', '!~': 'notMatch', '~*': 'matchCaseInsensitive', '!~*': 'notMatchCaseInsensitive',
};

/** Functions that ClickHouse always prints with one spelling. */
const PRINTED_AS: Readonly<Record<string, string>> = {
  ltrim: 'trimLeft', rtrim: 'trimRight', trim: 'trimBoth', substring: 'substring', position: 'position',
};

function operatorPrecedence(operator: string): number {
  switch (operator) {
    case '=': case '==': case '!=': case '<>': case '<': case '<=': case '>': case '>=': return PRECEDENCE.comparison;
    case '+': case '-': return PRECEDENCE.additive;
    case '*': case '/': case '%': return PRECEDENCE.multiplicative;
    default: return -1;
  }
}

/** The number in a LIMIT or OFFSET clause, or undefined if it has to be computed. */
function rowCount(expression: Expression): number | undefined {
  return expression.kind === 'literal' && expression.dataType === undefined && typeof expression.value === 'number' &&
    Number.isSafeInteger(expression.value) && expression.value >= 0 ? expression.value : undefined;
}

function functionCall(name: string, args: readonly Expression[]): Expression {
  const lowerCase = name.toLowerCase();
  return { kind: 'function', name: lowerCase, arguments: args, ...(lowerCase === name ? {} : { originalName: name }) };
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

/** Decimal text of a floating-point literal, or undefined for an integer. */
function floatText(text: string): string | undefined {
  const plain = text.replaceAll('_', '');
  if (/^0[xXbB]/.test(plain)) return /[.pP]/.test(plain) ? String(radixFloat(plain)).replace('e+', 'e') : undefined;
  return /[.eE]/.test(plain) ? plain : undefined;
}

/** Value of a binary or hexadecimal literal with a point or an exponent, such as 0x1.8p1. */
function radixFloat(text: string): number {
  const radix = /^0[xX]/.test(text) ? 16 : 2;
  const [mantissa = '', exponent = '0'] = text.slice(2).split(/[pP]/);
  const [whole = '', fraction = ''] = mantissa.split('.');
  const digits = Number(BigInt(`${text.slice(0, 2)}${whole}${fraction}` || '0'));
  return digits * radix ** -fraction.length * 2 ** Number(exponent || '0');
}

function finalError({ tableFunction }: { readonly tableFunction?: SelectTableFunction }): ClickHouseError {
  if (tableFunction === undefined) return new ClickHouseError('UNSUPPORTED_METHOD', 'Table expression modifiers FINAL are not supported for subquery.');
  return 'kind' in tableFunction ? new ClickHouseError('NOT_IMPLEMENTED', 'FINAL is not supported for this table function')
    : new ClickHouseError('ILLEGAL_FINAL', "Storage SystemNumbers doesn't support FINAL.");
}

function parseNumber(text: string): number | bigint {
  const float = floatText(text);
  if (float !== undefined) {
    const value = Number(float);
    if (!Number.isFinite(value)) throw new ClickHouseError('SYNTAX_ERROR', `Syntax error: number ${text} is outside the supported range`);
    return value;
  }
  const integer = BigInt(text.replaceAll('_', '').replace(/^0+(?=\d+$)/, ''));
  if (integer > (1n << 64n) - 1n) return Number(integer);
  return integer <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(integer) : integer;
}

/** caseWithExpression(value, when, then, …, otherwise) is another way to write CASE value WHEN … END. */
function caseWithOperand(args: readonly Expression[]): Expression {
  if (args.length < 4 || args.length % 2 !== 0) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      'Function caseWithExpression expects an even number of arguments: (expr, when1, then1, ..., else)');
  }
  const branches = [];
  for (let index = 1; index < args.length - 1; index += 2) branches.push({ condition: args[index]!, result: args[index + 1]! });
  return { kind: 'case', operand: args[0]!, branches, elseExpression: args.at(-1)!, displayName: 'caseWithExpression' };
}
