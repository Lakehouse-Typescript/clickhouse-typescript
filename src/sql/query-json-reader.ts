import { ClickHouseError } from '../error-definitions.js';
import type { QueryNode, SetGroup, SourceDetails } from './query-source.js';

interface JsonNode {
  readonly [key: string]: unknown;
}

/** What the reader makes of a property. An integer keeps its digits, because it can have more than 53 bits. */
type FieldKind = 'node' | 'list' | 'text' | 'flag' | 'integer' | 'value';

/**
 * The properties of each node type as "name:kind" or "name>name in the syntax tree:kind".
 * Properties that repeat what others say are in `ignored`.
 */
const NODES: Readonly<Record<string, { readonly type?: string; readonly fields: string; readonly ignored?: string }>> = {
  SelectQuery: {
    fields: 'distinct:flag group_by_with_totals:flag group_by_with_rollup:flag group_by_with_cube:flag group_by_with_grouping_sets:flag ' +
      'group_by_all:flag order_by_all:flag limit_with_ties:flag recursive_with:flag with:list select:list tables>from:node prewhere:node ' +
      'where:node group_by:list having:node window:list qualify:node order_by:list limit_offset>offset:node limit_length>limit:node ' +
      'settings:node interpolate:list limit_by_all:flag limit_by_offset:node limit_by_length:node limit_by:list',
    ignored: 'cte_aliases',
  },
  Function: {
    fields: 'name:text arguments:list parameters:list is_operator:flag no_empty_args>no_parens:flag is_lambda_function:flag ' +
      'window_definition:node window_name:text is_window_function:flag nulls_action:text kind:text alias:text',
  },
  QueryParameter: { fields: 'name:text param_type:text alias:text' },
  Asterisk: { fields: 'expression:node transformers:list' },
  QualifiedAsterisk: { fields: 'qualifier:node transformers:list' },
  ColumnsRegexpMatcher: { fields: 'pattern:text transformers:list' },
  ColumnsListMatcher: { fields: 'column_list>columns:list transformers:list' },
  ColumnsExceptTransformer: { fields: 'is_strict:flag pattern:text children>columns:list' },
  ColumnsReplaceTransformer: { fields: 'is_strict:flag children>replacements:list' },
  ColumnsReplaceTransformerReplacement: { fields: 'name:text children>expression:node' },
  ColumnsApplyTransformer: { fields: 'func_name:text parameters:list lambda:node lambda_arg:text' },
  TablesInSelectQuery: { fields: 'children:list' },
  TablesInSelectQueryElement: { fields: 'table_join:node array_join:node table_expression:node' },
  TableJoin: { fields: 'locality:text strictness:text kind:text using_expression_list>using:list on_expression>on:node' },
  ArrayJoin: { fields: 'kind:text expression_list>expressions:list' },
  TableExpression: {
    fields: 'final:flag database_and_table_name:node table_function:node subquery:node sample_size:node sample_offset:node column_aliases:list',
  },
  SampleRatio: { fields: 'numerator:text denominator:text' },
  WithElement: { fields: 'name:text is_materialized>materialized:flag subquery:node aliases:list' },
  OrderByElement: {
    fields: 'direction:integer nulls_direction:integer nulls_direction_was_explicitly_specified:flag with_fill:flag expression:node ' +
      'collation:node fill_from:node fill_to:node fill_step:node fill_staleness:node',
  },
  InterpolateElement: { fields: 'column:text expr:node' },
  WindowListElement: { fields: 'name:text definition:node' },
  WindowDefinition: {
    fields: 'parent_window_name:text partition_by:list order_by:list frame_type:text frame_begin_type:text frame_begin_offset:node ' +
      'frame_begin_preceding:flag frame_end_type:text frame_end_offset:node frame_end_preceding:flag',
    ignored: 'frame_is_default',
  },
  Subquery: { fields: 'alias:text children>query:node' },
  ExplainQuery: { type: 'Explain', fields: 'kind:text settings:node query:node format_ast>format:text' },
  InsertQuery: {
    fields: 'database:node table:node table_function:node partition_by:node format:text columns:list settings_ast>settings:node select:node ' +
      'infile:node compression:node',
  },
  CreateQuery: {
    fields: 'database_ast>database:node table_ast>table:node cluster:text as_database:text as_table:text is_temporary>temporary:flag ' +
      'if_not_exists:flag is_ordinary_view:flag is_materialized_view:flag is_populate:flag is_create_empty:flag is_clone_as:flag ' +
      'replace_view:flag uuid:text is_dictionary:flag replace_table:flag create_or_replace:flag columns_list:node storage:node ' +
      'aliases_list>aliases:list comment:node dictionary_attributes_list>dictionary_attributes:list dictionary:node select:node ' +
      'as_table_function:node targets:node refresh_strategy>refresh:node format_ast>format:text settings_ast>settings:node',
    ignored: 'database table has_uuid has_uuid_clause',
  },
  CreateSQLFunctionQuery: {
    type: 'CreateFunctionQuery', fields: 'or_replace:flag if_not_exists:flag cluster:text function_name:node function_core:node',
  },
  'Columns definition': { type: 'Columns', fields: 'columns:list indices:list constraints:list projections:list' },
  ColumnDeclaration: {
    fields: 'name:text null_modifier:value default_specifier:text ephemeral_default:flag primary_key_specifier:flag data_type:node ' +
      'default_expression:node comment:node codec:node statistics_desc>statistics:node ttl:node collation:node settings:node',
  },
  Collation: { fields: 'collation>name:text' },
  DataType: { fields: 'name:text arguments:list' },
  TupleDataType: { fields: 'name:text arguments:list element_names:value' },
  EnumDataType: { fields: 'name:text values:value' },
  NameTypePair: { fields: 'name:text name_type>data_type:node' },
  IndexDeclaration: { type: 'Index', fields: 'name:text granularity:integer expression:node index_type:node' },
  ConstraintDeclaration: { type: 'Constraint', fields: 'name:text constraint_type:text expr>expression:node' },
  ProjectionDeclaration: { type: 'Projection', fields: 'name:text query:node' },
  ProjectionSelectQuery: { fields: 'with:list select:list group_by:list order_by:list' },
  Storage: { fields: 'engine:node partition_by:node primary_key:node order_by:node sample_by:node ttl_table:node settings:node' },
  StorageOrderByElement: { fields: 'direction:integer children>expression:node' },
  TTLElement: {
    fields: 'mode:text destination_type:text destination_name:text if_exists:flag ttl_expr>ttl:node where_expr>where:node ' +
      'group_by_key:list group_by_assignments:list recompression_codec:node',
  },
  Assignment: { fields: 'column_name>column:text children>expression:node' },
  RefreshStrategy: { fields: 'schedule_kind:text period:node offset:node spread:node settings:node dependencies:list append:flag' },
  DictionaryAttributeDeclaration: {
    fields: 'name:text attr_type>data_type:node default_value:node expression:node hierarchical:flag bidirectional:flag injective:flag ' +
      'is_object_id:flag',
  },
  Dictionary: { fields: 'primary_key:list source:node lifetime:node layout:node range:node dict_settings>settings:node' },
  FunctionWithKeyValueArguments: { fields: 'name:text elements:list', ignored: 'has_brackets' },
  Pair: { type: 'pair', fields: 'first>key:text second>value:node', ignored: 'second_with_brackets' },
  DictionaryLifetime: { fields: 'min_sec:integer max_sec:integer' },
  DictionaryLayout: { fields: 'layout_type:text has_brackets:value parameters:list' },
  DictionaryRange: { fields: 'min_attr_name:text max_attr_name:text' },
  AlterQuery: {
    fields: 'database_ast>database:node table_ast>table:node cluster:text alter_object:text command_list>commands:list settings_ast>settings:node ' +
      'format_ast>format:text',
    ignored: 'database table',
  },
  AlterCommand: {
    fields: 'command_type:text detach:flag part:flag clear_column:flag clear_index:flag clear_statistics:flag clear_projection:flag ' +
      'if_not_exists:flag if_exists:flag first:flag replace:flag from_database:text from_table:text move_destination_type:text ' +
      'move_destination_name:text to_database:text to_table:text from:text with_name:text remove_property:text ' +
      'col_decl>column_declaration:node column:node order_by:node sample_by:node index_decl>index_declaration:node index:node ' +
      'constraint_decl>constraint_declaration:node constraint:node projection_decl>projection_declaration:node projection:node ' +
      'partition:node predicate:node update_assignments>assignments:list comment:node ttl:node settings_changes:node settings_resets:node ' +
      'select:node rename_to:node refresh:node',
  },
  DropQuery: {
    fields: 'database_ast>database:node table_ast>table:node cluster:text kind:text if_exists:flag if_empty:flag has_all:flag ' +
      'has_tables:flag like:text not_like:flag case_insensitive_like:flag is_dictionary:flag is_view:flag sync:flag permanently:flag ' +
      'database_and_tables:node is_temporary>temporary:flag format_ast>format:text settings_ast>settings:node',
    ignored: 'database table',
  },
  OptimizeQuery: {
    fields: 'cluster:text database:node table:node partition:node final:flag deduplicate:flag deduplicate_by_columns:node ' +
      'settings_ast>settings:node cleanup:flag',
  },
  DeleteQuery: { fields: 'cluster:text database:node table:node partition:node predicate:node settings_ast>settings:node' },
  UpdateQuery: { fields: 'table:node assignments:list predicate:node' },
  UseQuery: { fields: 'database:node' },
  RenameQuery: {
    type: 'Rename', fields: 'exchange:flag database:flag dictionary:flag cluster:text elements:value settings_ast>settings:node',
    ignored: 'rename_if_cannot_exchange',
  },
  TransactionControl: { fields: 'action:text snapshot:integer' },
  CheckTableQuery: { type: 'CheckQuery', fields: 'database:node table:node partition:node settings_ast>settings:node' },
  KillQueryQuery: { fields: 'kill_type:text where_expression>where:node sync:flag test:flag cluster:text format_ast>format:text' },
  ShowTablesQuery: {
    type: 'ShowTables',
    fields: 'databases:flag dictionaries:flag clusters:flag settings>show_settings:flag like:text not_like:flag from:node',
  },
  SystemQuery: {
    type: 'SYSTEM', fields: 'query_type>system_type:text database:node table:node cluster:text replica:text ' +
      'sync_replica_mode:text src_replicas:value',
    ignored: 'children',
  },
};

/** Other queries that the server can read. */
const OTHER_NODES = new Set([
  'BackupQuery', 'CreateIndexQuery', 'DropIndexQuery', 'ShowColumnsQuery', 'ShowIndexesQuery', 'QualifiedColumnsListMatcher',
  'QualifiedColumnsRegexpMatcher',
]);

/** These are only properties of query nodes. Writing to a file with other options than TRUNCATE is not supported. */
const OUTPUT_FIELDS = new Set(['is_outfile_append', 'is_outfile_truncate', 'is_into_outfile_with_stdout']);

const INTERVALS: readonly (readonly [string, string, bigint])[] = [
  ['months', 'Year', 12n], ['months', 'Month', 1n],
  ['seconds', 'Week', 604800n], ['seconds', 'Day', 86400n], ['seconds', 'Hour', 3600n], ['seconds', 'Minute', 60n],
  ['seconds', 'Second', 1n],
];

function invalid(message: string): ClickHouseError {
  return new ClickHouseError('BAD_ARGUMENTS', `${message} during AST JSON deserialization`);
}

function unsupported(name: string): ClickHouseError {
  return new ClickHouseError('NOT_IMPLEMENTED', `Function formatQueryFromJSON does not support ${name}`);
}

function isObject(value: unknown): value is JsonNode {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Parses JSON with exact integers: they become bigint. */
function parseJson(text: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { readonly source?: string }): unknown =>
    typeof value === 'number' && context?.source !== undefined && /^-?\d+$/.test(context.source) && context.source !== '-0'
      ? BigInt(context.source) : value;
  try {
    return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
  } catch (error) {
    const reason = text.trim() === '' ? 'error: 1: unexpected end of data' : (error as Error).message.includes('after JSON')
      ? 'Excess characters found after JSON end' : 'Attempt to set value on an empty stack';
    throw new ClickHouseError('BAD_ARGUMENTS', `Failed to parse JSON for AST deserialization: JSON Exception: ${reason}`);
  }
}

/** Reads the JSON document of parseQueryToJSON into a syntax tree. */
export class QueryJsonReader {
  readonly details: SourceDetails & {
    readonly sets: Map<QueryNode, SetGroup>;
    readonly settings: Map<QueryNode, ReadonlyMap<string, QueryNode>>;
  } = { grouped: new Set(), literals: new Map(), sets: new Map(), settings: new Map() };

  read(text: string): QueryNode {
    const value = parseJson(text);
    if (value === null || typeof value !== 'object') {
      throw new ClickHouseError('BAD_ARGUMENTS',
        'Failed to parse JSON for AST deserialization: JSON Exception: Attempt to set value on an empty stack');
    }
    if (!isObject(value)) {
      throw new ClickHouseError('BAD_ARGUMENTS', 'Expected a JSON object for AST deserialization, got a different type');
    }
    return this.node(value);
  }

  private node(json: JsonNode): QueryNode {
    if (json.type === undefined) {
      throw new ClickHouseError('BAD_ARGUMENTS', "JSON object missing 'type' field for AST deserialization");
    }
    const type = String(json.type);
    switch (type) {
      case 'Literal': return this.literal(json);
      case 'Identifier': case 'TableIdentifier': return this.identifier(json, type);
      case 'ExpressionList': return { type, children: this.items(json.children, 'children') };
      case 'ColumnsTransformerList': return { type: 'ExpressionList', children: this.items(json.children, 'children') };
      case 'SelectWithUnionQuery': return this.union(json);
      case 'SetQuery': case 'DictionarySettings': return this.settings(json);
      case 'TimeInterval': return this.interval(json);
      case 'ViewTargets': return this.targets(json);
      case 'Partition': return this.partition(json);
      default: break;
    }
    const definition = NODES[type];
    if (OTHER_NODES.has(type)) throw unsupported(`nodes of type ${type}`);
    if (definition === undefined) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Unknown AST node type in JSON: '${type}'`);
    }
    const fields = this.fields(json, definition.fields, definition.ignored ?? '');
    // The names can be given as text only.
    for (const key of ['database', 'table']) {
      const name = json[key];
      if (typeof name === 'string' && name !== '' && fields[key] === undefined) fields[key] = { type: 'Identifier', name };
    }
    return this.finish(type, { type: definition.type ?? type, ...fields });
  }

  private fields(json: JsonNode, specification: string, ignored: string): Record<string, unknown> {
    const known = new Map(specification.split(' ').map((item) => {
      const [names, kind] = item.split(':');
      const [name, target] = names!.split('>');
      return [name!, [target ?? name!, kind as FieldKind]] as const;
    }));
    const skipped = new Set(ignored.split(' '));
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(json)) {
      if (key === 'type' || skipped.has(key)) continue;
      const field = known.get(key);
      if (field !== undefined) {
        const converted = this.value(value, key, field[1]);
        if (converted !== undefined) result[field[0]] = converted;
      } else if (value !== false) {
        throw unsupported(`"${key}" of ${String(json.type)}`);
      }
    }
    return result;
  }

  private value(value: unknown, key: string, kind: FieldKind): unknown {
    switch (kind) {
      case 'flag': return value === true ? true : undefined;
      case 'value': return value;
      case 'integer': return String(value);
      case 'text':
        // The name of a format or a collation is an identifier.
        if (isObject(value) && value.type === 'Identifier') return this.text(value.name, 'name');
        return this.text(value, key);
      case 'node': return this.child(value, key);
      default: return this.list(value, key);
    }
  }

  private text(value: unknown, key: string): string {
    if (typeof value !== 'string') throw invalid(`Expected a string for key '${key}'`);
    return value;
  }

  private child(value: unknown, key: string): QueryNode {
    // Some nodes have one child in an array.
    const item: unknown = Array.isArray(value) && value.length === 1 ? value[0] : value;
    if (!isObject(item)) throw invalid(`Expected JSON object for key '${key}'`);
    return this.node(item);
  }

  private items(value: unknown, key: string): readonly QueryNode[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw invalid(`'${key}' is not a JSON array`);
    return value.map((item, index) => {
      if (!isObject(item)) throw invalid(`Null element at index ${index} in '${key}' array`);
      return this.node(item);
    });
  }

  private list(value: unknown, key: string): readonly QueryNode[] {
    if (Array.isArray(value)) return value.map((item) => this.child(item, key));
    if (!isObject(value)) throw invalid(`Expected JSON object for key '${key}'`);
    if (value.type === 'ExpressionList' || value.type === 'ColumnsTransformerList') return this.items(value.children, 'children');
    // The sorting key of a projection is one expression or a tuple.
    if (key !== 'order_by') throw invalid(`Unexpected node type for key '${key}'`);
    const node = this.node(value);
    return node.type === 'Function' && node.name === 'tuple' ? node.arguments as readonly QueryNode[] : [node];
  }

  /** Changes the properties that have another form in the syntax tree. */
  private finish(type: string, node: Record<string, unknown>): QueryNode {
    switch (type) {
      case 'Function':
        if (typeof node.name !== 'string' || node.name === '') {
          throw new ClickHouseError('BAD_ARGUMENTS', "Empty 'name' for ASTFunction");
        }
        if (typeof node.nulls_action === 'string') node.nulls_action = node.nulls_action.replace('_', ' ');
        node.arguments ??= [];
        return node;
      case 'QueryParameter':
        if (node.param_type === undefined || node.param_type === '') {
          throw invalid("A query parameter must have a non-empty 'param_type'");
        }
        return node;
      case 'Subquery':
        if (node.query === undefined) {
          throw new ClickHouseError('BAD_ARGUMENTS',
            "ASTSubquery JSON must have exactly one child when 'cte_name' is empty, got 0");
        }
        return node;
      case 'SelectQuery': {
        if (node.select === undefined) throw invalid('Missing SELECT list');
        const { limit_by: by, limit_by_length: length, limit_by_offset: offset, limit_by_all: _, ...rest } = node;
        return length === undefined ? rest : { ...rest, limit_by: { length, offset, by: by ?? [] } };
      }
      case 'ArrayJoin': return { ...node, kind: String(node.kind).toUpperCase() };
      case 'ColumnsReplaceTransformerReplacement': return { ...node, type: 'ColumnsReplaceTransformer::Replacement' };
      case 'OrderByElement': case 'StorageOrderByElement': {
        const { direction, nulls_direction: nulls, nulls_direction_was_explicitly_specified: explicit, ...rest } = node;
        return { ...rest, direction: direction === '-1' ? 'DESC' : 'ASC',
          ...(explicit === true ? { nulls_first: direction !== nulls } : {}) };
      }
      case 'WindowDefinition': {
        if (node.frame_type === undefined) return node;
        const bound = (key: string): QueryNode => ({
          type: String(node[`frame_${key}_type`]), offset: node[`frame_${key}_offset`],
          preceding: node[`frame_${key}_preceding`] === true,
        });
        return { ...node, frame_begin: bound('begin'), frame_end: bound('end') };
      }
      case 'TupleDataType':
        return Array.isArray(node.element_names) ? { ...node,
          element_names: node.element_names.map((name) => name === '' ? null : name as string) } : node;
      case 'DropQuery': {
        const kind = String(node.kind);
        if (!/^(?:Drop|Detach|Truncate)$/.test(kind)) {
          throw new ClickHouseError('BAD_ARGUMENTS', `Unknown DropQuery kind: '${kind}'`);
        }
        return { ...node, type: `${kind}Query`, kind: kind.toUpperCase() };
      }
      case 'RenameQuery': {
        if (!Array.isArray(node.elements) || !node.elements.every(isObject)) throw unsupported('these names');
        const names = ['from_database', 'from_table', 'to_database', 'to_table'];
        const elements = node.elements.map((element: JsonNode) => ({
          ...Object.fromEntries(names.filter((name) => element[name] !== undefined &&
            element[name] !== '').map((name) => [name, element[name]])),
          ...(element.if_exists === true ? { if_exists: true } : {}),
        }));
        return { ...node, elements };
      }
      case 'KillQueryQuery': return { ...node, kill_type: String(node.kill_type).toUpperCase() };
      case 'SystemQuery': return { ...node, system_type: String(node.system_type).replaceAll('_', ' ') };
      case 'DictionaryLayout': return { ...node, no_parens: node.has_brackets === false };
      case 'IndexDeclaration': return { ...node, granularity: Number(node.granularity) };
      default: return node;
    }
  }

  private literal(json: JsonNode): QueryNode {
    if (json.value === undefined) throw invalid("Missing required 'value' key for Literal");
    if (!isObject(json.value)) throw invalid("Expected JSON object for key 'value' (Field value)");
    const alias = json.alias === undefined ? {} : { alias: this.text(json.alias, 'alias') };
    return { type: 'Literal', ...this.field(json.value), ...alias };
  }

  private field(json: JsonNode): QueryNode {
    const { field_type: type, value } = json;
    if (typeof type !== 'string') throw invalid("Field JSON requires a string 'field_type'");
    switch (type) {
      case 'UInt64': case 'Int64':
        if (typeof value !== 'bigint') throw invalid(`Expected an integer 'value' for ${type} field`);
        return { value_type: type, value: String(value) };
      case 'Float64': {
        const special: Readonly<Record<string, string>> = { '+Inf': 'inf', '-Inf': '-inf', nan: 'nan' };
        if (typeof value === 'string' && special[value] !== undefined) {
          return { value_type: type, value: null, nonfinite: special[value] };
        }
        if (typeof value !== 'bigint' && typeof value !== 'number') throw unsupported('this Float64 value');
        return { value_type: type, value: Number(value), ...(Object.is(value, -0) ? { nonfinite: '-0' } : {}) };
      }
      case 'String': return { value_type: type, value: this.text(value, 'value') };
      case 'Bool': return { value_type: type, value: value === true };
      case 'Null': return { value_type: type, value: null };
      case 'Array': case 'Tuple':
        if (!Array.isArray(value)) throw unsupported(`this ${type} value`);
        return { value_type: type, value: value.map((item) => this.field(isObject(item) ? item : {})) };
      default:
        if (typeof value === 'string') throw unsupported(`values of type ${type}`);
        throw invalid(`Expected a string 'value' (Field dump) for field type '${type}'`);
    }
  }

  private identifier(json: JsonNode, type: string): QueryNode {
    const alias = json.alias === undefined ? {} : { alias: this.text(json.alias, 'alias') };
    const parameters = [...this.items(json.children, 'children')];
    const name = json.name === undefined ? '' : this.text(json.name, 'name');
    if (json.name_parts === undefined) {
      if (name !== '') return { type, name, ...alias };
      if (parameters.length !== 1) {
        throw new ClickHouseError('BAD_ARGUMENTS',
          `ASTIdentifier JSON with empty 'name' must have exactly one parameter child, got ${parameters.length}`);
      }
      return { type, name_parts: parameters, ...alias };
    }
    if (!Array.isArray(json.name_parts)) throw invalid("'name_parts' is not a JSON array");
    return { type, name, name_parts: json.name_parts.map((part) => part === '' ? parameters.shift() ??
      '' : this.text(part, 'name_parts')), ...alias };
  }

  private union(json: JsonNode): QueryNode {
    const { union_mode: mode, list_of_modes: modes, list_of_selects: selects, ...rest } = json;
    if (selects === undefined) {
      throw new ClickHouseError('BAD_ARGUMENTS',
        "`SelectWithUnionQuery` AST requires 'list_of_selects' during AST JSON deserialization");
    }
    const queries = this.list(selects, 'list_of_selects');
    if (queries.length === 0) {
      throw new ClickHouseError('BAD_ARGUMENTS',
        "`SelectWithUnionQuery` AST requires a non-empty 'list_of_selects' during AST JSON deserialization");
    }
    if (mode !== undefined && !/^UNION_(?:DEFAULT|ALL|DISTINCT)$/.test(String(mode))) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Unknown SelectUnionMode: '${String(mode)}'`);
    }
    if (mode !== undefined && mode !== 'UNION_DEFAULT') throw unsupported(`the union mode ${String(mode)}`);
    const operators = (Array.isArray(modes) ? modes : []).map((name) => String(name).replace('_DEFAULT', '').replace('_', ' '));
    if (operators.length !== queries.length - 1) throw unsupported('this combination of queries');
    const outputFields = Object.fromEntries(Object.entries(rest).filter(([key]) => !OUTPUT_FIELDS.has(key)));
    if (rest.is_outfile_append === true || rest.is_into_outfile_with_stdout === true) throw unsupported('APPEND and AND STDOUT');
    const query: QueryNode = {
      type: 'SelectWithUnionQuery', selects: queries,
      ...this.fields(outputFields, 'out_file:node format_ast>format:text settings_ast>settings:node', ''),
      ...(rest.is_outfile_truncate === true ? { outfile_truncate: true } : {}),
    };
    if (queries.length > 1) {
      this.details.sets.set(query, { items: queries.map((item) => this.details.sets.get(item) ?? item), operators });
    }
    return query;
  }

  private settings(json: JsonNode): QueryNode {
    const { changes, default_settings: defaults, is_standalone: standalone } = json;
    const values = new Map<string, QueryNode>();
    if (changes !== undefined && !Array.isArray(changes)) throw invalid("'changes' is not a JSON array");
    for (const change of changes ?? [] as readonly unknown[]) {
      if (!isObject(change) || !isObject(change.value)) throw unsupported('these settings');
      values.set(this.text(change.name, 'name'), { type: 'Literal', ...this.field(change.value) });
    }
    const node: QueryNode = {
      type: standalone === true ? 'Settings' : 'SettingList',
      changes: Object.fromEntries([...values].map(([name, value]) => [name, value.value])),
      ...(defaults === undefined ? {} : { default_settings: defaults }),
    };
    this.details.settings.set(node, values);
    return node;
  }

  private interval(json: JsonNode): QueryNode {
    const rest: Record<string, bigint> = { seconds: BigInt(String(json.seconds ?? 0)), months: BigInt(String(json.months ?? 0)) };
    const interval: { readonly kind: string; readonly value: string }[] = [];
    for (const [key, kind, size] of INTERVALS) {
      const count = rest[key]! / size;
      if (count === 0n) continue;
      interval.push({ kind, value: String(count) });
      rest[key] = rest[key]! % size;
    }
    return { type: 'TimeInterval', interval };
  }

  private targets(json: JsonNode): QueryNode {
    const targets = (Array.isArray(json.targets) ? json.targets : []).map((target: unknown) => {
      if (!isObject(target) || target.kind !== 'To') throw unsupported('this target of a view');
      return {
        kind: 'to', ...(target.table_name === undefined ? {} : { table: target.table_name }),
        ...(target.table_database === undefined || target.table_database === '' ? {} : { database: target.table_database }),
        ...(target.inner_engine === undefined ? {} : { inner_engine: this.child(target.inner_engine, 'inner_engine') }),
      };
    });
    return { type: 'ViewTargets', targets };
  }

  private partition(json: JsonNode): QueryNode {
    if (json.all === true) return { type: 'Partition', all: true };
    if (json.id !== undefined) return { type: 'Partition_ID', id: this.child(json.id, 'id') };
    return { type: 'Partition', value: this.child(json.value, 'value') };
  }
}
