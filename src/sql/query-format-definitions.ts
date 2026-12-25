import { ClickHouseError } from '../error-definitions.js';
import { forceQuoteName, quoteName, quoteText } from '../storage/quote-name.js';
import { INDENT, QueryFormatter, SPACE } from './query-format.js';
import { childNode, isQueryNode, nodeList, type QueryNode } from './query-source.js';

/** Adds the layout of CREATE, ALTER and similar statements. */
export class StatementFormatter extends QueryFormatter {
  /** The positions in types and engines are not exact enough to find parentheses. */
  private readonly withoutSource = new QueryFormatter();

  protected override other(query: QueryNode, indent: number): string {
    switch (query.type) {
      case 'CreateQuery': return query.is_dictionary === true ? this.dictionary(query, indent) : this.create(query, indent);
      case 'CreateFunctionQuery': return this.createFunction(query, indent);
      case 'AlterQuery': return this.alter(query, indent);
      case 'Settings': return `${this.pad(indent)}SET ${this.settings(query)}`;
      case 'SettingList': return this.settings(query);
      case 'Rename': return this.rename(query, indent);
      // A JSON document can be a part of a query.
      case 'Literal': case 'Identifier': case 'TableIdentifier': case 'Function': case 'QueryParameter': case 'Subquery':
        return this.expression(query, { indent });
      case 'ExpressionList': return nodeList(query).map((item) => this.other(item, indent)).join(', ');
      case 'DataType': case 'EnumDataType': case 'TupleDataType': case 'NameTypePair': return this.dataType(query, indent);
      case 'DescribeQuery':
        return `${this.pad(indent)}DESCRIBE TABLE${this.table(childNode(query.table_expression) ?? {}, indent)}` +
          this.output(query, indent);
      case 'ExecuteAsQuery': {
        const user = `${this.pad(indent)}EXECUTE AS ${quoteName(String(childNode(query.target_user)?.name))}`;
        return isQueryNode(query.subquery) ? `${user}\n${this.statement(query.subquery, indent)}` : user;
      }
      case 'DropQuery': case 'DetachQuery': case 'TruncateQuery': case 'OptimizeQuery': case 'DeleteQuery': case 'CheckQuery':
        return super.other({ ...query, settings: undefined, format: undefined }, indent) + this.output(query, indent);
      case 'SYSTEM':
        // The parser package reads "ON CLUSTER c" as a table with the name ON as well.
        return super.other(query.cluster !== undefined &&
          childNode(query.table)?.name === 'ON' ? { ...query, table: undefined } : query, indent);
      default: return super.other(query, indent);
    }
  }

  private tableName(query: QueryNode): string {
    const database = isQueryNode(query.database) ? `${this.identifier(query.database)}.` : '';
    return `${database}${isQueryNode(query.table) ? this.identifier(query.table) : ''}`;
  }

  private cluster(query: QueryNode): string {
    return typeof query.cluster === 'string' ? ` ON CLUSTER ${quoteName(query.cluster)}` : '';
  }

  /** "db.t", where both parts are plain text. */
  private target(value: QueryNode, table: string, database: string): string {
    const part = (item: unknown): string => isQueryNode(item) ? this.expression(item, { indent: 0 }) : quoteName(String(item));
    return `${value[database] === undefined ? '' : `${part(value[database])}.`}${part(value[table])}`;
  }

  private create(query: QueryNode, indent: number): string {
    const pad = this.pad(indent);
    const isDatabase = query.table === undefined && query.database !== undefined;
    const verb = query.attach === true ? 'ATTACH' : query.create_or_replace === true ||
      query.replace_view === true ? 'CREATE OR REPLACE' :
      query.replace_table === true ? 'REPLACE' : 'CREATE';
    const kind = isDatabase ? 'DATABASE' : query.is_materialized_view === true ? 'MATERIALIZED VIEW' :
      query.is_ordinary_view === true ? 'VIEW' : `${query.temporary === true ? 'TEMPORARY ' : ''}TABLE`;
    const exists = query.if_not_exists === true ? ' IF NOT EXISTS' : '';
    const name = isDatabase ? this.identifier(childNode(query.database) ?? {}) : this.tableName(query);
    const uuid = typeof query.uuid === 'string' ? ` UUID ${quoteText(query.uuid)}` : '';
    let result = `${pad}${verb} ${kind}${exists} ${name}${uuid}${this.cluster(query)}`;
    if (typeof query.attach_from_path === 'string') result += ` FROM ${quoteText(query.attach_from_path)}`;
    if (isQueryNode(query.refresh)) result += `\n${pad}${this.refresh(query.refresh)}`;
    const targets = nodeList(childNode(query.targets)?.targets);
    for (const target of targets) if (target.table !== undefined) result += ` TO ${this.target(target, 'table', 'database')}`;
    if (typeof query.as_table === 'string') {
      result += `${query.is_clone_as === true ? ' CLONE' : ''} AS ${this.target(query, 'as_table', 'as_database')}`;
    }
    if (isQueryNode(query.as_table_function)) {
      result += ` AS ${this.withoutSource.expression(query.as_table_function, { indent })}`;
    }
    if (isQueryNode(query.columns_list)) result += `\n${pad}(${this.columns(query.columns_list, indent)}\n${pad})`;
    const aliases = nodeList(query.aliases);
    if (aliases.length > 0) result += ` (${aliases.map((alias) => this.identifier(alias)).join(', ')})`;
    const storage = childNode(query.storage) ?? targets.map((target) => childNode(target.inner_engine)).find((item) =>
      item !== undefined);
    if (storage !== undefined) result += this.storage(storage, indent);
    if (query.is_populate === true) result += ' POPULATE';
    if (query.is_create_empty === true) result += ' EMPTY';
    if (isQueryNode(query.comment)) result += `\n${pad}COMMENT ${this.literal(query.comment)}`;
    if (isQueryNode(query.select)) {
      result += `\n${pad}AS ${this.statement(query.select, indent).trimStart()}`;
    }
    return result + this.output(query, indent);
  }

  private rename(query: QueryNode, indent: number): string {
    const kind = query.database === true ? 'DATABASE' : query.dictionary === true ? 'DICTIONARY' : 'TABLE';
    const exchanged = query.dictionary === true ? 'DICTIONARIES' : 'TABLES';
    const elements = nodeList(query.elements).map((element) => {
      const [from, to] = query.database === true
        ? [quoteName(String(element.from_database)), quoteName(String(element.to_database))]
        : [this.target(element, 'from_table', 'from_database'), this.target(element, 'to_table', 'to_database')];
      return `${element.if_exists === true ? 'IF EXISTS ' : ''}${from} ${query.exchange === true ? 'AND' : 'TO'} ${to}`;
    });
    return `${this.pad(indent)}${query.exchange === true ? `EXCHANGE ${exchanged}` : `RENAME ${kind}`} ${elements.join(', ')}` +
      this.cluster(query) + this.output(query, indent);
  }

  private refresh(refresh: QueryNode): string {
    const interval = (value: QueryNode): string =>
      nodeList(value.interval).map((item) => `${String(item.value)} ${String(item.kind).toUpperCase()}`).join(' ');
    let result = `REFRESH ${String(refresh.schedule_kind).toUpperCase()}`;
    if (isQueryNode(refresh.period)) result += ` ${interval(refresh.period)}`;
    if (isQueryNode(refresh.offset)) result += ` OFFSET ${interval(refresh.offset)}`;
    if (isQueryNode(refresh.spread)) result += ` RANDOMIZE FOR ${interval(refresh.spread)}`;
    const dependencies = nodeList(refresh.dependencies);
    if (dependencies.length > 0) result += ` DEPENDS ON ${dependencies.map((item) => this.identifier(item)).join(', ')}`;
    if (isQueryNode(refresh.settings)) result += ` SETTINGS ${this.settings(refresh.settings)}`;
    return `${result}${refresh.append === true ? ' APPEND' : ''}`;
  }

  private columns(list: QueryNode, indent: number): string {
    const inner = indent + 1;
    const items = [
      ...nodeList(list.columns).map((column) => this.column(column, inner)),
      ...nodeList(list.indices).map((index) => `INDEX ${this.index(index, inner)}`),
      ...nodeList(list.constraints).map((constraint) => `CONSTRAINT ${this.constraint(constraint, inner)}`),
      ...nodeList(list.projections).map((projection) => `PROJECTION ${this.projection(projection, inner)}`),
    ];
    const key = childNode(list.primary_key) ?? childNode(list.primary_key_from_columns);
    if (isQueryNode(list.primary_key)) items.push(`PRIMARY KEY ${this.expression(key!, { indent: inner })}`);
    return items.map((item) => `\n${this.pad(inner)}${item}`).join(',');
  }

  protected column(column: QueryNode, indent: number): string {
    let result = forceQuoteName(String(column.name));
    if (isQueryNode(column.data_type)) result += ` ${this.dataType(column.data_type, indent)}`;
    if (column.null_modifier !== undefined) result += column.null_modifier === true ? ' NULL' : ' NOT NULL';
    if (typeof column.default_specifier === 'string') {
      result += ` ${column.default_specifier}`;
      if (isQueryNode(column.default_expression) && column.ephemeral_default !== true) {
        result += ` ${this.expression(column.default_expression, { indent })}`;
      }
    }
    if (isQueryNode(column.comment)) result += ` COMMENT ${this.literal(column.comment)}`;
    if (isQueryNode(column.codec)) result += ` ${this.withoutSource.expression(column.codec, { indent })}`;
    if (isQueryNode(column.statistics)) result += ` ${this.withoutSource.expression(column.statistics, { indent })}`;
    if (isQueryNode(column.ttl)) result += ` TTL ${this.expression(column.ttl, { indent })}`;
    if (isQueryNode(column.collation)) result += ` COLLATE ${String(column.collation.name)}`;
    if (isQueryNode(column.settings)) result += ` SETTINGS (${this.settings(column.settings)})`;
    if (column.primary_key_specifier === true) result += ' PRIMARY KEY';
    return result;
  }

  dataType(type: QueryNode, indent: number): string {
    const name = String(type.name);
    switch (type.type) {
      case 'EnumDataType': {
        const values = nodeList(type.values).map((value) => `${quoteText(String(value.name))} = ${String(value.value)}`);
        return `${name}(${values.join(', ')})`;
      }
      case 'TupleDataType': {
        const args = nodeList(type.arguments);
        const names = Array.isArray(type.element_names) ? type.element_names as readonly (string | null)[] : [];
        if (args.length === 0) return `${name}()`;
        const pad = this.pad(indent + 1);
        return `${name}(${args.map((item, index) =>
          `\n${pad}${typeof names[index] === 'string' ? `${quoteName(names[index])} ` : ''}` +
          this.dataType(item, indent + 1)).join(',')})`;
      }
      case 'NameTypePair': return `${quoteName(String(type.name))} ${this.dataType(childNode(type.data_type) ?? {}, indent)}`;
      case 'ObjectTypeArgument': return this.objectArgument(type, indent);
      case 'DataType': {
        const args = nodeList(type.arguments);
        return args.length === 0 && type.arguments === undefined ? name
          : `${name}(${args.map((item) => this.dataType(item, indent)).join(', ')})`;
      }
      default: return this.withoutSource.expression(type, { indent });
    }
  }

  private objectArgument(argument: QueryNode, indent: number): string {
    if (isQueryNode(argument.path_with_type)) {
      const path = argument.path_with_type;
      return `${quoteName(String(path.name))} ${this.dataType(childNode(path.data_type) ?? {}, indent)}`;
    }
    const pad = this.pad(indent);
    if (isQueryNode(argument.skip_path)) return `${pad}SKIP ${this.expression(argument.skip_path, { indent })}`;
    if (isQueryNode(argument.skip_path_regexp)) {
      return `${pad}SKIP REGEXP ${this.expression(argument.skip_path_regexp, { indent })}`;
    }
    return this.withoutSource.expression(childNode(argument.parameter) ?? {}, { indent });
  }

  protected index(index: QueryNode, indent: number): string {
    let result = `${quoteName(String(index.name))} ${this.expression(childNode(index.expression) ?? {}, { indent })}`;
    if (isQueryNode(index.index_type)) result += ` TYPE ${this.withoutSource.expression(index.index_type, { indent })}`;
    return `${result} GRANULARITY ${String(index.granularity ?? 1)}`;
  }

  protected constraint(constraint: QueryNode, indent: number): string {
    return `${quoteName(String(constraint.name))} ${String(constraint.constraint_type)} ` +
      this.expression(childNode(constraint.expression) ?? {}, { indent });
  }

  protected projection(projection: QueryNode, indent: number): string {
    const pad = this.pad(indent);
    const name = quoteName(String(projection.name));
    if (isQueryNode(projection.index)) {
      return `${name} INDEX ${this.expression(projection.index, { indent })}` +
        `${isQueryNode(projection.index_type)
          ? ` TYPE ${this.withoutSource.expression({ ...projection.index_type, no_parens: true }, { indent })}` : ''}`;
    }
    const query = childNode(projection.query) ?? {};
    const inner = indent + 1;
    const innerPad = this.pad(inner);
    const parts: string[] = [];
    if (nodeList(query.with).length > 0) parts.push(`WITH${this.lines(this.expressions(query.with, inner), inner, true)}`);
    parts.push(`SELECT${this.lines(this.expressions(query.select, inner), inner)}`);
    if (nodeList(query.group_by).length > 0) parts.push(`GROUP BY${this.lines(this.expressions(query.group_by, inner), inner)}`);
    if (nodeList(query.order_by).length > 0) parts.push(`ORDER BY${this.lines(this.expressions(query.order_by, inner), inner)}`);
    const settings = isQueryNode(projection.settings) ? ` WITH SETTINGS (${this.settings(projection.settings)})` : '';
    return `${name}\n${pad}(\n${parts.map((part) => `${innerPad}${part}`).join('\n')}\n${pad})${settings}`;
  }

  private storage(storage: QueryNode, indent: number): string {
    const pad = this.pad(indent);
    let result = '';
    if (isQueryNode(storage.engine)) {
      result += `\n${pad}ENGINE = ${this.withoutSource.expression({ ...storage.engine, no_parens: true }, { indent })}`;
    }
    for (const [key, keyword] of [['partition_by', 'PARTITION BY'], ['primary_key', 'PRIMARY KEY'], ['order_by', 'ORDER BY'],
      ['sample_by', 'SAMPLE BY']] as const) {
      const value = childNode(storage[key]);
      if (value !== undefined) result += `\n${pad}${keyword} ${this.key(value, indent)}`;
    }
    if (isQueryNode(storage.ttl_table)) result += `\n${pad}TTL${this.ttl(storage.ttl_table, indent)}`;
    if (isQueryNode(storage.settings)) result += `\n${pad}SETTINGS ${this.settings(storage.settings)}`;
    return result;
  }

  private key(value: QueryNode, indent: number): string {
    const bare = value.type === 'Function' && value.name === 'tuple' && value.is_operator === true;
    if (value.type !== 'StorageOrderByElement') return this.expression(value, { indent, bare });
    return `${this.expression(childNode(value.expression) ?? {}, { indent })}${value.direction === 'DESC' ? ' DESC' : ''}`;
  }

  private ttl(list: QueryNode, indent: number): string {
    return this.lines(nodeList(list).map((element) => this.ttlElement(element, indent + 1)), indent);
  }

  private ttlElement(element: QueryNode, indent: number): string {
    if (element.type !== 'TTLElement') return this.expression(element, { indent });
    let result = this.expression(childNode(element.ttl) ?? {}, { indent });
    if (element.mode === 'MOVE') {
      result += ` TO ${String(element.destination_type)} ${element.if_exists === true ? 'IF EXISTS '
        : ''}${quoteText(String(element.destination_name))}`;
    } else if (element.mode === 'GROUP_BY') {
      result += ` GROUP BY ${this.expressions(element.group_by_key, indent - 1).join(', ')}`;
      const assignments = nodeList(element.group_by_assignments);
      if (assignments.length > 0) result += ` SET ${assignments.map((item) => this.assignment(item, indent)).join(', ')}`;
    } else if (element.mode === 'RECOMPRESS') {
      result += ` RECOMPRESS ${this.expression(childNode(element.recompression_codec) ?? {}, { indent })}`;
    }
    return isQueryNode(element.where) ? `${result} WHERE ${this.expression(element.where, { indent })}` : result;
  }

  protected assignment(value: QueryNode, indent: number): string {
    const name = value.column_name ?? value.column ?? value.name;
    const column = isQueryNode(name) ? this.expression(name, { indent }) : quoteName(String(name));
    const expression = childNode(value.expression) ?? childNode(value.value) ?? {};
    const text = this.expression(expression, { indent });
    // An equation in an assignment needs parentheses, because it would read like another assignment.
    return `${column} = ${text}`;
  }

  private createFunction(query: QueryNode, indent: number): string {
    return `${this.pad(indent)}CREATE ${query.or_replace === true ? 'OR REPLACE ' : ''}FUNCTION ` +
      `${query.if_not_exists === true ? 'IF NOT EXISTS '
        : ''}${this.identifier(childNode(query.function_name) ?? {})}${this.cluster(query)} AS ` +
      this.expression(childNode(query.function_core) ?? {}, { indent });
  }

  private dictionary(query: QueryNode, indent: number): string {
    const pad = this.pad(indent);
    const dictionary = childNode(query.dictionary) ?? {};
    const verb = query.attach === true ? 'ATTACH' : query.create_or_replace === true ? 'CREATE OR REPLACE'
      : query.replace_table === true ? 'REPLACE' : 'CREATE';
    let result = `${pad}${verb} DICTIONARY ${query.if_not_exists === true ? 'IF NOT EXISTS '
      : ''}${this.tableName(query)}${this.cluster(query)}`;
    const attributes = nodeList(query.dictionary_attributes).map((attribute) => {
      let text = `${forceQuoteName(String(attribute.name))} ${this.dataType(childNode(attribute.data_type) ?? {}, indent + 1)}`;
      if (isQueryNode(attribute.default_value)) text += ` DEFAULT ${this.expression(attribute.default_value, { indent })}`;
      if (isQueryNode(attribute.expression)) text += ` EXPRESSION ${this.expression(attribute.expression, { indent })}`;
      for (const [key, word] of [['hierarchical', 'HIERARCHICAL'], ['bidirectional', 'BIDIRECTIONAL'], ['injective', 'INJECTIVE'],
        ['is_object_id', 'IS_OBJECT_ID']] as const) {
        if (attribute[key] === true) text += ` ${word}`;
      }
      return `\n${this.pad(indent + 1)}${text}`;
    });
    if (attributes.length > 0) result += `\n${pad}(${attributes.join(',')}\n${pad})`;
    const key = this.expressions(dictionary.primary_key, indent - 1);
    if (key.length > 0) result += `\n${pad}PRIMARY KEY ${key.join(', ')}`;
    if (isQueryNode(dictionary.source)) result += `\n${pad}SOURCE(${this.keyValues(dictionary.source, indent)})`;
    if (isQueryNode(dictionary.lifetime)) {
      result += `\n${pad}LIFETIME(MIN ${String(dictionary.lifetime.min_sec ?? 0)} MAX ${String(dictionary.lifetime.max_sec ??
        0)})`;
    }
    if (isQueryNode(dictionary.layout)) {
      const parameters = nodeList(dictionary.layout.parameters).map((pair) => this.pair(pair, indent));
      result += `\n${pad}LAYOUT(${String(dictionary.layout.layout_type).toUpperCase()}${dictionary.layout.no_parens === true ? ''
        : `(${parameters.join(' ')})`})`;
    }
    if (isQueryNode(dictionary.range)) {
      result += `\n${pad}RANGE(MIN ${quoteName(String(dictionary.range.min_attr_name))} MAX ${quoteName(String(dictionary.range.max_attr_name))})`;
    }
    if (isQueryNode(dictionary.settings)) result += `\n${pad}SETTINGS(${this.settings(dictionary.settings)})`;
    if (isQueryNode(query.comment)) result += `\n${pad}COMMENT ${this.literal(query.comment)}`;
    return result;
  }

  private keyValues(value: QueryNode, indent: number): string {
    return `${String(value.name).toUpperCase()}(${nodeList(value.elements).map((pair) => this.pair(pair, indent)).join(' ')})`;
  }

  private pair(pair: QueryNode, indent: number): string {
    const value = childNode(pair.value) ?? {};
    const text = value.type === 'ExpressionList'
      ? `(${nodeList(value).map((item) => item.type === 'pair' ? this.pair(item, indent)
      : this.expression(item, { indent })).join(' ')})` : this.expression(value, { indent });
    return `${String(pair.key).toUpperCase()} ${text}`;
  }

  private alter(query: QueryNode, indent: number): string {
    const pad = this.pad(indent);
    const commands = nodeList(query.commands).map((command) => this.command(command, indent + 1));
    const unknown = nodeList(query.commands).find((_, index) => commands[index] === undefined);
    if (unknown !== undefined) {
      throw new ClickHouseError('NOT_IMPLEMENTED',
        `Formatting ${String(unknown.command_type).replaceAll('_', ' ')} is not supported`);
    }
    const settings = isQueryNode(query.settings) ? `\n${pad}SETTINGS ${this.settings(query.settings)}` : '';
    return `${pad}ALTER ${String(query.alter_object ?? 'TABLE')} ${this.tableName(query)}${this.cluster(query)}\n` +
      `${commands.map((command) => `${pad}${INDENT}(${command!})`).join(',\n')}${settings}`;
  }

  /** Undefined for a command that is left to the parser package. */
  private command(command: QueryNode, indent: number): string | undefined {
    const place = { indent };
    const text = (value: unknown): string => isQueryNode(value) ? this.expression(value, place) : '';
    const exists = command.if_exists === true ? 'IF EXISTS ' : '';
    const notExists = command.if_not_exists === true ? 'IF NOT EXISTS ' : '';
    const partition = isQueryNode(command.partition) ? ` IN ${this.partition(command, indent)}` : '';
    const position = command.first === true ? ' FIRST ' : isQueryNode(command.column) ? ` AFTER ${text(command.column)}` : '';
    switch (command.command_type) {
      case 'ADD_COLUMN': return `ADD COLUMN ${notExists}${this.column(childNode(command.column_declaration) ?? {},
        indent)}${position}`;
      case 'DROP_COLUMN': return `${command.clear_column === true ? 'CLEAR'
        : 'DROP'} COLUMN ${exists}${text(command.column)}${partition}`;
      case 'MODIFY_COLUMN': {
        const column = `MODIFY COLUMN ${exists}${this.column(childNode(command.column_declaration) ?? {}, indent)}`;
        if (typeof command.remove_property === 'string') return `${column} REMOVE ${command.remove_property}`;
        if (isQueryNode(command.settings_changes)) return `${column} MODIFY SETTING ${this.settings(command.settings_changes)}`;
        if (isQueryNode(command.settings_resets)) {
          return `${column} RESET SETTING ${SPACE}${this.expressions(command.settings_resets, indent).join(', ')}`;
        }
        return column + position;
      }
      case 'COMMENT_COLUMN': return `COMMENT COLUMN ${exists}${text(command.column)} ${text(command.comment)}`;
      case 'RENAME_COLUMN': return `RENAME COLUMN ${exists}${text(command.column)} TO ${text(command.rename_to)}`;
      case 'MATERIALIZE_COLUMN': return `MATERIALIZE COLUMN ${text(command.column)}${partition}`;
      case 'MODIFY_COMMENT': return `MODIFY COMMENT ${text(command.comment)}`;
      case 'MODIFY_ORDER_BY': return `MODIFY ORDER BY ${text(command.order_by)}`;
      case 'MODIFY_SAMPLE_BY': return `MODIFY SAMPLE BY ${text(command.sample_by)}`;
      case 'MODIFY_SETTING': return `MODIFY SETTING ${this.settings(childNode(command.settings_changes) ?? {})}`;
      case 'RESET_SETTING': return `RESET SETTING ${SPACE}${this.expressions(command.settings_resets, indent).join(', ')}`;
      case 'MODIFY_TTL': return isQueryNode(command.ttl) ? `MODIFY TTL${this.ttl(command.ttl, indent)}` : undefined;
      case 'REMOVE_TTL': return 'REMOVE TTL';
      case 'MATERIALIZE_TTL': return `MATERIALIZE TTL${partition}`;
      case 'REMOVE_SAMPLE_BY': return 'REMOVE SAMPLE BY';
      case 'MODIFY_QUERY': return isQueryNode(command.select)
        ? `MODIFY QUERY ${this.statement(command.select, indent).trimStart()}` : undefined;
      case 'ADD_PROJECTION':
        return `ADD PROJECTION ${notExists}${this.projection(childNode(command.projection_declaration) ?? {}, indent)}` +
          `${command.first === true ? ' FIRST ' : isQueryNode(command.projection) ? ` AFTER ${text(command.projection)}` : ''}`;
      case 'DROP_PARTITION': return `${command.detach === true ? 'DETACH' : 'DROP'} ${this.partition(command, indent)}`;
      case 'DROP_DETACHED_PARTITION': return `DROP DETACHED ${this.partition(command, indent)}`;
      case 'ATTACH_PARTITION': return `ATTACH ${this.partition(command, indent)}`;
      case 'REPLACE_PARTITION':
        return `${command.replace === true ? 'REPLACE'
          : 'ATTACH'} ${this.partition(command, indent)} FROM ${this.target(command, 'from_table', 'from_database')}`;
      case 'ADD_INDEX': return `ADD INDEX ${notExists}${this.index(childNode(command.index_declaration) ?? {}, indent)}` +
        `${command.first === true ? ' FIRST ' : isQueryNode(command.index) ? ` AFTER ${text(command.index)}` : ''}`;
      case 'DROP_INDEX': return `${command.clear_index === true ? 'CLEAR'
        : 'DROP'} INDEX ${exists}${text(command.index)}${partition}`;
      case 'MATERIALIZE_INDEX': return `MATERIALIZE INDEX ${exists}${text(command.index)}${partition}`;
      case 'ADD_CONSTRAINT': return `ADD CONSTRAINT ${notExists}${this.constraint(childNode(command.constraint_declaration) ?? {},
        indent)}`;
      case 'DROP_CONSTRAINT': return `DROP CONSTRAINT ${exists}${text(command.constraint)}`;
      case 'DROP_PROJECTION': return `${command.clear_projection === true ? 'CLEAR'
        : 'DROP'} PROJECTION ${exists}${text(command.projection)}${partition}`;
      case 'MATERIALIZE_PROJECTION': return `MATERIALIZE PROJECTION ${exists}${text(command.projection)}${partition}`;
      case 'DELETE': return `DELETE${partition} WHERE ${text(command.predicate)}`;
      case 'UPDATE': return `UPDATE ${nodeList(command.assignments).map((item) =>
        this.assignment(item, indent)).join(', ')}${partition}` +
        ` WHERE ${text(command.predicate)}`;
      case 'FREEZE_ALL': case 'FREEZE_PARTITION': {
        const target = command.command_type === 'FREEZE_ALL' ? '' : ` ${this.partition(command, indent)}`;
        return `FREEZE${target}${typeof command.with_name === 'string' ? ` WITH NAME ${quoteText(command.with_name)}` : ''}`;
      }
      case 'UNFREEZE_PARTITION': return `UNFREEZE ${this.partition(command,
        indent)} WITH NAME ${quoteText(String(command.with_name))}`;
      case 'UNFREEZE_ALL': return `UNFREEZE WITH NAME ${quoteText(String(command.with_name))}`;
      case 'FORGET_PARTITION': return `FORGET ${this.partition(command, indent)}`;
      case 'FETCH_PARTITION':
        // The parser package reads PART like PARTITION.
        return childNode(childNode(command.partition)?.value)?.value_type === 'String' ? undefined
          : `FETCH ${this.partition(command, indent)} FROM ${quoteText(String(command.from))}`;
      case 'MOVE_PARTITION': {
        const target = command.move_destination_type === 'TABLE' ? this.target(command, 'to_table', 'to_database')
          : quoteText(String(command.move_destination_name));
        return `MOVE ${this.partition(command, indent)} TO ${String(command.move_destination_type)} ${target}`;
      }
      case 'APPLY_DELETED_MASK': return `APPLY DELETED MASK${partition}`;
      case 'REWRITE_PARTS': return `REWRITE PARTS${partition}`;
      case 'MODIFY_REFRESH': return isQueryNode(command.refresh) ? `MODIFY\n${this.refresh(command.refresh)}` : undefined;
      case 'ADD_STATISTICS': case 'MODIFY_STATISTICS': case 'DROP_STATISTICS': case 'MATERIALIZE_STATISTICS': {
        const verb = command.clear_statistics === true ? 'CLEAR' : String(command.command_type).split('_')[0]!;
        const statistics = childNode(command.statistics_declaration);
        const list = (value: unknown): string => nodeList(value).map(text).join(', ');
        const types = isQueryNode(statistics?.types) ? ` TYPE ${SPACE}${list(statistics.types)}` : '';
        return `${verb} STATISTICS ${verb === 'ADD' ? notExists : exists}${statistics === undefined ? ' ALL'
          : `${SPACE}${list(statistics.columns)}${types}`}`;
      }
      default: return undefined;
    }
  }

  private partition(command: QueryNode, indent: number): string {
    const value = childNode(command.partition) ?? {};
    const text = (item: unknown): string => this.expression(childNode(item) ?? {}, { indent });
    if (command.part === true) return `PART ${text(value)}`;
    if (value.type === 'Partition_ID') return `PARTITION ID ${text(value.id)}`;
    if (value.type === 'Partition') return isQueryNode(value.value) ? `PARTITION ${text(value.value)}` : 'PARTITION ALL';
    return `PARTITION ${text(value)}`;
  }
}
