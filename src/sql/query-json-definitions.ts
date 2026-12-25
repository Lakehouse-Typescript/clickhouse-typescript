import { ClickHouseError } from '../error-definitions.js';
import { Fields, OUTPUT_FLAGS, type QueryJson, type QueryJsonObject, QueryJsonWriter, unsupported } from './query-json.js';
import { isQueryNode, type QueryNode } from './query-source.js';

/** Queries that the server parses but cannot convert. */
const REJECTED: Readonly<Record<string, string>> = {
  DescribeQuery: 'DescribeQuery', GrantQuery: 'GrantQuery', CreateUserQuery: 'CreateUserQuery',
  DropFunctionQuery: 'DropFunctionQuery',
  ShowProcesslistQuery: 'ShowProcesslistQuery', ShowFunctions: 'ShowFunctions', ShowEngineQuery: 'ShowEngineQuery',
  ShowGrantsQuery: 'ShowGrantsQuery',
};
const REJECTED_WITH_TABLE: Readonly<Record<string, string>> = {
  ExistsTableQuery: 'ExistsTableQuery', ShowCreateTableQuery: 'ShowCreateTableQuery', UndropQuery: 'UndropQuery',
};

/** Seconds of the interval units. Months and years count as months. */
const SECONDS: Readonly<Record<string, bigint>> = { Second: 1n, Minute: 60n, Hour: 3600n, Day: 86400n, Week: 604800n };
const MONTHS: Readonly<Record<string, bigint>> = { Month: 1n, Quarter: 3n, Year: 12n };

const ALTER_FLAGS = [
  'detach', 'part', 'clear_column', 'clear_index', 'clear_statistics', 'clear_projection', 'if_not_exists', 'if_exists', 'first',
] as const;

function rejected(name: string): ClickHouseError {
  return new ClickHouseError('BAD_ARGUMENTS',
    `AST node of type '${name}' does not support JSON serialization (this query is not supported by parseQueryToJSON)`);
}

/** Adds the queries that define or change something. */
export class StatementJsonWriter extends QueryJsonWriter {
  protected override other(query: QueryNode): QueryJsonObject {
    const type = String(query.type);
    if (REJECTED[type] !== undefined) throw rejected(REJECTED[type]);
    if (REJECTED_WITH_TABLE[type] !== undefined && isQueryNode(query.table)) {
      throw rejected([REJECTED_WITH_TABLE[type], ...(isQueryNode(query.database) ? [query.database.name] : []),
        query.table.name].join('_')
        .replace('Query_', 'Query_' + (isQueryNode(query.database) ? '' : '_')));
    }
    const fields = new Fields(query);
    switch (type) {
      case 'CreateQuery': return this.create(fields);
      case 'CreateFunctionQuery':
        return fields.end({
          type: 'CreateSQLFunctionQuery', ...this.flags(fields, ['or_replace', 'if_not_exists']), cluster: fields.text('cluster'),
          function_name: this.expression(fields.child('function_name')!),
          function_core: this.expression(fields.child('function_core')!),
        });
      case 'DropQuery': case 'DetachQuery': case 'TruncateQuery': return this.drop(fields);
      case 'OptimizeQuery':
        return fields.end({
          type, cluster: fields.text('cluster'), database: this.optional(fields.child('database')),
          table: this.optional(fields.child('table')),
          partition: this.partition(fields), final: fields.flag('final'), deduplicate: fields.flag('deduplicate'),
          deduplicate_by_columns: this.optionalList(fields.children('deduplicate_by_columns')),
          settings_ast: this.settingsOf(fields),
          cleanup: fields.flag('cleanup'), ...OUTPUT_FLAGS,
        });
      case 'Rename': return this.rename(fields);
      case 'AlterQuery': return this.alter(fields);
      case 'DeleteQuery':
        return fields.end({
          type, cluster: fields.text('cluster'), database: this.optional(fields.child('database')),
          table: this.optional(fields.child('table')),
          partition: this.partition(fields), predicate: this.optional(fields.child('predicate')),
          settings_ast: this.settingsOf(fields),
        });
      case 'CreateIndexQuery': case 'DropIndexQuery': {
        const [database, table] = [fields.child('database'), fields.child('table')];
        const [databaseName, tableName] = this.names(database, table);
        const index = fields.child('index_declaration');
        return fields.end({
          type, ...this.flags(fields, index === undefined ? ['if_exists'] : ['if_not_exists', 'unique']), database: databaseName,
          table: tableName,
          index_name: this.optional(fields.child('index_name')),
          index_decl: index === undefined ? undefined : this.index(index, true),
          database_ast: this.optional(database), table_ast: this.optional(table),
        });
      }
      case 'UpdateQuery':
        return fields.end({
          type, table: this.optional(fields.child('table')),
          assignments: this.list(fields.children('assignments') ?? [], (item) => this.assignment(item)),
          predicate: this.optional(fields.child('predicate')),
        });
      case 'CheckQuery':
        return fields.end({
          type: 'CheckTableQuery', database: this.optional(fields.child('database')), table: this.optional(fields.child('table')),
          partition: this.partition(fields), settings_ast: this.settingsOf(fields), ...OUTPUT_FLAGS,
        });
      case 'UseQuery': return fields.end({ type, database: this.expression(fields.child('database')!) });
      case 'TransactionControl': {
        const snapshot = fields.text('snapshot');
        return fields.end({ type, action: fields.text('action'),
          snapshot: snapshot === undefined ? undefined : BigInt(snapshot) });
      }
      case 'KillQueryQuery': {
        const kind = fields.text('kill_type') ?? '';
        return fields.end({
          type, kill_type: `${kind.slice(0, 1)}${kind.slice(1).toLowerCase()}`,
          where_expression: this.optional(fields.child('where')),
          sync: fields.flag('sync'), test: fields.flag('test'), cluster: fields.text('cluster'), format_ast: this.format(fields),
          ...OUTPUT_FLAGS,
        });
      }
      case 'ShowTables':
        return fields.end({
          type: 'ShowTablesQuery', databases: fields.flag('databases'), dictionaries: fields.flag('dictionaries'),
          clusters: fields.flag('clusters'), settings: fields.flag('show_settings'), like: fields.text('like'),
          not_like: fields.flag('not_like'),
          from: this.optional(fields.child('from')), ...OUTPUT_FLAGS,
        });
      case 'SYSTEM': return this.system(fields);
      default: return super.other(query);
    }
  }

  private flags(fields: Fields, names: readonly string[]): QueryJsonObject {
    return Object.fromEntries(names.map((name) => [name, fields.flag(name) ?? false]));
  }

  private settingsOf(fields: Fields): QueryJsonObject | undefined {
    const settings = fields.child('settings');
    return settings === undefined ? undefined : this.settings(settings);
  }

  private format(fields: Fields): QueryJsonObject | undefined {
    const format = fields.text('format');
    return format === undefined ? undefined : { type: 'Identifier', name: format };
  }

  /** The names of a table as texts. A name from a query parameter is empty there. */
  private names(database: QueryNode | undefined, table: QueryNode | undefined): readonly [string, string] {
    const text = (name: QueryNode | undefined): string => typeof name?.name === 'string' &&
      name.type === 'Identifier' ? name.name : '';
    return [text(database), text(table)];
  }

  private drop(fields: Fields): QueryJsonObject {
    const database = fields.child('database');
    const table = fields.child('table');
    const kind = fields.text('kind') ?? '';
    const [databaseName, tableName] = this.names(database, table);
    return fields.end({
      type: 'DropQuery', database: databaseName, table: tableName, cluster: fields.text('cluster'),
      kind: `${kind.slice(0, 1)}${kind.slice(1).toLowerCase()}`,
      ...this.flags(fields, ['if_exists', 'if_empty', 'has_all', 'has_tables']), like: fields.text('like'),
      ...this.flags(fields, ['not_like', 'case_insensitive_like', 'is_dictionary', 'is_view', 'sync', 'permanently']),
      database_and_tables: this.optionalList(fields.children('database_and_tables')),
      is_temporary: fields.flag('temporary'), database_ast: this.optional(database), table_ast: this.optional(table),
      format_ast: this.format(fields), settings_ast: this.settingsOf(fields), ...OUTPUT_FLAGS,
    });
  }

  private rename(fields: Fields): QueryJsonObject {
    const names = ['from_database', 'from_table', 'to_database', 'to_table'];
    const elements = (fields.take('elements') as readonly QueryNode[]).map((element) => {
      const parts = new Fields(element);
      const texts = Object.fromEntries(names.map((name) => [name, parts.text(name)]));
      return parts.end({
        ...Object.fromEntries(names.map((name) => [name, texts[name] ?? ''])), if_exists: parts.flag('if_exists') ?? false,
        ...Object.fromEntries(names.map((name) => [`${name}_ast`,
          texts[name] === undefined ? undefined : { type: 'Identifier', name: texts[name] }])),
      });
    });
    return fields.end({
      type: 'RenameQuery', ...this.flags(fields, ['exchange', 'database', 'dictionary']), rename_if_cannot_exchange: false,
      cluster: fields.text('cluster'), elements, settings_ast: this.settingsOf(fields), ...OUTPUT_FLAGS,
    });
  }

  private partition(fields: Fields): QueryJsonObject | undefined {
    const partition = fields.child('partition');
    if (partition === undefined || partition.type === 'Literal') return this.optional(partition);
    const parts = new Fields(partition);
    const value = parts.child('value');
    const count = value?.type === 'Literal' && value.value_type === 'Tuple' ? (value.value as readonly unknown[]).length
      : value?.type === 'Function' && value.name === 'tuple' ? (value.arguments as readonly unknown[]).length : 1;
    return parts.end({
      type: 'Partition', value: this.optional(value), id: this.optional(parts.child('id')), all: parts.flag('all') ?? false,
      fields_count: value === undefined || value.type === 'QueryParameter' ? undefined : BigInt(count),
    });
  }

  private assignment(item: QueryNode): QueryJsonObject {
    const fields = new Fields(item);
    return fields.end({ type: 'Assignment', column_name: fields.text('column'),
      children: [this.expression(fields.child('expression')!)] });
  }

  private alter(fields: Fields): QueryJsonObject {
    const database = fields.child('database');
    const table = fields.child('table');
    const [databaseName, tableName] = this.names(database, table);
    return fields.end({
      type: 'AlterQuery', database: databaseName, table: tableName, database_ast: this.optional(database),
      table_ast: this.optional(table),
      cluster: fields.text('cluster'), alter_object: fields.text('alter_object'),
      command_list: this.list(fields.children('commands') ?? [], (command) => this.alterCommand(command)),
      format_ast: this.format(fields), settings_ast: this.settingsOf(fields), ...OUTPUT_FLAGS,
    });
  }

  private alterCommand(command: QueryNode): QueryJsonObject {
    const fields = new Fields(command);
    const converted = (name: string, convert: (value: QueryNode) => QueryJsonObject): QueryJsonObject | undefined => {
      const value = fields.child(name);
      return value === undefined ? undefined : convert(value);
    };
    const type = fields.text('command_type');
    const assignments = fields.children('assignments');
    const ttl = fields.child('ttl');
    const replace = fields.take('replace');
    return fields.end({
      type: 'AlterCommand', command_type: type, ...this.flags(fields, ALTER_FLAGS),
      // The parser package only keeps it if it is true.
      replace: type === 'REPLACE_PARTITION' ? replace === true : true,
      from_database: fields.text('from_database'), from_table: fields.text('from_table'),
      move_destination_type: fields.text('move_destination_type'), move_destination_name: fields.text('move_destination_name'),
      to_database: fields.text('to_database'), to_table: fields.text('to_table'), from: fields.text('from'),
      with_name: fields.text('with_name'),
      remove_property: fields.text('remove_property'),
      col_decl: converted('column_declaration', (value) => this.column(value)), column: this.optional(fields.child('column')),
      order_by: this.optional(fields.child('order_by')), sample_by: this.optional(fields.child('sample_by')),
      index_decl: converted('index_declaration', (value) => this.index(value)), index: this.optional(fields.child('index')),
      constraint_decl: converted('constraint_declaration', (value) => this.constraint(value)),
      constraint: this.optional(fields.child('constraint')),
      projection_decl: converted('projection_declaration', (value) => this.projection(value)),
      projection: this.optional(fields.child('projection')),
      partition: this.partition(fields), predicate: this.optional(fields.child('predicate')),
      update_assignments: assignments === undefined ? undefined : this.list(assignments, (item) => this.assignment(item)),
      comment: this.optional(fields.child('comment')),
      ttl: ttl === undefined ? undefined : this.list(new Fields(ttl).children('children') ?? [], (item) => this.ttl(item)),
      settings_changes: converted('settings_changes', (value) => this.settings(value)),
      settings_resets: converted('settings_resets', (value) => this.list(new Fields(value).children('children') ?? [])),
      select: this.optional(fields.child('select')), rename_to: this.optional(fields.child('rename_to')),
      refresh: converted('refresh', (value) => this.refresh(value)),
    });
  }

  private create(fields: Fields): QueryJsonObject {
    const database = fields.child('database');
    const table = fields.child('table');
    const [databaseName, tableName] = this.names(database, table);
    const columns = fields.child('columns_list');
    const storage = fields.child('storage');
    const targets = fields.child('targets');
    const attributes = fields.children('dictionary_attributes');
    const dictionary = fields.child('dictionary');
    const refresh = fields.child('refresh');
    const uuid = fields.text('uuid');
    return fields.end({
      type: 'CreateQuery', database: databaseName, table: tableName, database_ast: this.optional(database),
      table_ast: this.optional(table),
      cluster: fields.text('cluster'), as_database: fields.text('as_database'), as_table: fields.text('as_table'),
      is_temporary: fields.flag('temporary'), attach: false,
      ...this.flags(fields, ['if_not_exists', 'is_ordinary_view', 'is_materialized_view']), is_time_series_table: false,
      ...this.flags(fields, ['is_populate', 'is_create_empty', 'is_clone_as', 'replace_view']),
      has_uuid: uuid !== undefined, has_uuid_clause: uuid !== undefined, has_inner_uuid_clause: false, uuid,
      ...this.flags(fields, ['is_dictionary', 'replace_table', 'create_or_replace']), has_attach_from_path: false,
      columns_list: columns === undefined ? undefined : this.columns(columns),
      storage: storage === undefined ? undefined : this.storage(storage),
      aliases_list: this.optionalList(fields.children('aliases')),
      comment: this.optional(fields.child('comment')),
      dictionary_attributes_list: attributes === undefined ? undefined : this.list(attributes, (item) => this.attribute(item)),
      dictionary: dictionary === undefined ? undefined : this.dictionary(dictionary),
      select: this.optional(fields.child('select')), as_table_function: this.optional(fields.child('as_table_function')),
      targets: targets === undefined ? undefined : this.targets(targets),
      refresh_strategy: refresh === undefined ? undefined : this.refresh(refresh),
      format_ast: this.format(fields), settings_ast: this.settingsOf(fields), ...OUTPUT_FLAGS,
    });
  }

  private columns(columns: QueryNode): QueryJsonObject {
    const fields = new Fields(columns);
    const items = (key: string, convert: (item: QueryNode) => QueryJsonObject): QueryJsonObject | undefined => {
      const list = fields.children(key);
      return list === undefined || list.length === 0 ? undefined : this.list(list, convert);
    };
    // The storage has the primary key too.
    fields.take('primary_key');
    fields.take('primary_key_from_columns');
    return fields.end({
      type: 'Columns definition', columns: items('columns', (item) => this.column(item)),
      indices: items('indices', (item) => this.index(item)),
      constraints: items('constraints', (item) => this.constraint(item)),
      projections: items('projections', (item) => this.projection(item)),
    });
  }

  private column(column: QueryNode): QueryJsonObject {
    const fields = new Fields(column);
    const type = fields.child('data_type');
    const collation = fields.child('collation');
    fields.take('primary_key_specifier');
    const nullable = fields.take('null_modifier');
    return fields.end({
      type: 'ColumnDeclaration', name: fields.text('name'), null_modifier: typeof nullable === 'boolean' ? nullable : undefined,
      default_specifier: fields.text('default_specifier'), ephemeral_default: fields.flag('ephemeral_default') ?? false,
      primary_key_specifier: false,
      data_type: type === undefined ? undefined : this.dataType(type),
      default_expression: this.optional(fields.child('default_expression')),
      comment: this.optional(fields.child('comment')), codec: this.optional(fields.child('codec')),
      statistics_desc: this.optional(fields.child('statistics')), ttl: this.optional(fields.child('ttl')),
      collation: collation === undefined ? undefined
        : { type: 'Collation', collation: { type: 'Identifier', name: String(collation.name) } },
      settings: this.settingsOf(fields),
    });
  }

  private dataType(type: QueryNode): QueryJsonObject {
    const fields = new Fields(type);
    const list = fields.children('arguments');
    const hasVersion = type.name === 'AggregateFunction' && list?.[0]?.type === 'Literal';
    const args = list === undefined ? undefined : this.list(list, (item) => {
      if (!hasVersion || item !== list[1] || item.type !== 'DataType') return this.typeArgument(item);
      return this.expression(item.arguments === undefined ? { type: 'Identifier', name: item.name }
        : { ...item, type: 'Function' });
    });
    switch (type.type) {
      case 'DataType': return fields.end({ type: 'DataType', name: fields.text('name'), arguments: args });
      case 'TupleDataType': {
        const names = fields.take('element_names') as readonly (string | null)[] | undefined;
        return fields.end({ type: 'TupleDataType', name: fields.text('name'), arguments: args,
          element_names: names?.map((name) => name ?? '') });
      }
      case 'EnumDataType': {
        const values = fields.take('values') as readonly { readonly name: string; readonly value: number }[] | undefined;
        return fields.end({
          type: 'EnumDataType', name: fields.text('name'),
          values: values?.map(({ name, value }) => ({ name, value: BigInt(value) })),
        });
      }
      default: throw unsupported(`data types of type ${String(type.type)}`);
    }
  }

  private typeArgument(item: QueryNode): QueryJsonObject {
    if (item.type === 'ObjectTypeArgument') throw rejected('ASTObjectTypeArgument');
    if (item.type === 'NameTypePair') {
      const fields = new Fields(item);
      return fields.end({ type: 'NameTypePair', name: fields.text('name'),
        name_type: this.dataType(fields.child('data_type')!) });
    }
    return item.type === 'DataType' || item.type === 'TupleDataType' ||
      item.type === 'EnumDataType' ? this.dataType(item) : this.expression(item);
  }

  private index(index: QueryNode, isQuery = false): QueryJsonObject {
    const fields = new Fields(index);
    const granularity = fields.take('granularity');
    return fields.end({
      type: 'IndexDeclaration', name: fields.text('name'), granularity: BigInt(Number(granularity ?? 1)),
      part_of_create_index_query: isQuery ? true : undefined, expression: this.optional(fields.child('expression')),
      index_type: this.optional(fields.child('index_type')),
    });
  }

  private constraint(constraint: QueryNode): QueryJsonObject {
    const fields = new Fields(constraint);
    return fields.end({
      type: 'ConstraintDeclaration', name: fields.text('name'), constraint_type: fields.text('constraint_type'),
      expr: this.optional(fields.child('expression')),
    });
  }

  private projection(projection: QueryNode): QueryJsonObject {
    const fields = new Fields(projection);
    const query = fields.child('query');
    if (query === undefined) throw unsupported('this projection');
    const parts = new Fields(query);
    const order = parts.children('order_by');
    return fields.end({
      type: 'ProjectionDeclaration', name: fields.text('name'),
      query: parts.end({
        type: 'ProjectionSelectQuery', with: this.optionalList(parts.children('with')),
        select: this.optionalList(parts.children('select')),
        group_by: this.optionalList(parts.children('group_by')),
        order_by: order === undefined ? undefined : order.length === 1 ? this.expression(order[0]!)
          : { type: 'Function', name: 'tuple', arguments: this.list(order) },
      }),
    });
  }

  private sorting(value: QueryNode | undefined): QueryJsonObject | undefined {
    if (value === undefined) return undefined;
    if (value.type === 'StorageOrderByElement') {
      const fields = new Fields(value);
      return fields.end({
        type: value.type, direction: fields.text('direction') === 'DESC' ? -1n : 1n,
        children: [this.expression(fields.child('expression')!)],
      });
    }
    const args = value.type === 'Function' && value.name === 'tuple' ? value.arguments as readonly QueryNode[] : [];
    if (!args.some((item) => item.type === 'StorageOrderByElement')) return this.expression(value);
    return { type: 'Function', name: 'tuple', arguments: this.list(args, (item) => this.sorting(item)!) };
  }

  private storage(storage: QueryNode): QueryJsonObject {
    const fields = new Fields(storage);
    const ttl = fields.children('ttl_table');
    fields.take('settings_after_order_by');
    return fields.end({
      type: 'Storage', engine: this.optional(fields.child('engine')), partition_by: this.optional(fields.child('partition_by')),
      primary_key: this.optional(fields.child('primary_key')), order_by: this.sorting(fields.child('order_by')),
      sample_by: this.optional(fields.child('sample_by')),
      ttl_table: ttl === undefined ? undefined : this.list(ttl, (item) => this.ttl(item)), settings: this.settingsOf(fields),
    });
  }

  private ttl(item: QueryNode): QueryJsonObject {
    const fields = new Fields(item);
    const key = fields.children('group_by_key');
    const assignments = fields.children('group_by_assignments');
    return fields.end({
      type: 'TTLElement', mode: fields.text('mode') ?? 'DELETE', destination_type: fields.text('destination_type') ?? 'DELETE',
      destination_name: fields.text('destination_name'), if_exists: fields.flag('if_exists') ?? false,
      ttl_expr: this.expression(fields.child('ttl')!), where_expr: this.optional(fields.child('where')),
      group_by_key: key?.map((value) => this.expression(value)),
      group_by_assignments: assignments?.map((value) => this.assignment(value)),
      recompression_codec: this.optional(fields.child('recompression_codec')),
    });
  }

  private targets(targets: QueryNode): QueryJsonObject {
    const fields = new Fields(targets);
    const items = (fields.take('targets') as readonly QueryNode[]).map((target) => {
      const parts = new Fields(target);
      const engine = parts.child('inner_engine');
      const table = parts.text('table');
      const kind = parts.text('kind') ?? '';
      return parts.end({
        kind: `${kind.slice(0, 1).toUpperCase()}${kind.slice(1)}`,
        ...(table === undefined ? {} : { table_database: parts.text('database') ?? '', table_name: table }),
        inner_engine: engine === undefined ? undefined : this.storage(engine),
      });
    });
    return fields.end({ type: 'ViewTargets', targets: items });
  }

  private interval(value: QueryNode | undefined): QueryJsonObject | undefined {
    if (value === undefined) return undefined;
    let seconds = 0n;
    let months = 0n;
    for (const { kind, value: count } of value.interval as readonly { readonly kind: string; readonly value: string }[]) {
      if (SECONDS[kind] !== undefined) seconds += BigInt(count) * SECONDS[kind];
      else if (MONTHS[kind] !== undefined) months += BigInt(count) * MONTHS[kind];
      else throw unsupported(`the interval ${kind}`);
    }
    return { type: 'TimeInterval', seconds, months };
  }

  private refresh(refresh: QueryNode): QueryJsonObject {
    const fields = new Fields(refresh);
    return fields.end({
      type: 'RefreshStrategy', schedule_kind: fields.text('schedule_kind'), period: this.interval(fields.child('period')),
      offset: this.interval(fields.child('offset')), spread: this.interval(fields.child('spread')),
      settings: this.settingsOf(fields),
      dependencies: this.optionalList(fields.children('dependencies')), append: fields.flag('append'),
    });
  }

  private attribute(item: QueryNode): QueryJsonObject {
    const fields = new Fields(item);
    return fields.end({
      type: 'DictionaryAttributeDeclaration', name: fields.text('name'), attr_type: this.dataType(fields.child('data_type')!),
      default_value: this.optional(fields.child('default_value')), expression: this.optional(fields.child('expression')),
      ...this.flags(fields, ['hierarchical', 'bidirectional', 'injective', 'is_object_id']),
    });
  }

  private pairs(items: readonly QueryNode[]): QueryJsonObject {
    return {
      type: 'ExpressionList', separator: '\0', children: items.length === 0 ? undefined : items.map((item) => {
        const fields = new Fields(item);
        const value = fields.child('value')!;
        const isList = value.type === 'ExpressionList' || value.type === undefined;
        return fields.end({
          type: 'Pair', first: fields.text('key')?.toLowerCase(), second_with_brackets: isList,
          second: isList ? this.pairs(new Fields(value).children('children') ?? []) : this.expression(value),
        });
      }),
    };
  }

  private dictionary(dictionary: QueryNode): QueryJsonObject {
    const fields = new Fields(dictionary);
    const part = (key: string, convert: (parts: Fields) => QueryJsonObject): QueryJsonObject | undefined => {
      const value = fields.child(key);
      if (value === undefined) return undefined;
      const parts = new Fields(value);
      return parts.end(convert(parts));
    };
    const integer = (value: unknown): QueryJson => BigInt(Number(value ?? 0));
    return fields.end({
      type: 'Dictionary', primary_key: this.optionalList(fields.children('primary_key')),
      source: part('source', (parts) => ({
        type: 'FunctionWithKeyValueArguments', name: parts.text('name')?.toLowerCase(), has_brackets: true,
        elements: this.pairs(parts.children('elements') ?? []),
      })),
      lifetime: part('lifetime', (parts) => ({
        type: 'DictionaryLifetime', min_sec: integer(parts.take('min_sec')), max_sec: integer(parts.take('max_sec')),
      })),
      layout: part('layout', (parts) => ({
        type: 'DictionaryLayout', layout_type: parts.text('layout_type')?.toLowerCase(),
        has_brackets: parts.flag('no_parens') !== true,
        parameters: this.pairs(parts.children('parameters') ?? []),
      })),
      range: part('range', (parts) => ({
        type: 'DictionaryRange', min_attr_name: parts.text('min_attr_name'), max_attr_name: parts.text('max_attr_name'),
      })),
      dict_settings: part('settings', (parts) => {
        const { changes } = this.settings({ type: 'Settings', changes: parts.take('changes') });
        return { type: 'DictionarySettings', changes };
      }),
    });
  }

  private system(fields: Fields): QueryJsonObject {
    const database = this.optional(fields.child('database'));
    const table = this.optional(fields.child('table'));
    const replicas = fields.take('src_replicas') as readonly string[] | undefined;
    const type = fields.text('system_type') ?? '';
    // The parser package reads the ON of "ON CLUSTER" and "ON VOLUME" as a table.
    if (/^on$/i.test(String(table?.name))) throw unsupported('this SYSTEM query');
    const names = [database, table].filter((item) => item !== undefined);
    const children = type === 'RELOAD DICTIONARY' ? [...names, ...names] : names;
    return fields.end({
      type: 'SystemQuery', query_type: type.replaceAll(' ', '_'), database, table, cluster: fields.text('cluster'),
      replica: fields.text('replica'), storage_policy: fields.text('storage_policy'), volume: fields.text('volume'),
      if_exists: fields.flag('if_exists'), sync_replica_mode: fields.text('sync_replica_mode'), src_replicas: replicas,
      children: children.length === 0 ? undefined : children,
    });
  }
}
