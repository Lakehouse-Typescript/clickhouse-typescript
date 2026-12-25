import { ClickHouseError } from '../error-definitions.js';
import { QueryFormatter } from './query-format.js';
import { isQueryNode, type QueryNode, type SetGroup, type SourceDetails } from './query-source.js';

/** A JSON value with exact integers. The order of the properties is the order in the text. */
export type QueryJson = string | number | bigint | boolean | null | readonly QueryJson[] | QueryJsonObject;
export interface QueryJsonObject {
  readonly [key: string]: QueryJson | undefined;
}

export function serializeQueryJson(value: QueryJson): string {
  if (typeof value === 'string') {
    return JSON.stringify(value).replace(/[/\u2028\u2029]/g, (character) =>
      character === '/' ? '\\/' : `\\u${character.charCodeAt(0).toString(16)}`);
  }
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value).replace('e+', 'e');
  if (Array.isArray(value)) return `[${value.map(serializeQueryJson).join(',')}]`;
  if (value === null || typeof value !== 'object') return String(value);
  const parts = Object.entries(value as QueryJsonObject).filter((entry): entry is [string, QueryJson] => entry[1] !== undefined);
  return `{${parts.map(([key, item]) => `${serializeQueryJson(key)}:${serializeQueryJson(item)}`).join(',')}}`;
}

export const OUTPUT_FLAGS = { is_outfile_append: false, is_outfile_truncate: false, is_into_outfile_with_stdout: false };

/** Reads the fields of a node and finds out if some of them were not read. */
export class Fields {
  private readonly rest: Map<string, unknown>;

  constructor(readonly node: QueryNode) {
    this.rest = new Map(Object.entries(node).filter(([key, value]) => key !== 'type' && value !== undefined));
  }

  take(key: string): unknown {
    const value = this.rest.get(key);
    this.rest.delete(key);
    return value;
  }

  text(key: string): string | undefined {
    const value = this.take(key);
    if (value !== undefined && typeof value !== 'string') throw unsupported(`${key} of ${String(this.node.type)}`);
    return value;
  }

  /** Only `true` is part of the JSON document. */
  flag(key: string): true | undefined {
    return this.take(key) === true ? true : undefined;
  }

  child(key: string): QueryNode | undefined {
    const value = this.take(key);
    if (value === undefined || value === null) return undefined;
    if (!isQueryNode(value)) throw unsupported(`${key} of ${String(this.node.type)}`);
    return value;
  }

  children(key: string): readonly QueryNode[] | undefined {
    const value = this.take(key);
    if (value === undefined || value === null) return undefined;
    const items = isQueryNode(value) && value.type === 'ExpressionList' ? value.children ?? [] : value;
    if (!Array.isArray(items) || !items.every(isQueryNode)) throw unsupported(`${key} of ${String(this.node.type)}`);
    return items;
  }

  end(result: QueryJsonObject): QueryJsonObject {
    const [key] = this.rest.keys();
    if (key !== undefined) throw unsupported(`${key} of ${String(this.node.type)}`);
    return result;
  }
}

function integerValue(text: string): QueryJsonObject {
  return { field_type: text.startsWith('-') ? 'Int64' : 'UInt64', value: BigInt(text) };
}

export function unsupported(name: string): ClickHouseError {
  return new ClickHouseError('NOT_IMPLEMENTED', `Function parseQueryToJSON does not support ${name}`);
}

/** Converts the syntax tree of a query to the JSON document of parseQueryToJSON. */
export class QueryJsonWriter {
  private readonly formatter: QueryFormatter;
  private inCodec = false;

  constructor(private readonly details: SourceDetails) {
    this.formatter = new QueryFormatter(details);
  }

  statement(query: QueryNode): QueryJsonObject {
    switch (query.type) {
      case 'SelectWithUnionQuery': case 'SelectIntersectExceptQuery': return this.query(query);
      case 'Explain': return this.explain(query);
      case 'Settings': return this.settings(query, true);
      case 'InsertQuery': return this.insert(query);
      default: return this.other(query);
    }
  }

  protected other(query: QueryNode): QueryJsonObject {
    throw unsupported(`queries of type ${String(query.type)}`);
  }

  protected list(items: readonly QueryNode[], convert = (item: QueryNode): QueryJsonObject =>
    this.expression(item)): QueryJsonObject {
    return { type: 'ExpressionList', ...(items.length > 0 ? { children: items.map(convert) } : {}) };
  }

  protected optionalList(items: readonly QueryNode[] | undefined): QueryJsonObject | undefined {
    return items === undefined ? undefined : this.list(items);
  }

  protected optional(value: QueryNode | undefined): QueryJsonObject | undefined {
    return value === undefined ? undefined : this.expression(value);
  }

  private output(fields: Fields): QueryJsonObject {
    const format = fields.text('format');
    const settings = fields.child('settings');
    fields.take('settings_before_format');
    const file = this.optional(fields.child('out_file'));
    return {
      out_file: file,
      format_ast: format === undefined ? undefined : { type: 'Identifier', name: format },
      settings_ast: settings === undefined ? undefined : this.settings(settings),
      ...OUTPUT_FLAGS, is_outfile_truncate: fields.flag('outfile_truncate') ?? false,
    };
  }

  private query(query: QueryNode): QueryJsonObject {
    const fields = new Fields(query);
    const selects = fields.children('selects') ?? [];
    fields.take('union_mode');
    fields.take('operator');
    const group = this.details.sets.get(query);
    if (group === undefined && selects.length !== 1) throw unsupported('this set operation');
    const output = this.output(fields);
    return fields.end(group !== undefined ? this.setGroup(group, output) : this.union([this.select(selects[0]!)], [], output));
  }

  private union(selects: readonly QueryJsonObject[], operators: readonly string[],
    output: QueryJsonObject = OUTPUT_FLAGS): QueryJsonObject {
    return {
      type: 'SelectWithUnionQuery', union_mode: 'UNION_DEFAULT',
      list_of_modes: operators.length === 0 ? undefined : operators.map((name) => {
        const [operator, mode = 'DEFAULT'] = name.split(' ');
        return `${operator!}_${mode}`;
      }),
      list_of_selects: { type: 'ExpressionList', children: selects }, ...output,
    };
  }

  private setGroup(group: SetGroup, output?: QueryJsonObject): QueryJsonObject {
    const items = group.items.map((item) => 'operators' in item && Array.isArray(item.operators)
      ? this.setGroup(item as SetGroup) : this.select(item as QueryNode));
    return this.union(items, group.operators, output);
  }

  private select(query: QueryNode): QueryJsonObject {
    if (query.type !== 'SelectQuery') return this.query(query);
    const fields = new Fields(query);
    const flag = (name: string): Record<string, true | undefined> => ({ [name]: fields.flag(name) });
    const limitBy = fields.child('limit_by');
    const withItems = fields.children('with');
    // The parser repeats the WITH of the first query of a UNION in the other queries.
    const ownWith = fields.take('with_trailing') === true ? undefined : withItems;
    const settings = fields.child('settings');
    const from = fields.child('from');
    const sets = fields.flag('group_by_with_grouping_sets');
    const orderByAll = fields.flag('order_by_all');
    const sorting = fields.children('order_by');
    const order = orderByAll !== true ? sorting : (sorting ?? [{ type: 'OrderByElement', direction: 'ASC' }])
      .map((item) => ({ ...item, expression: { type: 'Identifier', name: 'all' } }));
    const window = fields.children('window');
    const interpolate = fields.children('interpolate');
    const limits = limitBy === undefined ? undefined : new Fields(limitBy);
    const by = limits?.children('by') ?? [];
    const aliases = (ownWith ?? []).flatMap((item) => isQueryNode(item.aliases) ? new Fields(item.aliases).children('children') ??
      [] : []);
    const result: QueryJsonObject = {
      type: 'SelectQuery',
      ...flag('distinct'),
      group_by_with_totals: fields.flag('group_by_with_totals'),
      ...flag('group_by_with_rollup'), ...flag('group_by_with_cube'), group_by_with_grouping_sets: sets, ...flag('group_by_all'),
      order_by_all: orderByAll, limit_by_all: limitBy !== undefined && by.length === 0 ? true : undefined,
      ...flag('limit_with_ties'), ...flag('recursive_with'),
      with: ownWith === undefined ? undefined : this.list(ownWith,
        (item) => item.type === 'WithElement' ? this.withElement(item) : this.expression(item)),
      select: this.list(fields.children('select') ?? []),
      tables: from === undefined ? undefined : this.tables(from),
      prewhere: this.optional(fields.child('prewhere')),
      where: this.optional(fields.child('where')),
      group_by: this.groupBy(fields.children('group_by'), sets === true),
      having: this.optional(fields.child('having')),
      window: window === undefined ? undefined : this.list(window, (item) => {
        const element = new Fields(item);
        return element.end({ type: 'WindowListElement', name: element.text('name'),
          definition: this.window(element.child('definition')!) });
      }),
      qualify: this.optional(fields.child('qualify')),
      order_by: order === undefined ? undefined : this.list(order, (item) => this.order(item)),
      limit_by_offset: this.optional(limits?.child('offset')),
      limit_by_length: this.optional(limits?.child('length')),
      limit_by: limitBy === undefined ? undefined : this.list(by),
      limit_offset: this.optional(fields.child('offset')),
      limit_length: this.optional(fields.child('limit')),
      settings: settings === undefined ? undefined : this.settings(settings),
      interpolate: interpolate === undefined ? undefined : this.list(interpolate, (item) => {
        const element = new Fields(item);
        return element.end({ type: 'InterpolateElement', column: element.text('column'),
          expr: this.expression(element.child('expr')!) });
      }),
      cte_aliases: aliases.length === 0 ? undefined : this.list(aliases),
    };
    limits?.end(result);
    return fields.end(result);
  }

  private groupBy(items: readonly QueryNode[] | undefined, isSets: boolean): QueryJsonObject | undefined {
    if (items === undefined || !isSets) return this.optionalList(items);
    return this.list(items, (item) => this.list(item.type === 'ExpressionList' ? new Fields(item).children('children') ??
      [] : [item]));
  }

  private withElement(item: QueryNode): QueryJsonObject {
    const fields = new Fields(item);
    return fields.end({
      type: 'WithElement', name: fields.text('name'), is_materialized: fields.flag('materialized'),
      subquery: this.expression(fields.child('subquery')!), aliases: this.optionalList(fields.children('aliases')),
    });
  }

  private tables(from: QueryNode): QueryJsonObject {
    const fields = new Fields(from);
    return fields.end({
      type: 'TablesInSelectQuery',
      children: (fields.children('children') ?? []).map((item) => {
        const element = new Fields(item);
        const join = element.child('table_join');
        const arrayJoin = element.child('array_join');
        const table = element.child('table_expression');
        return element.end({
          type: 'TablesInSelectQueryElement',
          table_join: join === undefined ? undefined : this.join(join),
          array_join: arrayJoin === undefined ? undefined : this.arrayJoin(arrayJoin),
          table_expression: table === undefined ? undefined : this.table(table),
        });
      }),
    });
  }

  private join(join: QueryNode): QueryJsonObject {
    const fields = new Fields(join);
    return fields.end({
      type: 'TableJoin', locality: fields.text('locality'), strictness: fields.text('strictness'), kind: fields.text('kind'),
      using_expression_list: this.optionalList(fields.children('using')), on_expression: this.optional(fields.child('on')),
    });
  }

  private arrayJoin(join: QueryNode): QueryJsonObject {
    const fields = new Fields(join);
    return fields.end({
      type: 'ArrayJoin', kind: fields.text('kind') === 'LEFT' ? 'Left' : 'Inner',
      expression_list: this.list(fields.children('expressions') ?? []),
    });
  }

  private table(table: QueryNode): QueryJsonObject {
    const fields = new Fields(table);
    const ratio = (key: string): QueryJsonObject | undefined => {
      const value = fields.child(key);
      if (value === undefined) return undefined;
      const parts = new Fields(value);
      return parts.end({ type: 'SampleRatio', numerator: parts.text('numerator'), denominator: parts.text('denominator') });
    };
    return fields.end({
      type: 'TableExpression', final: fields.flag('final'),
      database_and_table_name: this.optional(fields.child('database_and_table_name')),
      table_function: this.optional(fields.child('table_function')),
      subquery: this.optional(fields.child('subquery')),
      sample_size: ratio('sample_size'), sample_offset: ratio('sample_offset'),
      column_aliases: this.optionalList(fields.children('column_aliases')),
    });
  }

  private order(item: QueryNode): QueryJsonObject {
    const fields = new Fields(item);
    const direction = fields.text('direction') === 'DESC' ? -1n : 1n;
    const nullsFirst = fields.take('nulls_first');
    return fields.end({
      type: 'OrderByElement', direction,
      nulls_direction: nullsFirst === undefined ? direction : nullsFirst === true ? -direction : direction,
      nulls_direction_was_explicitly_specified: nullsFirst === undefined ? undefined : true,
      with_fill: fields.flag('with_fill'),
      expression: this.expression(fields.child('expression')!),
      collation: this.optional(fields.child('collation')),
      fill_from: this.optional(fields.child('fill_from')), fill_to: this.optional(fields.child('fill_to')),
      fill_step: this.optional(fields.child('fill_step')), fill_staleness: this.optional(fields.child('fill_staleness')),
    });
  }

  private window(definition: QueryNode): QueryJsonObject {
    const fields = new Fields(definition);
    const order = fields.children('order_by');
    const frame = fields.text('frame_type');
    const bound = (key: 'begin' | 'end'): QueryJsonObject => {
      const value = fields.child(`frame_${key}`);
      if (value === undefined) throw unsupported('this window frame');
      const parts = new Fields(value);
      return parts.end({
        [`frame_${key}_type`]: value.type, [`frame_${key}_offset`]: this.optional(parts.child('offset')),
        [`frame_${key}_preceding`]: parts.flag('preceding') ?? false,
      });
    };
    return fields.end({
      type: 'WindowDefinition', parent_window_name: fields.text('parent_window_name'),
      partition_by: this.optionalList(fields.children('partition_by')),
      order_by: order === undefined ? undefined : this.list(order, (item) => this.order(item)),
      ...(frame === undefined ? {} : { frame_is_default: false, frame_type: frame, ...bound('begin'), ...bound('end') }),
    });
  }

  settings(settings: QueryNode, isStatement = false): QueryJsonObject {
    const fields = new Fields(settings);
    const changes = Object.entries((fields.take('changes') ?? {}) as Readonly<Record<string, unknown>>)
      .map(([name, value]) => {
        const literal = this.details.settings.get(settings)?.get(name);
        return { name, value: literal === undefined ? this.settingValue(value) : this.literalValue(literal) };
      });
    const defaults = fields.take('default_settings') as readonly string[] | undefined;
    return fields.end({
      type: 'SetQuery', is_standalone: isStatement ? true : undefined, changes: changes.length === 0 ? undefined : changes,
      default_settings: defaults,
    });
  }

  private settingValue(value: unknown): QueryJson {
    if (typeof value === 'string') {
      if (/^-?\d+$/.test(value)) return integerValue(value);
      if (/^-?\d+\.\d+$/.test(value)) return { field_type: 'Float64', value: Number(value) };
      return { field_type: 'String', value };
    }
    if (typeof value === 'number') {
      return Number.isInteger(value) ? integerValue(String(BigInt(value))) : { field_type: 'Float64', value };
    }
    if (typeof value === 'boolean') return { field_type: 'Bool', value };
    if (value === null) return { field_type: 'Null', value: null };
    if (isQueryNode(value) && value.type === 'QueryParameter') {
      return { field_type: 'CustomType', value: `CustomType_('AST', '{${String(value.name)}:${String(value.param_type)}}')` };
    }
    throw unsupported('this value of a setting');
  }

  private literalValue(value: QueryNode): QueryJsonObject {
    const type = String(value.value_type);
    switch (type) {
      case 'UInt64': case 'Int64': return { field_type: type, value: BigInt(String(value.value)) };
      case 'Float64': {
        const names: Readonly<Record<string, QueryJson>> = { inf: '+Inf', '-inf': '-Inf', nan: 'nan', '-nan': 'nan', '-0': -0 };
        const number = Number(value.value);
        const special = typeof value.nonfinite === 'string' ? names[value.nonfinite]
          : Number.isNaN(number) ? 'nan' : Number.isFinite(number) ? number : number > 0 ? '+Inf' : '-Inf';
        if (special === undefined) throw unsupported('this number');
        return { field_type: type, value: special };
      }
      case 'String': return { field_type: type, value: String(value.value) };
      case 'Bool': return { field_type: type, value: value.value === true };
      case 'Null': return { field_type: type, value: null };
      case 'Array': case 'Tuple':
        return { field_type: type, value: (value.value as readonly QueryNode[]).map((item) => this.literalValue(item)) };
      default: throw unsupported(`literals of type ${type}`);
    }
  }

  private identifier(value: QueryNode, type: string): QueryJsonObject {
    const fields = new Fields(value);
    const database = fields.take('database');
    const name = fields.take('name');
    const own = fields.take('name_parts') as readonly unknown[] | undefined;
    const parts = own ?? (database === undefined ? [name] : [database, name]);
    const names = parts.map((part) => isQueryNode(part) ? '' : String(part));
    const parameters = parts.filter(isQueryNode);
    const isJoined = parameters.length === 0;
    return fields.end({
      type, name: isJoined ? names.join('.') : '', name_parts: parts.length > 1 ? names : undefined, alias: fields.text('alias'),
      children: isJoined ? undefined : parameters.map((item) => this.parameter(new Fields(item))),
    });
  }

  private parameter(fields: Fields): QueryJsonObject {
    return fields.end({ type: 'QueryParameter', name: fields.text('name'), param_type: fields.text('param_type'),
      alias: fields.text('alias') });
  }

  expression(value: QueryNode): QueryJsonObject {
    const fields = new Fields(value);
    switch (value.type) {
      case 'Literal': return { type: 'Literal', value: this.literalValue(value), alias: fields.text('alias') };
      case 'Identifier': case 'TableIdentifier': return this.identifier(value, value.type);
      case 'Settings': return this.settings(value);
      case 'QueryParameter':
        if (value.param_type !== 'Identifier') return this.parameter(fields);
        return { type: 'Identifier', name: '', alias: fields.text('alias'), children: [this.parameter(fields)] };
      case 'Function': return this.function(fields);
      case 'Subquery':
        return fields.end({ type: 'Subquery', alias: fields.text('alias'), children: [this.statement(fields.child('query')!)] });
      case 'SelectWithUnionQuery': case 'SelectIntersectExceptQuery': case 'Explain': return this.statement(value);
      case 'Asterisk': return fields.end({ type: 'Asterisk', expression: this.optional(fields.child('expression')),
        transformers: this.transformers(fields) });
      case 'QualifiedAsterisk':
        return fields.end({ type: 'QualifiedAsterisk', qualifier: this.expression(fields.child('qualifier')!),
          transformers: this.transformers(fields) });
      case 'ColumnsRegexpMatcher':
        return fields.end({ type: value.type, pattern: fields.text('pattern'), transformers: this.transformers(fields) });
      case 'ColumnsListMatcher':
        return fields.end({ type: value.type, column_list: this.optionalList(fields.children('columns')),
          transformers: this.transformers(fields) });
      default: throw unsupported(`expressions of type ${String(value.type)}`);
    }
  }

  private transformers(fields: Fields): QueryJsonObject | undefined {
    const value = fields.take('transformers');
    if (value === undefined) return undefined;
    const items = isQueryNode(value) ? new Fields(value).children('children') ?? [] : value as readonly QueryNode[];
    return { type: 'ColumnsTransformerList', children: items.map((item) => this.transformer(item)) };
  }

  private transformer(item: QueryNode): QueryJsonObject {
    const fields = new Fields(item);
    const strict = fields.flag('is_strict');
    switch (item.type) {
      case 'ColumnsExceptTransformer':
        return fields.end({ type: item.type, is_strict: strict, pattern: fields.text('pattern'),
          children: fields.children('columns')?.map((column) => this.expression(column)) });
      case 'ColumnsReplaceTransformer':
        return fields.end({
          type: item.type, is_strict: strict,
          children: (fields.children('replacements') ?? []).map((replacement) => {
            const parts = new Fields(replacement);
            return parts.end({
              type: 'ColumnsReplaceTransformerReplacement', name: parts.text('name'),
              children: [this.expression(parts.child('expression')!)],
            });
          }),
        });
      case 'ColumnsApplyTransformer':
        return fields.end({
          type: item.type, func_name: fields.text('func_name'), parameters: this.optionalList(fields.children('parameters')),
          lambda: this.optional(fields.child('lambda')), lambda_arg: fields.text('lambda_arg'),
        });
      default: throw unsupported(`${String(item.type)}`);
    }
  }

  private function(fields: Fields): QueryJsonObject {
    const args = fields.children('arguments') ?? [];
    if (fields.node.name === 'array' && fields.node.is_operator === true && args.length === 0) {
      return { type: 'Literal', value: { field_type: 'Array', value: [] }, alias: fields.text('alias') };
    }
    const definition = fields.child('window_definition');
    const parameters = fields.children('parameters');
    const noParentheses = fields.flag('no_parens');
    const kind = fields.text('kind');
    // Engines and codecs are written without the parentheses if they have no arguments.
    const isPlain = noParentheses === true || kind === 'TABLE_ENGINE' || kind === 'DATABASE_ENGINE' || this.inCodec;
    const type = args[1]?.value_type === 'String' ? String(args[1].value) : undefined;
    const cast = fields.node.name === 'CAST' && type !== undefined ? this.formatter.castLiteral(args[0]!, type) : undefined;
    const convert = (item: QueryNode): QueryJsonObject => {
      if (cast === undefined || item !== args[0]) return this.expression(item);
      const value = cast.isInteger ? integerValue(cast.text) : { field_type: 'String', value: cast.text };
      return { type: 'Literal', value, alias: item.alias as string | undefined };
    };
    const { inCodec } = this;
    this.inCodec = kind === 'CODEC';
    const list = this.list(args, convert);
    this.inCodec = inCodec;
    return fields.end({
      type: 'Function', name: fields.text('name'), arguments: isPlain && args.length === 0 ? undefined : list,
      parameters: parameters === undefined ? undefined : this.list(parameters),
      is_operator: fields.flag('is_operator'), no_empty_args: isPlain ? true : undefined,
      is_lambda_function: fields.flag('is_lambda_function'),
      window_definition: definition === undefined ? undefined : this.window(definition),
      window_name: fields.text('window_name'), is_window_function: fields.flag('is_window_function'),
      nulls_action: fields.text('nulls_action')?.replace(' ', '_'),
      kind, alias: fields.text('alias'),
    });
  }

  private explain(query: QueryNode): QueryJsonObject {
    const fields = new Fields(query);
    const kind = fields.text('kind') ?? 'EXPLAIN';
    const settings = fields.child('settings');
    const inner = fields.child('query');
    const format = fields.text('format');
    return fields.end({
      type: 'ExplainQuery', kind: kind.startsWith('EXPLAIN') ? kind : `EXPLAIN ${kind}`,
      settings: settings === undefined ? undefined : this.settings(settings),
      query: inner === undefined ? undefined : this.statement(inner),
      format_ast: format === undefined ? undefined : { type: 'Identifier', name: format }, ...OUTPUT_FLAGS,
    });
  }

  private insert(query: QueryNode): QueryJsonObject {
    const fields = new Fields(query);
    const settings = fields.child('settings');
    const select = fields.child('select');
    const columns = fields.children('columns');
    return fields.end({
      type: 'InsertQuery', database: this.optional(fields.child('database')), table: this.optional(fields.child('table')),
      table_function: this.optional(fields.child('table_function')), partition_by: this.optional(fields.child('partition_by')),
      format: fields.text('format'), columns: this.optionalList(columns),
      settings_ast: settings === undefined ? undefined : this.settings(settings),
      select: select === undefined ? undefined : this.statement(select),
      infile: this.optional(fields.child('infile')), compression: this.optional(fields.child('compression')),
    });
  }
}
