import type { Statement } from './ast.js';
import type { ExplainColumn } from './explain.js';
import { formatAddressValue, isAddressDataType } from '../storage/address-types.js';
import { decimalTypeInfo, formatDecimalText } from '../storage/decimal.js';
import {
  arrayElementDataType, baseDataType, dateTime64PrecisionOf, isArrayDataType, isLowCardinalityDataType,
  isMapDataType, isNullableDataType, isTupleDataType, lowCardinalityElementDataType, mapKeyValueDataTypes,
  tupleFields, type DataType,
} from '../storage/types.js';
import { redactExplainSecrets } from './explain-ast.js';
import { resolveExplainAstParameters, type ExplainAstParameters } from './explain-ast-parameters.js';
import { expandExplainAstFunctions } from './explain-ast-functions.js';
import { applySyntaxPasses, expandGroupByAll, isConstantSyntaxExpression, QUERY_TREE_PASS_COUNT } from './explain-syntax-passes.js';
import { parseExplainSql } from './explain-materialized.js';
import type { SettingValue } from './settings-catalog.js';

type Node = Record<string, unknown>;
type SyntaxStatement = Extract<Statement, { readonly kind: 'explainSyntax' }>;

interface SyntaxAnalysis {
  readonly columns: (sql: string) => Promise<readonly ExplainColumn[]>;
  readonly functions: ReadonlyMap<string, { readonly sql: string }>;
  readonly isAggregate: (name: string) => boolean;
  readonly constantInteger: (sql: string, columnTypes: ReadonlyMap<string, DataType>) => bigint | undefined;
  readonly validateScalar: (sql: string, withSql: string) => Promise<DataType | undefined>;
  readonly database: string;
  readonly unionDefaultMode?: string;
  readonly settings: ReadonlyMap<string, SettingValue>;
}

export function parseExplainSyntaxHeader(sql: string): SyntaxStatement | undefined {
  let position = 0;
  const skip = (): void => {
    for (;;) {
      const space = /^(?:\s+|--[^\r\n]*(?:\r?\n|$)|#[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)/.exec(sql.slice(position));
      if (space === null) return;
      position += space[0].length;
    }
  };
  const word = (): string | undefined => {
    skip();
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(position));
    if (match === null) return undefined;
    position += match[0].length;
    return match[0];
  };
  if (word()?.toUpperCase() !== 'EXPLAIN' || word()?.toUpperCase() !== 'SYNTAX') return undefined;
  const settings = new Map<string, number>();
  const supported = ['single_record', 'run_query_tree_passes', 'oneline', 'query_tree_passes'];
  for (;;) {
    const start = position;
    const name = word();
    if (name === undefined) { position = start; break; }
    skip();
    if (sql[position] !== '=') { position = start; break; }
    position += 1;
    skip();
    if (!supported.includes(name)) {
      throw new Error('Unknown setting "' + name + '" for EXPLAIN SYNTAX query. Supported settings: ' + supported.join(', '));
    }
    const value = /^(?:[-+]?\d+\.\d+|[-+]?\d+|true\b|false\b|'[^']*')/i.exec(sql.slice(position))?.[0];
    if (value === undefined || !/^\d+$/.test(value)) throw new Error('Invalid value for setting ' + name);
    const number = Number(value);
    if (!Number.isSafeInteger(number) || name !== 'query_tree_passes' && number > 1) {
      throw new Error('Invalid value for setting ' + name);
    }
    settings.set(name, number);
    position += value.length;
    skip();
    if (sql[position] !== ',') {
      const next = position;
      const nextWord = word();
      skip();
      const unseparated = nextWord !== undefined && sql[position] === '=';
      position = next;
      if (unseparated) throw new Error('EXPLAIN SYNTAX settings must be separated by commas');
      break;
    }
    position += 1;
    const next = position;
    const nextName = word();
    skip();
    if (nextName === undefined || sql[position] !== '=') throw new Error('Expected an EXPLAIN SYNTAX setting after comma');
    position = next;
  }
  skip();
  const querySql = sql.slice(position).trim();
  if (querySql === '') throw new Error('EXPLAIN SYNTAX requires a query');
  return {
    kind: 'explainSyntax', querySql, oneline: settings.get('oneline') === 1,
    runQueryTreePasses: settings.get('run_query_tree_passes') === 1,
    ...(settings.has('query_tree_passes') ? { queryTreePasses: settings.get('query_tree_passes')! } : {}),
    ...(settings.has('single_record') ? { singleRecord: settings.get('single_record') === 1 } : {}),
  };
}

function isNode(value: unknown): value is Node {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nodes(value: unknown): Node[] {
  return Array.isArray(value) ? value.filter(isNode) : [];
}

function spaces(indent: number): string {
  return ' '.repeat(indent);
}

function identifier(name: string, force = false): string {
  if (!force && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name;
  const tick = String.fromCharCode(96);
  return tick + name.replaceAll('\\', '\\\\').replaceAll(tick, tick + tick) + tick;
}

function nameParts(node: Node): string {
  const parts = Array.isArray(node.name_parts) ? node.name_parts.filter((part): part is string => typeof part === 'string') : [];
  if (parts.length > 0) return parts.map((part) => identifier(part)).join('.');
  const name = String(node.name ?? '');
  return (typeof node.database === 'string' ? identifier(node.database) + '.' : '') + identifier(name);
}

function integerType(value: bigint): string {
  if (value >= 0n) {
    for (const bits of [8, 16, 32, 64, 128, 256]) if (value < 1n << BigInt(bits)) return 'UInt' + bits;
  } else {
    for (const bits of [8, 16, 32, 64, 128, 256]) if (value >= -(1n << BigInt(bits - 1))) return 'Int' + bits;
  }
  return 'Int256';
}

function commonLiteralType(types: readonly string[]): string {
  const nullable = types.some((type) => type === 'Nothing' || type.startsWith('Nullable('));
  const values = [...new Set(types.map((type) => type.startsWith('Nullable(') ? type.slice(9, -1) : type)
    .filter((type) => type !== 'Nothing'))];
  let result = values[0] ?? 'Nothing';
  if (values.length > 1 && values.every((type) => /^(?:U?Int\d+|Float\d+)$/.test(type))) {
    if (values.some((type) => type.startsWith('Float'))) result = 'Float64';
    else {
      const signed = Math.max(0, ...values.filter((type) => type.startsWith('Int')).map((type) => Number(type.slice(3))));
      const unsigned = Math.max(0, ...values.filter((type) => type.startsWith('UInt')).map((type) => Number(type.slice(4))));
      const bits = [8, 16, 32, 64, 128, 256].find((size) => size >= signed && (signed === 0 ? size >= unsigned : size > unsigned)) ?? 256;
      result = (signed === 0 ? 'UInt' : 'Int') + bits;
    }
  }
  return nullable && result !== 'Nothing' ? 'Nullable(' + result + ')' : nullable ? 'Nullable(Nothing)' : result;
}

function literalType(node: Node): string {
  switch (node.value_type) {
    case 'Null': return 'Nothing';
    case 'Bool': return 'Bool';
    case 'String': return 'String';
    case 'Float64': return 'Float64';
    case 'UInt64': case 'Int64': return integerType(BigInt(String(node.value)));
    case 'Array': return 'Array(' + commonLiteralType(nodes(node.value).map(literalType)) + ')';
    case 'Tuple': return 'Tuple(' + nodes(node.value).map((item) => {
      const type = literalType(item);
      return type === 'Nothing' ? 'Nullable(Nothing)' : type;
    }).join(', ') + ')';
    default: return String(node.value_type ?? 'Nothing');
  }
}

type Parser = typeof import('@clickhouse/parser');

class SyntaxFormatter {
  constructor(private readonly parser: Parser, private readonly parameters: ExplainAstParameters) {}

  private string(value: string): string {
    return "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\b', '\\b')
      .replaceAll('\t', '\\t').replaceAll('\n', '\\n').replaceAll('\r', '\\r')
      .replaceAll('\f', '\\f').replaceAll('\0', '\\0') + "'";
  }

  settings(changes: Node): string {
    return Object.entries(changes).map(([name, value]) => {
      const text = typeof value === 'string' && !/^-?\d+(?:\.\d+)?$/.test(value) ? this.string(value) : String(value);
      return identifier(name) + ' = ' + text;
    }).join(', ');
  }

  private rawLiteral(node: Node): string {
    if (node.value_type === 'String') return this.string(String(node.value));
    if (node.value_type === 'Array' || node.value_type === 'Tuple') {
      const values = nodes(node.value).map((item) => this.rawLiteral(item)).join(', ');
      return node.value_type === 'Array' ? '[' + values + ']' : '(' + values + ')';
    }
    return this.parser.formatLiteral(node as Parameters<Parser['formatLiteral']>[0]);
  }

  private literal(node: Node, nested: boolean): string {
    const type = literalType(node);
    let normalized = node;
    if (node.value_type === 'Array' && type === 'Array(Float64)') {
      const value = nodes(node.value).map((item) =>
        item.value_type === 'UInt64' || item.value_type === 'Int64'
          ? { value_type: 'Float64', value: Number(item.value) } : item);
      normalized = { ...node, value };
    }
    const raw = this.rawLiteral(normalized);
    if (nested) return raw;
    if (node.value_type === 'Null') return "_CAST(NULL, 'Nullable(Nothing)')";
    if (node.value_type === 'Array' || node.value_type === 'Tuple') {
      return '_CAST(' + raw + ', ' + this.string(type) + ')';
    }
    return raw;
  }

  private parameter(node: Node): string {
    const name = String(node.name);
    const type = String(node.param_type);
    const input = this.parameters.values.get(name);
    if (input === undefined) throw new Error("Substitution '" + name + "' is not set");
    const parsed = this.parameters.parse(name, type, input);
    if (type === 'String') return this.string(String(parsed.value));
    return '_CAST(' + this.parameterValue(parsed.type, parsed.value, false).sql + ', ' + this.string(type) + ')';
  }

  private parameterValue(type: DataType, value: unknown, nested: boolean): { sql: string; literal: boolean } {
    if (value === null) return { sql: 'NULL', literal: true };
    if (isLowCardinalityDataType(type)) return this.parameterValue(lowCardinalityElementDataType(type), value, nested);
    if (isNullableDataType(type)) return this.parameterValue(type.slice(9, -1) as DataType, value, nested);
    const sequence = (items: readonly { sql: string; literal: boolean }[], tuple: boolean): { sql: string; literal: boolean } => {
      const literal = items.every((item) => item.literal);
      const body = items.map((item) => item.sql).join(', ');
      return { sql: literal ? (tuple ? '(' + body + ')' : '[' + body + ']') :
        (tuple ? 'tuple(' : 'array(') + body + ')', literal };
    };
    if (isArrayDataType(type) && Array.isArray(value)) {
      const element = arrayElementDataType(type);
      return sequence(value.map((item) => this.parameterValue(element, item, true)), false);
    }
    if (isTupleDataType(type) && Array.isArray(value)) {
      const fields = tupleFields(type);
      return sequence(value.map((item, index) => this.parameterValue(fields[index]!.type, item, true)), true);
    }
    if (isMapDataType(type) && Array.isArray(value)) {
      const [key, item] = mapKeyValueDataTypes(type);
      return sequence(value.map((entry: unknown) => {
        if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Invalid map parameter');
        return sequence([this.parameterValue(key, entry[0], true), this.parameterValue(item, entry[1], true)], true);
      }), false);
    }
    const decimal = decimalTypeInfo(type);
    const precision = dateTime64PrecisionOf(type);
    if (typeof value === 'bigint' && (decimal !== undefined || precision !== undefined)) {
      const scale = decimal?.scale ?? precision!;
      const digits = decimal?.precision ?? 18;
      const sql = '_CAST(' + this.string(formatDecimalText(value, scale)) + ', ' +
        this.string('Decimal(' + digits + ', ' + scale + ')') + ')';
      return { sql, literal: false };
    }
    const base = baseDataType(type);
    if (isAddressDataType(base)) return { sql: this.string(formatAddressValue(base, value)), literal: true };
    if (value instanceof Uint8Array) return { sql: this.string(Buffer.from(value).toString('utf8')), literal: true };
    if (typeof value === 'string') return { sql: this.string(value), literal: true };
    if (base === 'Bool') return { sql: nested ? (value ? '1' : '0') : this.string(value ? 'true' : 'false'), literal: true };
    if (typeof value === 'number' && /^Float/.test(base)) {
      const text = Number.isNaN(value) ? 'nan' : value === Infinity ? 'inf' : value === -Infinity ? '-inf' :
        Object.is(value, -0) ? '-0.' : String(value).replace('e+', 'e');
      return { sql: /[.e]|^(?:nan|[-+]?inf)$/.test(text) ? text : text + '.', literal: true };
    }
    if (typeof value === 'bigint' || typeof value === 'number') return { sql: String(value), literal: true };
    throw new Error('Unsupported EXPLAIN SYNTAX parameter type ' + type);
  }

  expression(node: Node, indent: number, nested = false, omitAlias = false, sourceName = false): string {
    let result: string;
    switch (node.type) {
      case 'Literal':
        result = this.literal(node, nested || sourceName || node.explainRawLiteral === true);
        break;
      case 'Identifier': case 'TableIdentifier':
        result = nameParts(node);
        break;
      case 'QueryParameter':
        result = this.parameter(node);
        break;
      case 'Function': {
        const args = nodes(node.arguments);
        if (node.name === 'array' && node.is_operator === true && args.length === 0) {
          result = sourceName ? '[]' : "_CAST([], 'Array(Nothing)')";
          break;
        }
        const name = identifier(String(node.name));
        const parameters = nodes(node.parameters);
        const prefix = parameters.length === 0 ? '' :
          '(' + parameters.map((arg) => this.expression(arg, indent)).join(', ') + ')';
        const membership = ['in', 'notIn', 'globalIn', 'globalNotIn', 'nullIn', 'notNullIn',
          'globalNullIn', 'globalNotNullIn'].includes(String(node.name));
        result = name + prefix + '(' + args.map((arg, index) =>
          this.expression(arg, indent, membership && index === 1 && arg.value_type === 'Tuple', false, sourceName)).join(', ') + ')';
        if (typeof node.nulls_action === 'string') result += ' ' + node.nulls_action;
        if (isNode(node.window_definition)) result += ' OVER (' + this.window(node.window_definition, indent) + ')';
        else if (typeof node.window_name === 'string') result += ' OVER ' + identifier(node.window_name);
        break;
      }
      case 'Subquery': {
        if (!isNode(node.query)) throw new Error('Invalid subquery');
        result = '(\n' + this.query(node.query, indent + 4) + '\n' + spaces(indent) + ')';
        break;
      }
      case 'Asterisk': case 'QualifiedAsterisk': {
        result = node.type === 'Asterisk' ? '*' :
          this.parser.formatQualifiedAsterisk({ ...node, transformers: undefined } as unknown as Parameters<Parser['formatQualifiedAsterisk']>[0], spaces(indent));
        for (const transformer of nodes(node.transformers)) {
          if (transformer.type === 'ColumnsExceptTransformer') {
            const columns = nodes(transformer.columns).map((column) => this.expression(column, indent));
            result += ' EXCEPT ' + (columns.length === 1 ? columns[0] : '(' + columns.join(', ') + ')');
          } else if (transformer.type === 'ColumnsReplaceTransformer') {
            const columns = nodes(transformer.replacements).map((replacement) =>
              this.expression({ ...(isNode(replacement.expression) ? replacement.expression : {}),
                alias: replacement.name }, indent));
            result += ' REPLACE (' + columns.join(', ') + ')';
          } else {
            result += ' ' + this.parser.formatNode(transformer as Parameters<Parser['formatNode']>[0], spaces(indent));
          }
        }
        break;
      }
      default:
        result = this.parser.formatNode(node as Parameters<Parser['formatNode']>[0], spaces(indent));
    }
    if (!omitAlias && typeof node.alias === 'string') {
      result += ' AS ' + identifier(node.alias, node.explainQuotedAlias === true);
    }
    return result;
  }

  private list(items: readonly Node[], indent: number): string {
    return items.map((item) => this.expression(item, indent)).join(',\n' + spaces(indent));
  }

  private table(expression: Node, indent: number): string {
    const tableName = isNode(expression.database_and_table_name) ? expression.database_and_table_name : undefined;
    const fn = isNode(expression.table_function) ? expression.table_function : undefined;
    const subquery = isNode(expression.subquery) ? expression.subquery : undefined;
    let result: string;
    if (tableName !== undefined) result = this.expression(tableName, indent);
    else if (fn !== undefined) result = this.expression(fn, indent);
    else if (subquery !== undefined && isNode(subquery.query)) {
      result = '(\n' + this.query(subquery.query, indent + 4) + '\n' + spaces(indent) + ')';
    } else return this.parser.formatNode(expression as Parameters<Parser['formatNode']>[0], spaces(indent));
    const alias = typeof expression.alias === 'string' ? expression.alias :
      subquery !== undefined && typeof subquery.alias === 'string' ? subquery.alias : undefined;
    if (alias !== undefined) result += ' AS ' + identifier(alias);
    return result;
  }

  private from(from: Node | undefined, indent: number, implicit: boolean): string[] {
    const prefix = spaces(indent);
    if (from === undefined) return implicit ? [prefix + 'FROM system.one'] : [];
    const sources = nodes(from.children);
    if (sources.length === 0) return [];
    const first = sources[0]!;
    const table = isNode(first.table_expression) ? this.table(first.table_expression, indent) : '';
    const firstExpression = isNode(first.table_expression) ? first.table_expression : {};
    const lines = table.startsWith('(\n') || firstExpression.explainMultilineSource === true
      ? [prefix + 'FROM', prefix + table] : [prefix + 'FROM ' + table];
    for (const source of sources.slice(1)) {
      if (isNode(source.array_join)) {
        const join = source.array_join;
        const kind = typeof join.kind === 'string' && join.kind !== 'INNER' ? join.kind + ' ' : '';
        lines.push(prefix + kind + 'ARRAY JOIN ' + nodes(join.expressions)
          .map((item) => this.expression(item, indent)).join(', '));
        continue;
      }
      const expression = isNode(source.table_expression) ? this.table(source.table_expression, indent) : '';
      if (!isNode(source.table_join)) { lines[lines.length - 1] += ', ' + expression; continue; }
      const join = source.table_join;
      const kind = typeof join.kind === 'string' ? join.kind : 'INNER';
      if (kind === 'COMMA') { lines[lines.length - 1] += ', ' + expression; continue; }
      const strictness = typeof join.strictness === 'string' ? join.strictness : 'ALL';
      const global = join.locality === 'GLOBAL' ? 'GLOBAL ' : '';
      const joinName = kind === 'CROSS' ? 'CROSS JOIN ' : strictness + ' ' + kind + ' JOIN ';
      let line = prefix + global + joinName + expression;
      if (isNode(join.on)) line += ' ON ' + this.expression(join.on, indent);
      if (Array.isArray(join.using)) line += ' USING (' + nodes(join.using).map((item) => this.expression(item, indent)).join(', ') + ')';
      lines.push(line);
    }
    return lines;
  }

  private order(item: Node, indent: number): string {
    const expression = isNode(item.expression) ? this.expression(item.expression, indent) : '';
    let result = expression + ' ' + String(item.direction ?? 'ASC');
    if (isNode(item.collation)) result += ' COLLATE ' + this.expression(item.collation, indent);
    if (item.nulls_first === true) result += ' NULLS FIRST';
    if (item.nulls_first === false) result += ' NULLS LAST';
    if (item.with_fill === true) {
      result += ' WITH FILL';
      for (const [key, label] of [['fill_from', 'FROM'], ['fill_to', 'TO'], ['fill_step', 'STEP']] as const) {
        if (isNode(item[key])) result += ' ' + label + ' ' + this.expression(item[key], indent);
      }
    }
    return result;
  }

  private window(definition: Node, indent: number): string {
    const parts: string[] = [];
    if (typeof definition.parent_window_name === 'string') parts.push(identifier(definition.parent_window_name));
    const partition = nodes(definition.partition_by);
    if (partition.length > 0) parts.push('PARTITION BY ' + partition.map((item) => this.expression(item, indent)).join(', '));
    const order = nodes(definition.order_by);
    if (order.length > 0) parts.push('ORDER BY ' + order.map((item) => this.order(item, indent)).join(', '));
    const bound = (item: Node): string => {
      if (item.type === 'Current') return 'CURRENT ROW';
      const value = item.type === 'Unbounded' ? 'UNBOUNDED' :
        isNode(item.offset) ? this.expression(item.offset, indent) : '';
      return value + (item.preceding === true ? ' PRECEDING' : ' FOLLOWING');
    };
    if (typeof definition.frame_type === 'string' && isNode(definition.frame_begin) && isNode(definition.frame_end)) {
      parts.push(definition.frame_type + ' BETWEEN ' + bound(definition.frame_begin) + ' AND ' + bound(definition.frame_end));
    }
    return parts.join(' ');
  }

  sourceName(node: Node): string {
    return this.expression(node, 0, false, true, true);
  }

  private select(query: Node, indent: number, implicit: boolean): string {
    const prefix = spaces(indent);
    const inner = spaces(indent + 4);
    const lines: string[] = [];
    const withItems = nodes(query.with);
    if (withItems.length > 0) {
      const entries = withItems.map((item) => {
        if (item.type === 'WithElement' && isNode(item.subquery) && isNode(item.subquery.query)) {
          return inner + identifier(String(item.name)) + ' AS' + (item.materialized === true ? ' MATERIALIZED' : '') + '\n' + inner + '(\n' +
            this.query(item.subquery.query, indent + 8) + '\n' + inner + ')';
        }
        return inner + this.expression(item, indent + 4);
      });
      lines.push(prefix + 'WITH' + (query.recursive_with === true ? ' RECURSIVE' : ''), entries.join(',\n'));
    }
    const select = nodes(query.select);
    const heading = prefix + 'SELECT' + (query.distinct === true ? ' DISTINCT' : '');
    if (select.length === 1) lines.push(heading + ' ' + this.expression(select[0]!, indent + 4));
    else lines.push(heading, inner + this.list(select, indent + 4));
    lines.push(...this.from(isNode(query.from) ? query.from : undefined, indent, implicit));
    for (const [key, label] of [['prewhere', 'PREWHERE'], ['where', 'WHERE']] as const) {
      if (isNode(query[key])) lines.push(prefix + label + ' ' + this.expression(query[key], indent));
    }
    const group = nodes(query.group_by);
    if (query.group_by_all === true) lines.push(prefix + 'GROUP BY ALL');
    else if (query.group_by_with_grouping_sets === true) {
      const sets = group.map((set) => inner + '    (' +
        nodes(set.children).map((item) => this.expression(item, indent + 8)).join(', ') + ')');
      lines.push(prefix + 'GROUP BY', inner + 'GROUPING SETS (', sets.join(',\n') + ')');
    }
    else if (group.length === 1) lines.push(prefix + 'GROUP BY ' + this.expression(group[0]!, indent));
    else if (group.length > 1) lines.push(prefix + 'GROUP BY', inner + this.list(group, indent + 4));
    if (query.group_by_with_cube === true) lines.push(inner + 'WITH CUBE');
    if (query.group_by_with_rollup === true) lines.push(inner + 'WITH ROLLUP');
    if (query.group_by_with_totals === true) lines.push(inner + 'WITH TOTALS');
    if (isNode(query.having)) lines.push(prefix + 'HAVING ' + this.expression(query.having, indent));
    const windows = nodes(query.window);
    if (windows.length > 0) {
      const definitions = windows.map((item) => identifier(String(item.name)) + ' AS (' +
        (isNode(item.definition) ? this.window(item.definition, indent) : '') + ')');
      lines.push(prefix + 'WINDOW ' + definitions.join(', '));
    }
    if (isNode(query.qualify)) lines.push(prefix + 'QUALIFY ' + this.expression(query.qualify, indent));
    const order = nodes(query.order_by);
    if (order.length === 1) lines.push(prefix + 'ORDER BY ' + this.order(order[0]!, indent + 4));
    else if (order.length > 1) lines.push(prefix + 'ORDER BY', inner + order.map((item) => this.order(item, indent + 4)).join(',\n' + inner));
    if (isNode(query.limit_by)) {
      const limit = query.limit_by;
      const offset = isNode(limit.offset) ? this.expression(limit.offset, indent) + ', ' : '';
      const length = isNode(limit.length) ? this.expression(limit.length, indent) : '';
      const by = nodes(limit.by).map((item) => this.expression(item, indent + 4));
      if (by.length > 1) lines.push(prefix + 'LIMIT ' + offset + length + ' BY', inner + by.join(',\n' + inner));
      else lines.push(prefix + 'LIMIT ' + offset + length + ' BY ' + (by[0] ?? 'ALL'));
    }
    if (isNode(query.limit)) {
      const offset = isNode(query.offset) ? this.expression(query.offset, indent) + ', ' : '';
      lines.push(prefix + 'LIMIT ' + offset + this.expression(query.limit, indent) + (query.limit_with_ties === true ? ' WITH TIES' : ''));
    }
    if (isNode(query.settings) && isNode(query.settings.changes)) {
      const changes = this.settings(query.settings.changes);
      if (changes !== '') lines.push(prefix + 'SETTINGS ' + changes);
    }
    return lines.join('\n');
  }

  query(query: Node, indent = 0, implicit = true): string {
    if (query.type === 'SelectQuery') return this.select(query, indent, implicit);
    if (query.type === 'SelectWithUnionQuery' || query.type === 'SelectIntersectExceptQuery') {
      const selects = nodes(query.selects);
      if (selects.length === 1) return this.query(selects[0]!, indent, implicit);
      const operator = query.type === 'SelectIntersectExceptQuery' ? String(query.operator) :
        query.union_mode === 'UNION_DISTINCT' ? 'UNION DISTINCT' : 'UNION ALL';
      const prefix = spaces(indent);
      return selects.map((select) => prefix + '(\n' + this.query(select, indent + 4, implicit) + '\n' + prefix + ')')
        .join('\n' + prefix + operator + '\n');
    }
    throw new Error('Unsupported query tree ' + String(query.type));
  }
}

interface Source {
  readonly alias: string;
  readonly displayName: string;
  readonly names: ReadonlySet<string>;
  readonly columns: readonly ExplainColumn[];
  readonly using: ReadonlySet<string>;
}

async function analyzeSyntaxTree(
  root: Node, formatter: SyntaxFormatter, analysis: SyntaxAnalysis, passCount: number,
): Promise<Node> {
  let tableIndex = 0;
  const scalarSyntax = (value: unknown, scope: readonly Node[], starNames?: readonly string[]): unknown => {
    const bindings = new Map(scope.filter((item) => item.type !== 'WithElement' && typeof item.alias === 'string')
      .map((item) => [String(item.alias), item]));
    const tables = new Set(scope.filter((item) => item.type === 'WithElement').map((item) => String(item.name)));
    const visit = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(visit);
      if (!isNode(node)) return node;
      if (node.type === 'Identifier' && typeof node.name === 'string' && bindings.has(node.name)) {
        const { alias: _, ...binding } = bindings.get(node.name)!;
        return binding;
      }
      const result: Node = Object.fromEntries(Object.entries(node).map(([key, child]) => [key, visit(child)]));
      if (result.type === 'TableExpression' && isNode(result.database_and_table_name) &&
          tables.has(String(result.database_and_table_name.name))) result.explainMultilineSource = true;
      if (result.type !== 'SelectQuery') return result;
      const original = nodes(node.select);
      result.select = nodes(result.select).flatMap((item, index) => {
        const source = original[index] ?? item;
        if ((source.type === 'Asterisk' || source.type === 'QualifiedAsterisk') && starNames !== undefined) {
          return starNames.map((name) => ({ type: 'Identifier', name, alias: name }));
        }
        if (typeof source.alias === 'string' || source.type === 'Asterisk' || source.type === 'QualifiedAsterisk') return [item];
        const parts = Array.isArray(source.name_parts) ? source.name_parts : undefined;
        const alias = source.type === 'Identifier' ? String(parts?.at(-1) ?? source.name).split('.').at(-1)! : formatter.sourceName(source);
        return [{ ...item, alias, ...(source.type === 'Identifier' ? {} : { explainQuotedAlias: true }) }];
      });
      const castLimit = (item: unknown): unknown => isNode(item) && item.type === 'Literal' && item.value_type === 'UInt64'
        ? { type: 'Function', name: '_CAST', arguments: [item, { type: 'Literal', value_type: 'String', value: 'UInt64' }] } : item;
      if (result.limit !== undefined) result.limit = castLimit(result.limit);
      if (result.offset !== undefined) result.offset = castLimit(result.offset);
      return result;
    };
    return visit(value);
  };
  const prepareSets = async (value: unknown, reserveTables: boolean, scalar = true, scope: readonly Node[] = []): Promise<unknown> => {
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      for (const item of value) result.push(await prepareSets(item, reserveTables, true, scope));
      return result;
    }
    if (!isNode(value) || value.type === 'SelectWithUnionQuery' || value.type === 'WithElement') return value;
    if (value.type === 'Subquery' && isNode(value.query)) {
      const withSql = scope.length === 0 ? '' : formatter.query({ type: 'SelectQuery', with: scope,
        select: [{ type: 'Literal', value_type: 'UInt64', value: '1' }] }, 0, false).slice(0, -8);
      const sql = formatter.query(value.query, 0, false);
      const nullType = scalar ? await analysis.validateScalar(sql, withSql) : undefined;
      const select = nodes(value.query.selects)[0];
      const star = select !== undefined && nodes(select.select).some((item) => item.type === 'Asterisk' || item.type === 'QualifiedAsterisk');
      const starNames = star ? (await analysis.columns(withSql + sql)).map((column) => column.name) : undefined;
      const query = scalarSyntax(value.query, scope, starNames);
      if (nullType === undefined) return { ...value, query };
      const { alias, ...subquery } = value;
      return { type: 'Function', name: '_CAST', arguments: [{ ...subquery, query },
        { type: 'Literal', value_type: 'String', value: nullType }], ...(alias === undefined ? {} : { alias }) };
    }
    if (value.type === 'Function' && String(value.name).toLowerCase() === 'exists') {
      const args = nodes(value.arguments);
      if (args.length === 1 && args[0]?.type === 'Subquery') {
        return { ...value, arguments: [await prepareSets(args[0], reserveTables, false, scope)] };
      }
    }
    if (value.type === 'Function' && ['in', 'notin', 'globalin', 'globalnotin', 'nullin', 'notnullin',
        'globalnullin', 'globalnotnullin'].includes(String(value.name).toLowerCase())) {
      const args = nodes(value.arguments);
      const set = args[1];
      if (set?.type === 'Subquery' && isNode(set.query)) {
        const left = await prepareSets(args[0], reserveTables, true, scope);
        const saved = tableIndex;
        tableIndex = 0;
        try {
          const query = await prepare(set.query);
          return { ...value, arguments: [left, { ...set, query }, ...args.slice(2)] };
        } finally {
          tableIndex = saved + (reserveTables ? 2 : 0);
        }
      }
    }
    const result: Node = {};
    for (const [key, child] of Object.entries(value)) result[key] = await prepareSets(child, reserveTables, true, scope);
    return result;
  };
  const prepare = async (query: Node): Promise<Node> => {
    if (query.type === 'SelectWithUnionQuery' || query.type === 'SelectIntersectExceptQuery') {
      const selects = nodes(query.selects);
      const branches: Node[] = [];
      for (const select of selects) {
        if (selects.length > 1) tableIndex += 1;
        branches.push(await prepare(select));
      }
      return { ...query, selects: branches };
    }
    if (query.type !== 'SelectQuery') return query;
    const scope = nodes(query.with);
    query = { ...query, select: await prepareSets(query.select, true, true, scope) };
    const originalFrom = isNode(query.from) ? query.from : {
      type: 'TablesInSelectQuery',
      children: [{ type: 'TablesInSelectQueryElement', table_expression: {
        type: 'TableExpression', database_and_table_name: { type: 'TableIdentifier', database: 'system', name: 'one' },
      } }],
    };
    const sourceNodes = nodes(originalFrom.children);
    const sources: Source[] = [];
    const rewrittenSources: Node[] = [];
    for (const source of sourceNodes) {
      if (!isNode(source.table_expression)) { rewrittenSources.push(source); continue; }
      const expression = source.table_expression;
      const alias = '__table' + ++tableIndex;
      const sourceQuery: Node = {
        type: 'SelectQuery', select: [{ type: 'Asterisk' }],
        from: { type: 'TablesInSelectQuery', children: [{
          type: 'TablesInSelectQueryElement', table_expression: expression,
        }] },
        ...(query.with === undefined ? {} : { with: query.with }),
      };
      const columns: readonly ExplainColumn[] = query.from === undefined
        ? [{ name: 'dummy', type: 'UInt8' }]
        : await analysis.columns(formatter.query(sourceQuery, 0, false));
      const names = new Set<string>();
      let displayName = typeof expression.alias === 'string' ? expression.alias : '';
      if (typeof expression.alias === 'string') names.add(expression.alias);
      if (isNode(expression.subquery) && typeof expression.subquery.alias === 'string') names.add(expression.subquery.alias);
      let normalizedExpression: Node = { ...expression };
      for (const key of ['database_and_table_name', 'table_function'] as const) {
        const item = expression[key];
        if (isNode(item) && typeof item.name === 'string') {
          if (displayName === '') displayName = typeof item.alias === 'string' ? item.alias : item.name;
          if (typeof item.alias === 'string') {
            names.add(item.alias);
            const { alias: _, ...bare } = item;
            normalizedExpression = { ...normalizedExpression, [key]: bare };
          }
          names.add(item.name);
          if (typeof item.database === 'string') names.add(item.database + '.' + item.name);
        }
      }
      const using = new Set(isNode(source.table_join) ? nodes(source.table_join.using).map((item) => String(item.name)) : []);
      sources.push({ alias, displayName, names, columns, using });
      let rewritten: Node = { ...normalizedExpression, alias };
      if (isNode(expression.subquery) && isNode(expression.subquery.query)) {
        rewritten = { ...rewritten, subquery: { ...expression.subquery, query: await prepare(expression.subquery.query) } };
      } else if (isNode(expression.database_and_table_name)) {
        const name = expression.database_and_table_name.name;
        if (nodes(query.with).some((item) => item.type === 'WithElement' && item.name === name)) {
          rewritten.explainMultilineSource = true;
        } else if (expression.database_and_table_name.database === undefined) {
          rewritten.database_and_table_name = {
            ...(normalizedExpression.database_and_table_name as Node), database: analysis.database,
          };
        }
      }
      rewrittenSources.push({ ...source, table_expression: rewritten });
    }
    for (const name of ['with', 'prewhere', 'where', 'group_by', 'having', 'qualify', 'order_by', 'limit_by']) {
      if (query[name] !== undefined) query = { ...query, [name]: await prepareSets(query[name], false, true, scope) };
    }
    const aliases = new Map<string, Node>();
    for (const item of [...nodes(query.with), ...nodes(query.select)]) {
      if (item.type !== 'WithElement' && typeof item.alias === 'string') aliases.set(item.alias, item);
    }
    const rewrite = (value: unknown, active: ReadonlySet<string> = new Set(), bound: ReadonlySet<string> = new Set()): unknown => {
      if (Array.isArray(value)) return value.map((item) => rewrite(item, active, bound));
      if (!isNode(value)) return value;
      if (value.type === 'Subquery' || value.type === 'SelectWithUnionQuery') return value;
      if (value.type === 'Identifier' && typeof value.name === 'string') {
        const name = value.name;
        if (bound.has(name)) return value;
        const target = aliases.get(name);
        if (target !== undefined && !active.has(name)) {
          const { alias: _, ...expression } = target;
          return rewrite(expression, new Set([...active, name]), bound);
        }
        const parts = Array.isArray(value.name_parts) ? value.name_parts.map(String) : [name];
        const column = parts[parts.length - 1]!;
        const qualifier = parts.length > 1 ? parts.slice(0, -1).join('.') : undefined;
        const candidates = sources.filter((source) => source.columns.some((item) => item.name === column) &&
          (qualifier === undefined || source.names.has(qualifier)));
        const source = candidates[0];
        if (source !== undefined) {
          return { type: 'Identifier', name: source.alias + '.' + column, name_parts: [source.alias, column] };
        }
        return value;
      }
      if (value.type === 'Function' && value.name === 'lambda' && Array.isArray(value.arguments)) {
        const tuple = value.arguments[0];
        const parameters = isNode(tuple) ? nodes(tuple.arguments).map((item) => String(item.name)) : [];
        return { ...value, arguments: [tuple, rewrite(value.arguments[1], active, new Set([...bound, ...parameters]))] };
      }
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, rewrite(child, active, bound)]));
    };
    const select: Node[] = [];
    const outputNames = new Set<string>();
    for (const item of nodes(query.select)) {
      if (item.type === 'Asterisk' || item.type === 'QualifiedAsterisk') {
        const excluded = new Set<string>();
        const replacements = new Map<string, Node>();
        for (const transformer of nodes(item.transformers)) {
          if (transformer.type === 'ColumnsExceptTransformer') {
            for (const column of nodes(transformer.columns)) excluded.add(String(column.name));
          } else if (transformer.type === 'ColumnsReplaceTransformer') {
            for (const replacement of nodes(transformer.replacements)) {
              if (typeof replacement.name === 'string' && isNode(replacement.expression)) {
                replacements.set(replacement.name, replacement.expression);
              }
            }
          } else throw new Error('Unsupported column transformer in query-tree passes');
        }
        const qualifier = item.type === 'QualifiedAsterisk' && isNode(item.qualifier) ? String(item.qualifier.name) : undefined;
        for (const source of sources.filter((entry) => qualifier === undefined || entry.names.has(qualifier))) {
          for (const { name: column } of source.columns) {
            if (excluded.has(column) || qualifier === undefined && source.using.has(column)) continue;
            const duplicate = outputNames.has(column);
            const outputName = duplicate ? source.displayName + '.' + column : column;
            const replacement = replacements.get(column);
            const expression = replacement === undefined
              ? { type: 'Identifier', name: source.alias + '.' + column, name_parts: [source.alias, column] }
              : rewrite(replacement);
            if (!isNode(expression)) continue;
            select.push({ ...expression, alias: outputName, ...(duplicate ? { explainQuotedAlias: true } : {}) });
            outputNames.add(outputName);
          }
        }
        continue;
      }
      const explicit = typeof item.alias === 'string' ? item.alias : undefined;
      const active = new Set(explicit === undefined ? [] : [explicit]);
      const { alias: _, ...bare } = item;
      const expression = rewrite(bare, active);
      if (!isNode(expression)) continue;
      let outputName = explicit;
      let quoted = false;
      if (outputName === undefined && item.type === 'Identifier') {
        const parts = Array.isArray(item.name_parts) ? item.name_parts.map(String) : [String(item.name)];
        outputName = parts[parts.length - 1]!;
        if (outputNames.has(outputName) && parts.length > 1) { outputName = parts.join('.'); quoted = true; }
      } else if (outputName === undefined) {
        outputName = formatter.sourceName(bare);
        quoted = true;
      }
      outputNames.add(outputName!);
      select.push({ ...expression, alias: outputName, ...(quoted ? { explainQuotedAlias: true } : {}) });
    }
    for (let index = 0; index < rewrittenSources.length; index += 1) {
      const source = rewrittenSources[index]!;
      if (isNode(source.table_join) && isNode(source.table_join.on)) {
        rewrittenSources[index] = { ...source, table_join: { ...source.table_join, on: rewrite(source.table_join.on) } };
      }
    }
    const result: Node = { ...query, select, from: { ...originalFrom, children: rewrittenSources } };
    delete result.with;
    for (const key of ['prewhere', 'where', 'group_by', 'having', 'qualify', 'order_by'] as const) {
      if (query[key] !== undefined) result[key] = rewrite(query[key]);
    }
    const settingEnabled = (name: string): boolean => {
      const local = isNode(query.settings) && isNode(query.settings.changes) ? query.settings.changes[name] : undefined;
      const value = local ?? analysis.settings.get(name);
      return value !== false && value !== 0 && value !== 0n && value !== '0' && value !== 'false';
    };
    const containsAggregate = (node: Node): boolean => node.type === 'Function' && node.is_window_function !== true &&
      (String(node.name).toLowerCase() !== 'grouping' && analysis.isAggregate(String(node.name)) ||
        nodes(node.arguments).some(containsAggregate));
    const columnTypes = new Map<string, DataType>();
    for (const source of sources) for (const column of source.columns) {
      if (column.type !== undefined) columnTypes.set(source.alias + '.' + column.name, column.type);
    }
    const isNullCheck = (node: Node): boolean => node.type === 'Function' &&
      ['isnull', 'isnotnull'].includes(String(node.name).toLowerCase());
    const selected = (index: number): Node => {
      const target = select[index];
      if (target === undefined) throw new Error('Positional argument out of bounds');
      const { alias: _, explainQuotedAlias: __, ...expression } = target;
      const constantFunction = target.type === 'Function' && !containsAggregate(target) &&
        (isConstantSyntaxExpression(expression) || isNullCheck(expression) &&
          analysis.constantInteger(formatter.sourceName(expression), columnTypes) !== undefined);
      return target.explainQuotedAlias === true || target.type === 'Identifier' || constantFunction ? expression : target;
    };
    const positional = (item: unknown): unknown => {
      if (!settingEnabled('enable_positional_arguments') || !isNode(item) || item.type !== 'Literal' ||
          !['UInt64', 'Int64'].includes(String(item.value_type))) return item;
      const position = BigInt(String(item.value));
      if (position === 0n || position > BigInt(select.length) || position < -BigInt(select.length)) {
        throw new Error('Positional argument out of bounds');
      }
      return selected(position > 0n ? Number(position - 1n) : select.length + Number(position));
    };
    if (Array.isArray(result.order_by)) {
      const order = result.order_by;
      if (query.order_by_all === true && order.length === 1 && isNode(order[0]) && settingEnabled('enable_order_by_all')) {
        result.order_by = select.map((item) => {
          const { alias: _, explainQuotedAlias: __, ...expression } = item;
          return { ...order[0] as Node, expression };
        });
      } else {
        result.order_by = order.map((item) => isNode(item) ? { ...item, expression: positional(item.expression) } : item);
      }
    }
    if (Array.isArray(result.group_by)) result.group_by = result.group_by.map(positional);
    if (isNode(query.limit_by)) {
      const limitBy = query.limit_by;
      const cast = (value: unknown): unknown => isNode(value) && value.type === 'Literal' && value.value_type === 'UInt64'
        ? { type: 'Function', name: '_CAST', arguments: [value, { type: 'Literal', value_type: 'String', value: 'UInt64' }] } : value;
      const by = rewrite(limitBy.by);
      const all = Array.isArray(by) && by.length === 0;
      const allKeys = all ? select.filter((item) => !containsAggregate(item)).map((item) => {
        const { alias: _, explainQuotedAlias: __, ...expression } = item;
        const position = settingEnabled('enable_positional_arguments') && (isConstantSyntaxExpression(expression) || isNullCheck(expression))
          ? analysis.constantInteger(formatter.sourceName(expression), columnTypes) : undefined;
        if (position === undefined) return expression;
        if (position === 0n || position > BigInt(select.length) || position < -BigInt(select.length)) {
          throw new Error('Positional argument out of bounds');
        }
        return selected(position > 0n ? Number(position - 1n) : select.length + Number(position));
      }) : undefined;
      result.limit_by = { ...limitBy, length: cast(limitBy.length), by: allKeys ?? (Array.isArray(by) ? by.map(positional) : by),
        ...(limitBy.offset === undefined ? {} : { offset: cast(limitBy.offset) }) };
    }
    const limit = (value: unknown): unknown => {
      if (!isNode(value) || value.type !== 'Literal' || value.value_type !== 'UInt64') return value;
      return { type: 'Function', name: '_CAST', arguments: [value, { type: 'Literal', value_type: 'String', value: 'UInt64' }] };
    };
    if (query.limit !== undefined) result.limit = limit(query.limit);
    if (query.offset !== undefined) result.offset = limit(query.offset);
    return applySyntaxPasses(expandGroupByAll(result, analysis.isAggregate), passCount, analysis.settings, (identifier) => {
      const parts = Array.isArray(identifier.name_parts) ? identifier.name_parts : [];
      const source = sources.find((entry) => entry.alias === parts[0]);
      return source?.columns.find((column) => column.name === parts[1])?.type;
    });
  };
  return prepare(root);
}

function flattenSyntax(sql: string): string {
  return sql.replace(/\(\n\s*/g, '(').replace(/\n\s*\)/g, ')').replace(/\n\s*/g, ' ');
}

function unionModes(sql: string): readonly (string | undefined)[] {
  const tokens: string[] = [];
  for (let index = 0; index < sql.length;) {
    const char = sql[index]!;
    if (/\s/.test(char)) { index += 1; continue; }
    if (sql.startsWith('--', index) || char === '#') {
      const end = sql.indexOf('\n', index);
      index = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (sql.startsWith('/*', index)) {
      const end = sql.indexOf('*/', index + 2);
      index = end < 0 ? sql.length : end + 2;
      continue;
    }
    if (char === "'" || char === '"' || char.charCodeAt(0) === 96) {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === '\\') { index += 2; continue; }
        if (sql[index] === char) {
          if (sql[index + 1] === char) { index += 2; continue; }
          index += 1;
          break;
        }
        index += 1;
      }
      tokens.push('');
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(index))?.[0];
    if (word !== undefined) { tokens.push(word.toUpperCase()); index += word.length; }
    else { tokens.push(char); index += 1; }
  }
  return tokens.flatMap((token, index) => token === 'UNION'
    ? [tokens[index + 1] === 'ALL' || tokens[index + 1] === 'DISTINCT' ? tokens[index + 1] : undefined] : []);
}

function trailingSettings(tree: Node): Node {
  const selects = nodes(tree.selects);
  const last = selects[selects.length - 1];
  if (last !== undefined) return trailingSettings(last);
  return isNode(tree.settings) && isNode(tree.settings.changes) ? tree.settings.changes : {};
}

function setDefaultUnionMode(value: unknown, mode: string): unknown {
  if (Array.isArray(value)) return value.map((item) => setDefaultUnionMode(item, mode));
  if (!isNode(value)) return value;
  const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, setDefaultUnionMode(item, mode)]));
  if (result.type === 'SelectWithUnionQuery' && nodes(result.selects).length > 1) result.union_mode = 'UNION_' + mode;
  return result;
}

function hasUnion(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUnion);
  if (!isNode(value)) return false;
  return value.type === 'SelectWithUnionQuery' && nodes(value.selects).length > 1 || Object.values(value).some(hasUnion);
}

function canonicalDdl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalDdl);
  if (!isNode(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'is_operator')
    .map(([key, child]) => [key, canonicalDdl(child)]));
}

function nonSelectSyntax(statement: Node, formatter: SyntaxFormatter, parser: Parser): string {
  if (statement.type === 'InsertQuery') {
    const table = isNode(statement.table) ? nameParts(statement.table) : '';
    const database = isNode(statement.database) ? nameParts(statement.database) + '.' : '';
    const columns = nodes(statement.columns).map(nameParts);
    let result = 'INSERT INTO ' + database + table + (columns.length === 0 ? '' : ' (' + columns.join(', ') + ')');
    if (isNode(statement.select)) result += ' ' + formatter.query(statement.select, 0, false);
    else if (typeof statement.format === 'string') result += ' FORMAT ' + statement.format;
    return result;
  }
  if (statement.type === 'CreateQuery' && isNode(statement.table) &&
      statement.is_ordinary_view !== true && statement.is_materialized_view !== true &&
      statement.is_live_view !== true && statement.is_window_view !== true) {
    const { select, ...definition } = statement;
    let result = parser.formatNode(canonicalDdl(definition) as Parameters<Parser['formatNode']>[0]).trim().replace(/;$/, '');
    if (isNode(statement.columns_list)) {
      for (const column of nodes(statement.columns_list.columns)) {
        if (column.type !== 'ColumnDeclaration' || typeof column.name !== 'string') continue;
        const escaped = column.name.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
        result = result.replace(new RegExp('^(\\s*)' + escaped + '(?=\\s)', 'm'),
          (_, indent: string) => indent + identifier(column.name as string, true));
      }
    }
    if (isNode(statement.storage) && isNode(statement.storage.engine) && statement.storage.engine.no_parens === true) {
      result = result.replace(/(ENGINE = [A-Za-z_][A-Za-z0-9_]*)\(\)/, '$1');
    }
    if (isNode(statement.columns_list)) {
      for (const index of nodes(statement.columns_list.indices)) {
        if (!isNode(index.index_type) || index.index_type.no_parens !== true) continue;
        const name = String(index.index_type.name).replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
        result = result.replace(new RegExp('(TYPE ' + name + ')\\(\\)', 'g'), '$1');
      }
    }
    if (isNode(statement.storage)) {
      const storage = statement.storage;
      if (isNode(storage.settings) && isNode(storage.settings.changes)) {
        result = result.replace(/^SETTINGS .*$/m, 'SETTINGS ' + formatter.settings(storage.settings.changes));
      }
      const order = ['ENGINE =', 'PARTITION BY', 'PRIMARY KEY', 'ORDER BY', 'SAMPLE BY', 'TTL ', 'SETTINGS ', 'COMMENT '];
      const lines = result.split('\n');
      const storageLines = lines.filter((line) => order.some((prefix) => line.startsWith(prefix)));
      if (storageLines.length > 0) {
        const first = lines.findIndex((line) => storageLines.includes(line));
        const remaining = lines.filter((line) => !storageLines.includes(line));
        remaining.splice(first, 0, ...storageLines.sort((a, b) =>
          order.findIndex((prefix) => a.startsWith(prefix)) - order.findIndex((prefix) => b.startsWith(prefix))));
        result = remaining.join('\n');
      }
    }
    if (isNode(select)) result += '\nAS ' + formatter.query(select, 0, false);
    return result;
  }
  throw new Error('Unsupported EXPLAIN SYNTAX query');
}

export async function renderExplainSyntax(
  statement: SyntaxStatement, parameters: ExplainAstParameters, analysis: SyntaxAnalysis, defaultSingleRecord: boolean,
): Promise<readonly string[]> {
  const parser = await import('@clickhouse/parser');
  const parsed = parseExplainSql(statement.querySql, parser.parse, true) as unknown[];
  if (parsed.length !== 1 || !isNode(parsed[0])) throw new Error('EXPLAIN SYNTAX requires exactly one query');
  const resolved = resolveExplainAstParameters(parsed, parameters, true).statements;
  let tree = resolved[0] as Node;
  const settings = trailingSettings(tree);
  const modes = hasUnion(tree) ? unionModes(statement.querySql) : [];
  if (modes.includes(undefined)) {
    const mode = String(settings.union_default_mode ?? analysis.unionDefaultMode ?? '');
    if (mode !== 'ALL' && mode !== 'DISTINCT') throw new Error('Expected ALL or DISTINCT after UNION');
    if (modes[modes.length - 1] === undefined) tree = setDefaultUnionMode(tree, mode) as Node;
  }
  const formatter = new SyntaxFormatter(parser, parameters);
  if (statement.runQueryTreePasses && statement.queryTreePasses !== 0) {
    if (statement.queryTreePasses !== undefined && statement.queryTreePasses > QUERY_TREE_PASS_COUNT) {
      throw new Error('Requested to run passes up to ' + statement.queryTreePasses +
        ' pass. There are only ' + QUERY_TREE_PASS_COUNT + ' passes.');
    }
    if (tree.type === 'SelectWithUnionQuery') {
      await analysis.columns(statement.querySql);
      const expanded = await expandExplainAstFunctions([tree], analysis.functions);
      tree = await analyzeSyntaxTree(expanded[0] as Node, formatter, analysis, statement.queryTreePasses ?? QUERY_TREE_PASS_COUNT);
    } else if (tree.type === 'InsertQuery' && isNode(tree.select)) {
      const select = tree.select;
      const sql = formatter.query(select);
      await analysis.columns(sql);
      tree = { ...tree, select: await analyzeSyntaxTree(select, formatter, analysis, statement.queryTreePasses ?? QUERY_TREE_PASS_COUNT) };
    }
  }
  tree = redactExplainSecrets(tree) as Node;
  let sql = tree.type === 'SelectWithUnionQuery' || tree.type === 'SelectIntersectExceptQuery'
    ? formatter.query(tree) : nonSelectSyntax(tree, formatter, parser);
  if (statement.oneline) sql = flattenSyntax(sql);
  const configuredRecord = settings.explain_syntax_single_record;
  const singleRecord = configuredRecord === undefined ? defaultSingleRecord :
    configuredRecord === true || configuredRecord === 1 || configuredRecord === '1' || configuredRecord === 'true';
  return (statement.singleRecord ?? singleRecord) ? [sql] : sql.split('\n');
}
