import { quoteName, quoteText } from '../storage/quote-name.js';
import { childNode, isQueryNode, nodeList, type Parser, type QueryNode, queryParser, type SetGroup,
  type SourceDetails } from './query-source.js';

export const INDENT = '    ';
/** A place where the server only writes a space if the query is on one line. */
export const SPACE = '\0';
const BINARY_OPERATORS: Readonly<Record<string, string>> = {
  multiply: '*', divide: '/', modulo: '%', plus: '+', minus: '-', notEquals: '!=', lessOrEquals: '<=', greaterOrEquals: '>=',
  less: '<', greater: '>', equals: '=', like: 'LIKE', ilike: 'ILIKE', notLike: 'NOT LIKE', notILike: 'NOT ILIKE', in: 'IN',
  notIn: 'NOT IN', globalIn: 'GLOBAL IN', globalNotIn: 'GLOBAL NOT IN', isNotDistinctFrom: '<=>',
  isDistinctFrom: 'IS DISTINCT FROM',
};

/** What the surroundings of an expression ask for. */
export interface Place {
  readonly indent: number;
  /** The expression is an operand of an operator. */
  readonly operand?: boolean;
  /** A lambda needs parentheses here. */
  readonly lambdaParentheses?: boolean;
  /** Leaves out the parentheses of the source, because the caller writes them. */
  readonly bare?: boolean;
}

const DECIMAL_TYPE = /^(?:(?:Array|Nullable|LowCardinality)\()*(?:Decimal(?:32|64|128|256)?|Dec|Numeric|Fixed)(?:\(|\)|$)/i;

/** Writes a syntax tree like the server's formatQuery. */
export class QueryFormatter {
  constructor(protected readonly details: SourceDetails =
    { grouped: new Set(), literals: new Map(), sets: new Map(), settings: new Map() }) {}

  format(statement: QueryNode, singleLine = false): string {
    const text = this.statement(statement, 0);
    return singleLine ? singleLineQuery(text) : text.replaceAll(SPACE, '');
  }

  protected pad(indent: number): string {
    return INDENT.repeat(indent);
  }

  protected statement(query: QueryNode, indent: number): string {
    switch (query.type) {
      case 'SelectWithUnionQuery': case 'SelectIntersectExceptQuery': return this.query(query, indent) +
        this.output(query, indent);
      case 'SelectQuery': return this.select(query, indent);
      case 'Explain': return this.explain(query, indent);
      case 'InsertQuery': return this.insert(query, indent);
      default: return this.other(query, indent);
    }
  }

  protected other(query: QueryNode, indent: number): string {
    const text = queryParser().formatNode(query as unknown as Parameters<Parser['formatNode']>[0],
      this.pad(indent)).trim().replace(/;$/, '');
    // The parser package quotes more names than the server.
    return text.includes("'") ? text : text.replace(/`([A-Za-z_]\w*)`/g, (_, name: string) => quoteName(name));
  }

  /** INTO OUTFILE, FORMAT and the settings behind them. */
  protected output(query: QueryNode, indent: number): string {
    const pad = this.pad(indent);
    let result = '';
    if (isQueryNode(query.out_file)) {
      result += `\n${pad}INTO OUTFILE ${this.literal(query.out_file)}${query.outfile_truncate === true ? ' TRUNCATE' : ''}`;
    }
    if (typeof query.format === 'string') result += `\n${pad}FORMAT ${quoteName(query.format)}`;
    if (isQueryNode(query.settings)) result += `\n${pad}SETTINGS ${this.settings(query.settings)}`;
    return result;
  }

  protected explain(query: QueryNode, indent: number): string {
    const kind = typeof query.kind === 'string' ? query.kind : 'EXPLAIN';
    const settings = isQueryNode(query.settings) ? ` ${this.settings(query.settings)}` : '';
    const inner = isQueryNode(query.query) ? `\n${this.statement(query.query, indent)}` : '';
    const format = typeof query.format === 'string' ? `\n${this.pad(indent)}FORMAT ${quoteName(query.format)}` : '';
    return `${this.pad(indent)}${kind.startsWith('EXPLAIN') ? kind : `EXPLAIN ${kind}`}${settings}${inner}${format}`;
  }

  protected insert(query: QueryNode, indent: number): string {
    let result = `${this.pad(indent)}INSERT INTO `;
    if (isQueryNode(query.table_function)) {
      result += `FUNCTION ${this.expression(query.table_function, { indent })}`;
      if (isQueryNode(query.partition_by)) result += ` PARTITION BY ${this.expression(query.partition_by, { indent })}`;
    } else {
      result += `${isQueryNode(query.database) ? `${this.identifier(query.database)}.`
        : ''}${this.identifier(childNode(query.table) ?? {})}`;
    }
    const columns = nodeList(query.columns);
    if (columns.length > 0) result += ` (${columns.map((column) => this.expression(column, { indent, bare: true })).join(', ')})`;
    if (isQueryNode(query.infile)) {
      result += ` FROM INFILE ${this.literal(query.infile)}`;
      if (isQueryNode(query.compression)) result += ` COMPRESSION ${this.literal(query.compression)}`;
    }
    const next = isQueryNode(query.settings)
      ? `\n${this.pad(indent)}SETTINGS ${this.settings(query.settings)}\n${this.pad(indent)}` : ' ';
    if (isQueryNode(query.select)) {
      const format = typeof query.format === 'string' ? ` FORMAT ${quoteName(query.format)}` : '';
      return `${result}${next}${this.statement(query.select, indent).trimStart()}${format}`;
    }
    const format = typeof query.format === 'string' ? query.format : 'Values';
    return `${result}${next}FORMAT ${format.toLowerCase() === 'values' ? 'Values' : quoteName(format)}`;
  }

  settings(settings: QueryNode): string {
    const parts = Object.entries((settings.changes ?? {}) as Readonly<Record<string, unknown>>)
      .map(([name, value]) => {
        const literal = this.details.settings.get(settings)?.get(name);
        return `${quoteName(name)} = ${literal === undefined ? this.settingValue(value) : this.literal(literal)}`;
      });
    if (Array.isArray(settings.default_settings)) {
      parts.push(...settings.default_settings.map((name) => `${quoteName(String(name))} = DEFAULT`));
    }
    return parts.join(', ');
  }

  protected settingValue(value: unknown): string {
    if (isQueryNode(value) && value.type === 'QueryParameter') return this.expression(value, { indent: 0 });
    if (typeof value === 'string') return /^-?\d+(?:\.\d+)?$/.test(value) ? value : quoteText(value);
    if (Array.isArray(value)) return `[${value.map((item) => this.literal(item as QueryNode)).join(', ')}]`;
    if (isQueryNode(value)) {
      return `{${Object.entries(value).map(([key, item]) => `${quoteText(key)}:${this.literal(item as QueryNode)}`).join(', ')}}`;
    }
    return value === null ? 'NULL' : String(value);
  }

  protected query(query: QueryNode, indent: number): string {
    if (query.type === 'SelectQuery') return this.select(query, indent);
    if (query.type !== 'SelectWithUnionQuery' && query.type !== 'SelectIntersectExceptQuery') {
      return this.statement(query, indent);
    }
    const group = this.details.sets.get(query);
    if (group !== undefined) return this.setGroup(group, indent, isQueryNode(query.settings) && query.format === undefined);
    const selects = nodeList(query.selects);
    if (selects.length !== 1) throw new Error('The queries of a set operation have no positions');
    return this.query(selects[0]!, indent);
  }

  /** The operands of EXCEPT are always in parentheses. */
  protected setGroup(group: SetGroup, indent: number, parentheses: boolean): string {
    const pad = this.pad(indent);
    return group.items.map((item, index) => {
      const isGroup = 'operators' in item && Array.isArray(item.operators);
      const wrapped = parentheses || isGroup || group.operators[index]?.startsWith('EXCEPT') === true ||
        group.operators[index - 1]?.startsWith('EXCEPT') === true;
      const inner = wrapped ? indent + 1 : indent;
      const text = isGroup ? this.setGroup(item as SetGroup, inner, false) : this.select(item as QueryNode, inner);
      return `${wrapped ? `${pad}(\n${text}\n${pad})` : text}${index < group.operators.length
        ? `\n${pad}${group.operators[index]!}\n` : ''}`;
    }).join('');
  }

  /** One element stays on the line of the keyword and several elements get a line each. */
  protected lines(items: readonly string[], indent: number, separateLine = false): string {
    if (items.length === 1 && !separateLine) return ` ${items[0]!}`;
    const pad = this.pad(indent + 1);
    return items.map((item) => `\n${pad}${item}`).join(',');
  }

  protected expressions(value: unknown, indent: number, place: Partial<Place> = {}): readonly string[] {
    // A lambda that is not the first element gets parentheses, because "a, x -> x" could be a lambda with two arguments.
    return nodeList(value).map((item, index) => this.expression(item,
      { ...place, indent: indent + 1, lambdaParentheses: index > 0 }));
  }

  protected select(query: QueryNode, indent: number): string {
    const pad = this.pad(indent);
    let result = '';
    // The parser repeats the WITH of the first query of a UNION in the other queries.
    const withItems = query.with_trailing === true ? [] : nodeList(query.with);
    if (withItems.length > 0) {
      const items = withItems.map((item) => item.type === 'WithElement' ? this.withElement(item, indent + 1) :
        this.expression(item, { indent: indent + 1 }));
      result += `${pad}WITH${query.recursive_with === true ? ' RECURSIVE' : ''}${this.lines(items, indent, true)}\n`;
    }
    result += `${pad}SELECT${query.distinct === true ? ' DISTINCT'
      : ''}${this.lines(this.expressions(query.select, indent), indent)}`;
    if (isQueryNode(query.from)) result += `\n${this.tables(query.from, indent)}`;
    const clause = (keyword: string, value: unknown): void => {
      if (isQueryNode(value)) result += `\n${pad}${keyword} ${this.expression(value, { indent })}`;
    };
    clause('PREWHERE', query.prewhere);
    clause('WHERE', query.where);
    if (query.group_by_all === true) result += `\n${pad}GROUP BY ALL`;
    else if (query.group_by_with_grouping_sets === true) {
      const sets = nodeList(query.group_by).map((set) =>
        `(${this.expressions(set.type === 'ExpressionList' ? set : [set], indent + 1,
          { bare: nodeList(set).length < 2 }).join(', ')})`);
      result += `\n${pad}GROUP BY\n${pad}${INDENT}GROUPING SETS (${this.lines(sets, indent + 1, true)})`;
    } else if (nodeList(query.group_by).length > 0) {
      result += `\n${pad}GROUP BY${this.lines(this.expressions(query.group_by, indent), indent)}`;
    }
    for (const [key, text] of [['group_by_with_rollup', 'ROLLUP'], ['group_by_with_cube', 'CUBE'],
        ['group_by_with_totals', 'TOTALS']] as const) {
      if (query[key] === true) result += `\n${pad}${INDENT}WITH ${text}`;
    }
    clause('HAVING', query.having);
    const windows = nodeList(query.window);
    if (windows.length > 0) {
      const items =
        windows.map((item) =>
          `${quoteName(String(item.name))} AS (${this.window(childNode(item.definition) ?? {}, indent + 1)})`);
      result += `\n${pad}WINDOW${this.lines(items, indent)}`;
    }
    clause('QUALIFY', query.qualify);
    const order = nodeList(query.order_by);
    if (query.order_by_all === true) result += `\n${pad}ORDER BY ALL${this.orderSuffix(order[0] ?? { direction: 'ASC' },
        indent)}`;
    else if (order.length > 0) {
      result += `\n${pad}ORDER BY${this.lines(order.map((item) => this.order(item, indent + 1)), indent)}`;
    }
    if (Array.isArray(query.interpolate)) {
      const items = nodeList(query.interpolate).map((item) =>
        `${quoteName(String(item.column))} AS ${this.expression(childNode(item.expr) ?? {}, { indent: indent + 1 })}`);
      result += `\n${pad}INTERPOLATE${items.length === 0 ? ''
        : ` (${this.lines(items, indent)}${items.length > 1 ? `\n${pad}` : ' '})`}`;
    }
    if (isQueryNode(query.limit_by)) {
      const limit = query.limit_by;
      const offset = isQueryNode(limit.offset) ? `${this.expression(limit.offset, { indent })}, ` : '';
      result += `\n${pad}LIMIT ${offset}${this.expression(childNode(limit.length) ?? {}, { indent })} BY` +
        `${Array.isArray(limit.by) && limit.by.length > 0 ? this.lines(this.expressions(limit.by, indent), indent) : ' ALL'}`;
    }
    if (isQueryNode(query.limit)) {
      const offset = isQueryNode(query.offset) ? `${this.expression(query.offset, { indent })}, ` : '';
      result += `\n${pad}LIMIT ${offset}${this.expression(query.limit, { indent })}${query.limit_with_ties === true
        ? `\n${pad} WITH TIES` : ''}`;
    } else clause('OFFSET', query.offset);
    if (isQueryNode(query.settings)) result += `\n${pad}SETTINGS ${this.settings(query.settings)}`;
    return result;
  }

  protected withElement(item: QueryNode, indent: number): string {
    const aliases = nodeList(item.aliases);
    const names = aliases.length === 0 ? '' : `(${aliases.map((alias) => this.expression(alias, { indent })).join(', ')})`;
    const materialized = item.materialized === true ? ' MATERIALIZED' : '';
    return `${quoteName(String(item.name))}${names} AS${materialized}\n${this.pad(indent)}${this.expression(childNode(item.subquery) ?? {}, { indent })}`;
  }

  protected tables(from: QueryNode, indent: number): string {
    const pad = this.pad(indent);
    let result = '';
    nodeList(from.children).forEach((element, index) => {
      if (isQueryNode(element.array_join)) {
        const join = element.array_join;
        result += `\n${pad}${join.kind === 'LEFT' ? 'LEFT '
          : ''}ARRAY JOIN${this.lines(this.expressions(join.expressions, indent), indent)}`;
        return;
      }
      const table = this.table(childNode(element.table_expression) ?? {}, indent);
      if (index === 0) {
        result = `${pad}FROM${table}`;
        return;
      }
      const join = childNode(element.table_join) ?? { kind: 'COMMA' };
      if (join.kind === 'COMMA') {
        result += `,${table}`;
        return;
      }
      const strictness = typeof join.strictness === 'string' && join.kind !== 'CROSS' &&
        join.kind !== 'PASTE' ? `${join.strictness} ` : '';
      result += `\n${pad}${join.locality === 'GLOBAL' ? 'GLOBAL ' : ''}${strictness}${join.kind === 'FULL' ? 'FULL OUTER'
        : String(join.kind)} JOIN${table}`;
      if (isQueryNode(join.on)) result += ` ON ${this.expression(join.on, { indent })}`;
      else if (Array.isArray(join.using)) {
        result += ` USING (${join.using.map((item) => this.expression(item as QueryNode, { indent })).join(', ')})`;
      }
    });
    return result;
  }

  protected table(table: QueryNode, indent: number): string {
    const pad = this.pad(indent);
    const source = childNode(table.subquery) ?? childNode(table.table_function) ?? childNode(table.database_and_table_name) ?? {};
    let result = source.type === 'Subquery' ? `\n${pad}${this.expression(source, { indent })}`
      : ` ${this.expression(source, { indent })}`;
    const aliases = nodeList(table.column_aliases);
    if (aliases.length > 0) result += `(${aliases.map((alias) => this.expression(alias, { indent })).join(', ')})`;
    if (table.final === true) result += `\n${pad}FINAL`;
    const ratio = (value: QueryNode): string => `${String(value.numerator)}${value.denominator === undefined ||
      String(value.denominator) === '1' ? '' : ` / ${String(value.denominator)}`}`;
    if (isQueryNode(table.sample_size)) {
      result += `\n${pad}SAMPLE ${ratio(table.sample_size)}`;
      if (isQueryNode(table.sample_offset)) result += ` OFFSET ${ratio(table.sample_offset)}`;
    }
    return result;
  }

  protected orderSuffix(item: QueryNode, indent: number): string {
    let result = item.direction === 'DESC' ? ' DESC' : ' ASC';
    if (item.nulls_first !== undefined) result += item.nulls_first === true ? ' NULLS FIRST' : ' NULLS LAST';
    if (isQueryNode(item.collation)) result += ` COLLATE ${this.literal(item.collation)}`;
    if (item.with_fill === true) {
      result += ' WITH FILL';
      for (const [key, keyword] of [['fill_from', 'FROM'], ['fill_to', 'TO'], ['fill_step', 'STEP'],
          ['fill_staleness', 'STALENESS']] as const) {
        if (isQueryNode(item[key])) result += ` ${keyword} ${this.expression(item[key], { indent })}`;
      }
    }
    return result;
  }

  protected order(item: QueryNode, indent: number): string {
    return this.expression(childNode(item.expression) ?? {}, { indent }) + this.orderSuffix(item, indent);
  }

  protected window(definition: QueryNode, indent: number): string {
    const parts: string[] = [];
    if (typeof definition.parent_window_name === 'string') parts.push(quoteName(definition.parent_window_name));
    const partition = this.expressions(definition.partition_by, indent);
    if (partition.length > 0) parts.push(`PARTITION BY ${partition.join(', ')}`);
    const order = nodeList(definition.order_by);
    if (order.length > 0) parts.push(`ORDER BY ${order.map((item) => this.order(item, indent)).join(', ')}`);
    const bound = (item: QueryNode): string => item.type === 'Current' ? 'CURRENT ROW' :
      `${item.type === 'Unbounded' ? 'UNBOUNDED' : this.expression(childNode(item.offset) ?? {},
        { indent })} ${item.preceding === true ? 'PRECEDING' : 'FOLLOWING'}`;
    if (typeof definition.frame_type === 'string' && isQueryNode(definition.frame_begin) && isQueryNode(definition.frame_end)) {
      parts.push(`${definition.frame_type} BETWEEN ${bound(definition.frame_begin)} AND ${bound(definition.frame_end)}`);
    }
    return parts.join(' ');
  }

  protected identifier(value: QueryNode): string {
    const part = (item: unknown): string => isQueryNode(item) ? this.expression(item, { indent: 0 }) : quoteName(String(item));
    if (Array.isArray(value.name_parts) && value.name_parts.length > 0) return value.name_parts.map(part).join('.');
    return `${value.database === undefined ? '' : `${part(value.database)}.`}${part(value.name ?? '')}`;
  }

  literal(value: QueryNode): string {
    switch (value.value_type) {
      case 'String': return quoteText(String(value.value));
      case 'Null': return 'NULL';
      case 'Array': return `[${nodeList(value.value).map((item) => this.literal(item)).join(', ')}]`;
      case 'Tuple': {
        const items = nodeList(value.value).map((item) => this.literal(item));
        return items.length === 1 ? `tuple(${items[0]!})` : `(${items.join(', ')})`;
      }
      default: return queryParser().formatLiteral(value as unknown as Parameters<Parser['formatLiteral']>[0]);
    }
  }

  expression(value: QueryNode, place: Place): string {
    const { alias } = value;
    const aliased = typeof alias === 'string' && value.type !== 'SelectWithUnionQuery';
    const grouped = place.bare !== true && this.details.grouped.has(value);
    if (aliased && place.operand === true) {
      return `(${this.plainExpression(value, { indent: place.indent })} AS ${quoteName(alias)})`;
    }
    const inner = this.plainExpression(value, grouped || aliased
      ? { indent: place.indent, lambdaParentheses: !grouped && place.lambdaParentheses === true } : place);
    const text = grouped ? `(${inner})` : inner;
    return aliased ? `${text} AS ${quoteName(alias)}` : text;
  }

  protected plainExpression(value: QueryNode, place: Place): string {
    const { indent } = place;
    switch (value.type) {
      case 'Literal': return this.literal(value);
      case 'Identifier': case 'TableIdentifier': return this.identifier(value);
      case 'QueryParameter': return `{${quoteName(String(value.name))}:${String(value.param_type)}}`;
      case 'Function': return this.function(value, place);
      case 'Subquery': return `(\n${this.query(childNode(value.query) ?? {}, indent + 1)}\n${this.pad(indent)})`;
      case 'Asterisk':
        return `${isQueryNode(value.expression) ? `${this.expression(value.expression, { indent, operand: true })}.`
          : ''}*${this.transformers(value, indent)}`;
      case 'QualifiedAsterisk': return `${this.identifier(childNode(value.qualifier) ?? {})}.*${this.transformers(value,
        indent)}`;
      case 'ColumnsRegexpMatcher': case 'QualifiedColumnsRegexpMatcher':
        return `${this.qualifier(value)}COLUMNS(${quoteText(String(value.pattern))})${this.transformers(value, indent)}`;
      case 'ColumnsListMatcher': case 'QualifiedColumnsListMatcher':
        return `${this.qualifier(value)}COLUMNS(${this.expressions(value.columns,
          indent - 1).join(', ')})${this.transformers(value, indent)}`;
      case 'Settings': case 'SettingList': return `SETTINGS ${this.settings(value)}`;
      case 'SelectWithUnionQuery': return this.query(value, indent);
      case 'ExpressionList': return this.expressions(value, indent - 1).join(', ');
      default: return this.other(value, indent);
    }
  }

  protected qualifier(value: QueryNode): string {
    return isQueryNode(value.qualifier) ? `${this.identifier(value.qualifier)}.` : '';
  }

  protected transformers(value: QueryNode, indent: number): string {
    return nodeList(value.transformers).map((transformer) => {
      switch (transformer.type) {
        case 'ColumnsExceptTransformer': {
          const strict = transformer.is_strict === true ? ' STRICT' : '';
          if (typeof transformer.pattern === 'string') return ` EXCEPT${strict}(${quoteText(transformer.pattern)})`;
          const columns = nodeList(transformer.columns).map((column) => this.expression(column, { indent }));
          return ` EXCEPT${strict} ${columns.length === 1 ? columns[0]! : `(${columns.join(', ')})`}`;
        }
        case 'ColumnsReplaceTransformer': {
          const items = nodeList(transformer.replacements).map((item) =>
            `${this.expression(childNode(item.expression) ?? {}, { indent })} AS ${quoteName(String(item.name))}`);
          return ` REPLACE${transformer.is_strict === true ? ' STRICT' : ''} ${items.length === 1 ? `(${items[0]!})`
            : `(${items.join(', ')})`}`;
        }
        default: {
          if (isQueryNode(transformer.lambda)) return ` APPLY ${this.expression(transformer.lambda, { indent })}`;
          const parameters = this.expressions(transformer.parameters, indent - 1);
          return ` APPLY ${String(transformer.func_name)}${parameters.length === 0 ? '' : `(${parameters.join(', ')})`}`;
        }
      }
    }).join('');
  }

  protected function(value: QueryNode, place: Place): string {
    const { indent } = place;
    const name = String(value.name);
    const args = nodeList(value.arguments);
    const operator = value.is_operator === true ? this.operator(name, args, place) : undefined;
    if (operator !== undefined) return operator;
    const [first, second] = args;
    if (name === 'CAST' && args.length === 2 && second!.value_type === 'String') {
      const text = `${this.castValue(first!, String(second!.value))}${typeof first!.alias === 'string'
        ? ` AS ${quoteName(first!.alias)}` : ''}`;
      return `CAST(${text}, ${this.literal(second!)})`;
    }
    if (args.length === 1 && (first!.type === 'SelectWithUnionQuery' || first!.type === 'SelectIntersectExceptQuery' ||
        first!.type === 'Explain')) {
      return `${quoteName(name)}(\n${this.statement(first!, indent + 1)}\n${this.pad(indent)})`;
    }
    const list = (items: unknown): string => {
      const texts = this.expressions(items, indent - 1);
      return texts.map((text, index) => {
        const item = nodeList(items)[index]!;
        const membership = texts.length > 1 && item.is_operator === true && /[iI]n$/.test(String(item.name)) &&
          !this.details.grouped.has(item);
        if (!membership || BINARY_OPERATORS[String(item.name)] === undefined) return text;
        return `(${this.expression({ ...item, alias: undefined }, { indent })})${typeof item.alias === 'string'
          ? ` AS ${quoteName(item.alias)}` : ''}`;
      }).join(', ');
    };
    let result = quoteName(name);
    if (Array.isArray(value.parameters)) result += `(${list(value.parameters)})`;
    if (args.length > 0 || value.no_parens !== true) result += `(${list(args)})`;
    if (typeof value.nulls_action === 'string') result += ` ${value.nulls_action}`;
    if (typeof value.window_name === 'string') result += ` OVER ${quoteName(value.window_name)}`;
    else if (isQueryNode(value.window_definition)) result += ` OVER (${this.window(value.window_definition, indent)})`;
    return result;
  }

  /** The server keeps the text of numbers for decimals and for the operator "::", because Float64 would change them. */
  /** The value of a cast that the server does not take over as it is: a text or an integer. */
  castLiteral(value: QueryNode, type: string): { readonly text: string; readonly isInteger: boolean } | undefined {
    if (value.type !== 'Literal') return undefined;
    const { literals, grouped } = this.details;
    const source = literals.get(value);
    if (value.value_type === 'String') {
      if (value.value === '-0') return { text: '0', isInteger: false };
      // The parser package reads "(-1)::T" as the text "-1)".
      if (grouped.has(value) && /^-[\d.]+\)$/.test(String(value.value))) {
        return { text: String(value.value).slice(0, -1), isInteger: true };
      }
      if (source !== undefined && /^-?0[xb]|_/i.test(source)) {
        const digits = source.replace(/^-|_/g, '');
        if (/^(?:\d+|0x[\da-f]+|0b[01]+)$/i.test(digits)) {
          return { text: `${source.startsWith('-') ? '-' : ''}${BigInt(digits)}`, isInteger: true };
        }
      }
    }
    if (!DECIMAL_TYPE.test(type) || value.nonfinite !== undefined) return undefined;
    const simple = source !== undefined && !/^-?0[xb]|_/i.test(source) && !grouped.has(value) && typeof value.alias !== 'string';
    if (value.value_type === 'UInt64' || value.value_type === 'Int64' || value.value_type === 'Float64') {
      return { text: simple ? source : this.expression({ ...value, alias: undefined }, { indent: 0 }), isInteger: false };
    }
    return value.value_type === 'Array' && simple ? { text: source, isInteger: false } : undefined;
  }

  protected castValue(value: QueryNode, type: string): string {
    const literal = this.castLiteral(value, type);
    const membership = value.is_operator === true && BINARY_OPERATORS[String(value.name)]?.endsWith('IN') === true;
    const grouped = this.details.grouped.has(value) || membership;
    if (literal !== undefined && (!literal.isInteger || !grouped)) {
      return literal.isInteger ? literal.text : quoteText(literal.text);
    }
    const text = literal?.text ?? this.expression({ ...value, alias: undefined }, { indent: 0 });
    return grouped ? `(${text})` : text;
  }

  protected operator(name: string, args: readonly QueryNode[], place: Place): string | undefined {
    const { indent } = place;
    const operand = (item: QueryNode): string => this.expression(item, { indent, operand: true });
    const plain = (item: QueryNode): string => this.expression(item, { indent });
    const wrap = (text: string): string => place.operand === true ? `(${text})` : text;
    const [first, second] = args;
    if (args.length === 1) {
      if (name === 'negate') {
        const scalar = first!.type === 'Literal' && first!.value_type !== 'Tuple' && first!.value_type !== 'Array' &&
          !this.details.grouped.has(first!);
        return wrap(scalar ? `-(${plain(first!)})` : `-${operand(first!)}`);
      }
      if (name === 'not') return wrap(`NOT ${operand(first!)}`);
      if (name === 'isNull') return wrap(`${operand(first!)} IS NULL`);
      if (name === 'isNotNull') return wrap(`${operand(first!)} IS NOT NULL`);
    }
    if (args.length === 2) {
      const symbol = Object.hasOwn(BINARY_OPERATORS, name) ? BINARY_OPERATORS[name] : undefined;
      if (symbol !== undefined) {
        return wrap(`${operand(first!)} ${symbol} ${symbol.endsWith('IN') ? this.list(second!, indent) : operand(second!)}`);
      }
      if (name === 'arrayElement') return wrap(`${operand(first!)}[${plain(second!)}]`);
      if (name === 'tupleElement' && second!.type === 'Literal' && second!.value_type === 'UInt64') {
        const direct = first!.type !== 'Subquery' &&
          (first!.type !== 'Function' || first!.name === 'tuple' || first!.name === 'array');
        const left = operand(first!);
        const closed = direct || first!.type === 'Function' && (this.details.grouped.has(first!) || /^\(.*\)$/s.test(left));
        return wrap(`${closed ? left : `(${left})`}.${plain(second!)}`);
      }
      if (name === 'lambda') {
        const names = first!.type === 'Function' && first!.name === 'tuple' ? nodeList(first!.arguments) : [first!];
        const text = `${names.length === 1 ? plain(names[0]!) : `(${names.map(plain).join(', ')})`} -> ${operand(second!)}`;
        return place.operand === true || place.lambdaParentheses === true ? `(${text})` : text;
      }
    }
    if (args.length === 3 && /^(?:not)?i?like$/i.test(name) && BINARY_OPERATORS[name] !== undefined) {
      return wrap(`${operand(first!)} ${BINARY_OPERATORS[name]} ${operand(second!)} ESCAPE ${plain(args[2]!)}`);
    }
    if ((name === 'and' || name === 'or') && args.length >= 2) {
      return wrap(args.map(operand).join(name === 'and' ? ' AND ' : ' OR '));
    }
    if (name === 'array') return `[${this.expressions(args, indent - 1).join(', ')}]`;
    if (name === 'tuple' && args.length >= 2) return `(${this.expressions(args, indent - 1).join(', ')})`;
    return undefined;
  }

  /** The right side of IN. One value is always in parentheses there. */
  protected list(value: QueryNode, indent: number): string {
    const isCollection = value.type === 'Subquery' || value.type === 'Literal' &&
      (value.value_type === 'Tuple' || value.value_type === 'Array') ||
      value.type === 'Function' && (value.is_operator !== true || value.name === 'array' || value.name === 'tuple' ||
        value.name === 'CAST');
    if (isCollection && typeof value.alias !== 'string') return this.expression(value, { indent, operand: true });
    return `(${this.expression(value, { indent, bare: true })})`;
  }
}

/** Puts a formatted query on one line. Line breaks in names and strings are escaped, so every line break is a separator. */
export function singleLineQuery(formatted: string): string {
  return formatted.replace(/\n *( WITH TIES)/g, ' $1').replace(/(\n *\(UPDATE )/g, '$1 ').replaceAll(SPACE, ' ')
    .replace(/\(\n\s*/g, '(').replace(/\n\s*\)/g, ')').replace(/\n\s*/g, ' ');
}
