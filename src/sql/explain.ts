import type { CommonTableExpression, Expression, QuerySetting, SampleClause, SelectStatement, SelectTableFunction } from './ast.js';
import { cteIdentity, cteReferenceScope, extendCteBindings, type ScopedCteBinding } from './cte-scope.js';
import type { ColumnDefinition, DataType, KeyExpressionDefinition, SkippingIndexDefinition } from '../storage/types.js';

export interface ExplainColumn {
  readonly name: string;
  readonly type?: DataType;
  readonly virtual?: true;
}

export interface ExplainSource {
  readonly table: string;
  readonly database?: string;
  readonly alias?: string;
  readonly aliasColumns?: readonly string[];
  readonly tableFunction?: SelectTableFunction;
  readonly subquery?: SelectStatement;
  readonly final?: boolean;
  readonly sample?: SampleClause;
}

export interface ExplainRelation {
  readonly table: string;
  readonly database: string;
  readonly qualifier: string;
  readonly columns: readonly ExplainColumn[];
  readonly keyExpressions?: readonly KeyExpressionDefinition[];
  readonly partitionExpressions?: readonly { readonly expression: Expression; readonly type: DataType }[];
  readonly samplingRange?: { readonly key: string; readonly lower: bigint; readonly upper: bigint };
  readonly label: string;
  readonly description?: string;
  readonly processor?: string;
  readonly query?: SelectStatement;
  readonly queryDatabase?: string;
  readonly primaryKey?: readonly string[];
  readonly skipIndexes?: readonly SkippingIndexDefinition[];
  readonly metadataCount?: boolean;
  readonly columnDefinitions?: readonly ColumnDefinition[];
  readonly unknownColumns?: boolean;
  readonly storageDatabase?: string;
}

export interface ExplainRead {
  readonly database: string;
  readonly table: string;
  readonly query: SelectStatement;
  readonly final: boolean;
  readonly primaryKey: readonly string[];
  readonly sample?: SampleClause;
}

interface PlanNode {
  readonly name: string;
  readonly description?: string;
  readonly details: readonly string[];
  readonly children: readonly PlanNode[];
  readonly columns: readonly ExplainColumn[];
  readonly outputColumns?: boolean;
  readonly processor: string;
  readonly indexes?: readonly ExplainIndex[];
  readonly read?: ExplainRead;
}

export interface ExplainIndex {
  readonly type: 'Partition' | 'PrimaryKey' | 'Skip';
  readonly keys: readonly string[];
  readonly condition: string;
  readonly name?: string;
  readonly description?: string;
}

interface PlannedQuery {
  readonly root: PlanNode;
  readonly columns: readonly ExplainColumn[];
  readonly output: readonly string[];
}

export interface ExplainContext {
  readonly expressionName: (expression: Expression) => string;
  readonly containsWindow: (expression: Expression) => boolean;
  readonly isAggregate: (name: string) => boolean;
  readonly resolve: (source: ExplainSource, database: string, query: SelectStatement) => Promise<ExplainRelation>;
  readonly values: (table: NonNullable<SelectStatement['valuesTable']>) => readonly ExplainColumn[];
  readonly unionDefaultMode: 'ALL' | 'DISTINCT' | '' | undefined;
  readonly setDefaultMode: (operator: 'INTERSECT' | 'EXCEPT') => 'ALL' | 'DISTINCT';
  readonly recursiveParts: (
    binding: ScopedCteBinding, name: string, visible: ReadonlyMap<string, ScopedCteBinding>,
  ) =>
    { readonly anchor: SelectStatement; readonly recursiveTerm: SelectStatement } | undefined;
  readonly recursiveTypeSteps: bigint;
  readonly materializedCtes?: (
    query: SelectStatement, inherited: ReadonlyMap<string, ScopedCteBinding>,
  ) => ReadonlyMap<CommonTableExpression, {
    readonly scope: ReadonlyMap<string, ScopedCteBinding>;
    readonly references: number;
  }>;
  readonly referencesCte: (
    query: SelectStatement, target: ScopedCteBinding, inherited: ReadonlyMap<string, ScopedCteBinding>,
  ) => boolean;
  readonly setColumns: (branches: readonly (readonly ExplainColumn[])[], recursive?: boolean) => readonly ExplainColumn[];
  readonly project: (
    query: SelectStatement, relations: readonly ExplainRelation[],
  ) => {
    readonly statement: SelectStatement;
    readonly columns: readonly ExplainColumn[];
    readonly output: readonly string[];
    readonly readColumns: readonly string[];
    readonly arrayJoins: readonly string[];
  };
  readonly subqueries: (query: SelectStatement) => readonly SelectStatement[];
  readonly indexes: (query: SelectStatement, relation: ExplainRelation) => readonly ExplainIndex[];
}

export interface ExplainOptions {
  readonly header: boolean;
  readonly description: boolean;
  readonly json: boolean;
  readonly indexes: boolean;
  readonly graph: boolean;
  readonly compact: boolean;
}

export function explainOptions(mode: 'plan' | 'pipeline', settings: readonly QuerySetting[]): ExplainOptions {
  const options = { header: false, description: true, json: false, indexes: false, graph: false, compact: true };
  const allowed = mode === 'plan' ? ['header', 'description', 'json', 'indexes'] : ['header', 'graph', 'compact'];
  for (const setting of settings) {
    const name = setting.name.toLowerCase();
    if (!allowed.includes(name)) throw new Error('Unknown EXPLAIN ' + mode.toUpperCase() + ' setting ' + setting.name);
    const value = setting.value;
    if (value !== undefined && (value.kind !== 'literal' ||
        ![true, false, 0, 1, 0n, 1n].includes(value.value as never))) {
      throw new Error('EXPLAIN setting ' + setting.name + ' must be 0 or 1');
    }
    const enabled = value === undefined || value.kind === 'literal' &&
      (value.value === true || value.value === 1 || value.value === 1n);
    Object.assign(options, { [name]: enabled });
  }
  return options;
}

function node(
  name: string, processor: string, columns: readonly ExplainColumn[], children: readonly PlanNode[] = [],
  details: readonly string[] = [], description?: string, outputColumns = false,
): PlanNode {
  return { name, processor, columns, children, details, outputColumns,
    ...(description === undefined ? {} : { description }) };
}

function aggregateNames(expression: Expression, context: ExplainContext, result: Set<string>): void {
  if (expression.kind === 'function') {
    if (context.isAggregate(expression.name)) {
      result.add(context.expressionName(expression));
      return;
    }
    for (const argument of expression.arguments) aggregateNames(argument, context, result);
  } else if (expression.kind === 'binary') {
    aggregateNames(expression.left, context, result);
    aggregateNames(expression.right, context, result);
  } else if (expression.kind === 'unary') aggregateNames(expression.operand, context, result);
  else if (expression.kind === 'tuple') {
    for (const item of expression.elements) aggregateNames(item, context, result);
  } else if (expression.kind === 'membership') {
    aggregateNames(expression.operand, context, result);
    for (const item of expression.values) aggregateNames(item, context, result);
  } else if (expression.kind === 'case') {
    if (expression.operand !== undefined) aggregateNames(expression.operand, context, result);
    for (const branch of expression.branches) {
      aggregateNames(branch.condition, context, result);
      aggregateNames(branch.result, context, result);
    }
    if (expression.elseExpression !== undefined) aggregateNames(expression.elseExpression, context, result);
  }
}

export async function buildExplainPlan(
  query: SelectStatement, database: string, options: ExplainOptions, context: ExplainContext,
): Promise<PlannedQuery> {
  type Binding = ScopedCteBinding & { readonly database?: string };
  type Materializations = {
    readonly entries: ReturnType<NonNullable<ExplainContext['materializedCtes']>>;
    readonly plans: Map<CommonTableExpression, Promise<PlannedQuery>>;
  };
  const extend = (definitions: readonly CommonTableExpression[], inherited: ReadonlyMap<string, Binding>, db: string) =>
    extendCteBindings(definitions, inherited, (cte, scope): Binding => ({
      query: cte.query, database: db, scope, definition: cteIdentity(cte),
      ...(cte.recursive === true ? { recursive: true as const } : {}),
    }));
  const build = async (
    statement: SelectStatement, currentDatabase: string, inherited: ReadonlyMap<string, Binding>,
    ancestors: ReadonlySet<SelectStatement>, working: ReadonlyMap<Binding, readonly ExplainColumn[]>,
    materializations: Materializations,
  ): Promise<PlannedQuery> => {
    if (ancestors.has(statement)) throw new Error('Recursive query in EXPLAIN');
    const nextAncestors = new Set([...ancestors, statement]);
    const bindings = extend(statement.ctes ?? [], inherited, currentDatabase);
    if (statement.union !== undefined && statement.union.length > 0) {
      const { union, unionHead, ...head } = statement;
      const modes = union.map((branch) => {
        if (branch.mode !== undefined) return branch.mode;
        const operator = branch.operator ?? 'UNION';
        if (operator !== 'UNION') return context.setDefaultMode(operator);
        if (context.unionDefaultMode === 'ALL' || context.unionDefaultMode === 'DISTINCT') return context.unionDefaultMode;
        throw new Error('Expected ALL or DISTINCT after UNION. Set union_default_mode to choose a default');
      });
      const first = await build(unionHead ?? head, currentDatabase, bindings, nextAncestors, working, materializations);
      const rest = await Promise.all(union.map((branch) =>
        build(branch.query, currentDatabase, bindings, nextAncestors, working, materializations)));
      const columns = context.setColumns([first.columns, ...rest.map((result) => result.columns)]);
      let current = first.root;
      const groups: { root: PlanNode; operator?: 'UNION' | 'EXCEPT'; mode?: string }[] = [];
      for (let index = 0; index < union.length; index += 1) {
        const operator = union[index]!.operator ?? 'UNION';
        const right = rest[index]!.root;
        if (operator === 'INTERSECT') {
          current = node('Intersect', 'SetOperationTransform', columns, [current, right], [], modes[index]);
        } else {
          groups.push({ root: current, operator, mode: modes[index]! });
          current = right;
        }
      }
      groups.push({ root: current });
      let root = groups[0]!.root;
      for (let index = 1; index < groups.length; index += 1) {
        const previous = groups[index - 1]!;
        root = node(previous.operator === 'EXCEPT' ? 'Except' : 'Union', 'SetOperationTransform',
          columns, [root, groups[index]!.root], [], previous.mode);
      }
      return { ...first, root, columns };
    }
    if (statement.valuesTable !== undefined) {
      const columns = context.values(statement.valuesTable);
      return { root: node('ReadFromStorage', 'SourceFromSingleChunk 0 → 1', columns, [], [], 'Values'),
        columns, output: columns.map((column) => column.name) };
    }
    const source = async (reference: ExplainSource): Promise<{ root: PlanNode; relation: ExplainRelation }> => {
      const binding = reference.database === undefined && reference.tableFunction === undefined && reference.subquery === undefined
        ? bindings.get(reference.table) : undefined;
      const workingColumns = binding === undefined ? undefined : working.get(binding);
      if (workingColumns !== undefined) {
        return {
          root: node('ReadFromRecursiveCTEStep', 'RecursiveCTESource', workingColumns),
          relation: { table: reference.table, database: currentDatabase, qualifier: reference.alias ?? reference.table,
            columns: workingColumns, label: 'ReadFromRecursiveCTEStep' },
        };
      }
      const parts = binding?.recursive === true ? context.recursiveParts(binding, reference.table, bindings) : undefined;
      if (binding !== undefined && parts !== undefined) {
        if (binding.definition.materialized === true) {
          throw new Error(`MATERIALIZED is not supported for the recursive CTE '${reference.table}' itself in recursive WITH`);
        }
        const bindingDatabase = binding.database ?? currentDatabase;
        const visible = cteReferenceScope(bindings, reference.table, binding);
        const scope = extend(binding.query.ctes ?? [], visible, bindingDatabase);
        let columns = (await build(parts.anchor, bindingDatabase, scope, nextAncestors, working, materializations)).columns;
        let step = 0n;
        for (;;) {
          const recursiveScope = new Map(scope);
          recursiveScope.set(reference.table, binding);
          const recursiveWorking = new Map(working);
          recursiveWorking.set(binding, columns);
          const term = await build(parts.recursiveTerm, bindingDatabase, recursiveScope, new Set(), recursiveWorking, materializations);
          if (columns.length !== term.columns.length) {
            throw new Error('Recursive CTE requires the same number of columns in each term');
          }
          if (step >= context.recursiveTypeSteps) break;
          const widened = context.setColumns([columns, term.columns], true);
          step += 1n;
          if (widened.every((column, index) => column.type === columns[index]?.type)) break;
          columns = widened;
          if (step >= context.recursiveTypeSteps) break;
        }
        return {
          root: node('ReadFromRecursiveCTEStep', 'RecursiveCTESource', columns, [], [], 'Recursive CTE ' + reference.table),
          relation: { table: reference.table, database: currentDatabase, qualifier: reference.alias ?? reference.table,
            columns, label: 'ReadFromRecursiveCTEStep' },
        };
      }
      const nested = reference.subquery ?? binding?.query;
      if (nested !== undefined) {
        if (reference.final) throw new Error('FINAL is not supported for derived query sources');
        const visible = binding === undefined ? bindings : cteReferenceScope(bindings, reference.table, binding);
        const entry = binding?.definition.materialized === true ? materializations.entries.get(binding.definition) : undefined;
        if (binding !== undefined && entry !== undefined) {
          for (const target of working.keys()) {
            if (context.referencesCte(binding.query, target, visible)) {
              throw new Error(`Materialized CTE '${reference.table}' cannot read recursive CTE '${target.definition.name}' from its recursive member`);
            }
          }
        }
        let result: PlannedQuery;
        if (binding !== undefined && entry !== undefined && entry.references > 1) {
          let plan = materializations.plans.get(binding.definition);
          if (plan === undefined) {
            plan = Promise.resolve().then(() => build(binding.query, binding.database ?? currentDatabase,
              entry.scope, nextAncestors, working, materializations));
            materializations.plans.set(binding.definition, plan);
          }
          result = await plan;
          return {
            root: node('ReadFromMemoryStorage', 'SourceFromMemoryStorage', result.columns),
            relation: { table: reference.table, database: currentDatabase, qualifier: reference.alias ?? reference.table,
              columns: result.columns, label: 'ReadFromMemoryStorage' },
          };
        }
        result = await build(nested, binding?.database ?? currentDatabase, visible, nextAncestors, working, materializations);
        const names = reference.subquery === undefined ? undefined : reference.aliasColumns;
        if (names !== undefined && (names.length !== result.columns.length || new Set(names).size !== names.length)) {
          throw new Error('Invalid column aliases for ' + reference.table);
        }
        const columns = names === undefined ? result.columns :
          result.columns.map((column, index) => ({ ...column, name: names[index]! }));
        return { root: result.root, relation: { table: reference.table, database: currentDatabase,
          qualifier: reference.alias ?? reference.table, columns, label: 'Subquery' } };
      }
      const relation = await context.resolve(reference, currentDatabase, statement);
      if (relation.query !== undefined) {
        const result = await buildBlock(relation.query, relation.queryDatabase ?? relation.database, new Map(), nextAncestors, new Map());
        return { root: result.root, relation: { ...relation, columns: result.columns } };
      }
      const indexes = options.indexes ? context.indexes(statement, relation) : [];
      const indexDetails = indexes.length === 0 ? [] : ['Indexes:', ...indexes.map((index) =>
        index.type === 'PrimaryKey' || index.type === 'Partition' ? '  ' + index.type + ' (' + index.keys.join(', ') + '): ' + index.condition :
          '  ' + (index.description?.startsWith('minmax ') ? 'MinMax' : 'Skip') + ' ' + index.name +
            ' (' + index.keys.join(', ') + '): ' + index.condition)];
      const root = node(relation.label, relation.processor ?? (relation.label === 'ReadFromSystemOne' ? 'SourceFromSingleChunk' :
        relation.label === 'ReadFromSystemNumbers' ? 'NumbersRange 0 → 1' :
        relation.label === 'ReadFromMergeTree' ? 'MergeTreeSelect' : 'ReadSource'),
      relation.columns, [], indexDetails, relation.description,
      relation.label !== 'ReadFromSystemOne' && relation.label !== 'ReadFromStorage');
      const indexed = indexes.length === 0 ? root : { ...root, indexes };
      const read = relation.label === 'ReadFromMergeTree' ? {
        database: relation.storageDatabase ?? relation.database, table: relation.table, query: statement,
        final: reference.final ?? false, primaryKey: relation.primaryKey ?? [],
        ...(reference.sample === undefined ? {} : { sample: reference.sample }),
      } : undefined;
      const source = read === undefined ? indexed : { ...indexed, read };
      return { root: reference.final ? node('Final', 'FinalTransform', relation.columns, [source]) : source, relation };
    };
    let root: PlanNode;
    const relations: ExplainRelation[] = [];
    if (statement.table === undefined) {
      root = node(statement.valuesTable === undefined ? 'ReadFromSystemOne' : 'ReadFromValues',
        'SourceFromSingleChunk', [], [], [], undefined, false);
    } else {
      const first = await source({ ...statement, table: statement.table });
      root = first.root;
      relations.push(first.relation);
    }
    for (const join of statement.joins) {
      const right = await source(join);
      relations.push(right.relation);
      const details = ['Type: ' + join.type.toLowerCase() + ' | Strictness: ' + join.strictness.toLowerCase()];
      if (join.on !== undefined) details.push('Join conditions: ' + context.expressionName(join.on));
      if (join.using !== undefined) details.push('Using: ' + join.using.join(', '));
      root = node('Join', 'JoiningTransform', relations.flatMap((relation) => relation.columns),
        [root, right.root], details, join.type + ' JOIN');
    }
    const projected = context.project(statement, relations);
    statement = projected.statement;
    if (relations.length === 1 && root.children.length === 0 &&
        ['ReadFromMergeTree', 'ReadFromMemoryStorage'].includes(root.name)) {
      root = { ...root, columns: root.columns.filter((column) => projected.readColumns.includes(column.name)) };
    }
    const subqueries = context.subqueries(statement);
    if (subqueries.length > 0) {
      const nested = await Promise.all(subqueries.map((subquery) =>
        buildBlock(subquery, currentDatabase, bindings, nextAncestors, working)));
      root = node('Subqueries', 'SubqueryTransform', root.columns, [root, ...nested.map((result) => result.root)]);
    }
    if (relations.length === 1 && relations[0]?.metadataCount && statement.joins.length === 0 &&
        !statement.final && statement.sample === undefined && !statement.distinct && !statement.withTotals && !statement.groupByAll &&
        statement.groupBy.length === 0 && statement.groupByModifier === undefined && statement.groupingSets === undefined &&
        statement.prewhere === undefined && statement.where === undefined && statement.having === undefined &&
        statement.qualify === undefined && statement.arrayJoin === undefined && statement.limit === undefined &&
        statement.offset === undefined && statement.limitBy === undefined && statement.orderBy.length === 0 &&
        statement.items.length > 0 && statement.items.every(({ expression }) => expression.kind === 'function' &&
          expression.name.toLowerCase() === 'count' && expression.parameters === undefined &&
          (expression.arguments.length === 0 || expression.arguments.length === 1 && expression.arguments[0]?.kind === 'star'))) {
      return { root: node('ReadFromPreparedSource', 'SourceFromSingleChunk', projected.columns, [], [], 'Optimized trivial count'),
        columns: projected.columns, output: projected.output };
    }
    const filter = (expression: Expression, clause: string): void => {
      root = node('Filter', 'FilterTransform', root.columns, [root],
        ['Filter column: ' + context.expressionName(expression)],
        '(' + clause + ' + Change column names to column identifiers)');
    };
    if (statement.prewhere !== undefined) filter(statement.prewhere, 'PREWHERE');
    if (statement.arrayJoin !== undefined) {
      root = node('ArrayJoin', 'ArrayJoinTransform', root.columns, [root],
        statement.arrayJoin.items.map((item) => context.expressionName(item.expression)),
        statement.arrayJoin.left ? 'LEFT ARRAY JOIN' : 'ARRAY JOIN');
    }
    for (const expression of projected.arrayJoins) {
      root = node('ArrayJoin', 'ArrayJoinTransform', root.columns, [root], [expression], 'arrayJoin');
    }
    if (statement.where !== undefined) filter(statement.where, 'WHERE');
    const aggregates = new Set<string>();
    for (const item of statement.items) aggregateNames(item.expression, context, aggregates);
    if (statement.having !== undefined) aggregateNames(statement.having, context, aggregates);
    if (statement.groupByAll || statement.groupBy.length > 0 || statement.groupingSets !== undefined ||
        statement.groupByModifier !== undefined || aggregates.size > 0) {
      const keys = statement.groupBy.map(context.expressionName);
      root = node('Aggregating', 'AggregatingTransform', projected.columns, [root],
        [keys.length === 0 ? 'Keys:' : 'Keys: ' + keys.join(', '), 'Aggregates: ' + [...aggregates].join(', '), 'Skip merging: 0']);
    }
    if (statement.having !== undefined) filter(statement.having, 'HAVING');
    if (statement.items.some((item) => context.containsWindow(item.expression)) ||
        statement.qualify !== undefined && context.containsWindow(statement.qualify)) {
      root = node('Window', 'WindowTransform', projected.columns, [root]);
    }
    if (statement.qualify !== undefined) filter(statement.qualify, 'QUALIFY');
    const hasProjection = statement.table !== undefined && statement.items.some((item) =>
      item.alias !== undefined && item.expression.kind === 'identifier' ||
      item.expression.kind !== 'identifier' && item.expression.kind !== 'star' && item.expression.kind !== 'windowFunction' &&
      !(item.expression.kind === 'function' && context.isAggregate(item.expression.name)));
    if (hasProjection) root = node('Expression', 'ExpressionTransform', projected.columns, [root], [], 'Projection');
    if (statement.distinct) {
      root = node('Distinct', 'DistinctTransform', projected.columns, [root],
        ['Columns: ' + projected.output.join(', ')], 'DISTINCT');
    }
    if (statement.orderBy.length > 0) {
      const order = statement.orderBy.map((item) => context.expressionName(item.expression) + ' ' + item.direction);
      root = node('Sorting', 'SortingTransform', projected.columns, [root],
        ['Sort description: ' + order.join(', ')], 'Sorting for ORDER BY');
      if (statement.orderBy.some((item) => item.fill !== undefined)) {
        root = node('Filling', 'FillingTransform', projected.columns, [root], [], 'WITH FILL');
      }
    }
    if (statement.limitBy !== undefined) {
      const keys = statement.limitBy.all ? statement.items.filter(({ expression }) => {
        const aggregates = new Set<string>();
        aggregateNames(expression, context, aggregates);
        return aggregates.size === 0;
      }).map(({ expression }) => context.expressionName(expression)) :
        statement.limitBy.expressions.map(context.expressionName);
      root = node('LimitBy', 'LimitByTransform', projected.columns, [root],
        ['Columns: ' + keys.join(', '), 'Length ' + statement.limitBy.limit, 'Offset ' + statement.limitBy.offset]);
    }
    if (statement.limit !== undefined || statement.offset !== undefined) {
      root = node('Limit', 'Limit', projected.columns, [root],
        [...(statement.limit === undefined ? [] : ['Limit ' + statement.limit]), 'Offset ' + (statement.offset ?? 0),
          ...(statement.limitWithTies ? ['WITH TIES'] : [])],
        statement.limitWithTies ? 'LIMIT WITH TIES' : undefined);
    }
    return { root, columns: projected.columns, output: projected.output };
  };
  const buildBlock = async (
    statement: SelectStatement, db: string, inherited: ReadonlyMap<string, Binding>,
    ancestors: ReadonlySet<SelectStatement>, working: ReadonlyMap<Binding, readonly ExplainColumn[]>,
  ): Promise<PlannedQuery> => {
    const materializations: Materializations = {
      entries: context.materializedCtes?.(statement, inherited) ?? new Map(), plans: new Map(),
    };
    const result = await build(statement, db, inherited, ancestors, working, materializations);
    let root = result.root;
    for (const [definition, plan] of materializations.plans) {
      const source = await plan;
      const materialize = node('MaterializingCTE', 'MaterializingCTE', source.columns, [source.root], [],
        'Materializing CTE: ' + definition.name);
      root = node('MaterializingCTEs', 'MaterializingCTEs', root.columns, [root, materialize], [],
        'Materialize CTEs before main query execution');
    }
    return { ...result, root };
  };
  return buildBlock(query, database, new Map(), new Set(), new Map());
}

export function explainReads(plan: PlannedQuery): readonly ExplainRead[] {
  const reads: ExplainRead[] = [];
  const visit = (current: PlanNode): void => {
    if (current.read !== undefined) reads.push(current.read);
    const children = current.name === 'Subqueries' ? current.children.slice(0, 1) : current.children;
    for (const child of children) visit(child);
  };
  visit(plan.root);
  return reads;
}

function columnHeader(columns: readonly ExplainColumn[]): string {
  return columns.map((column) => column.name + ' ' + (column.type ?? 'Unknown')).join(', ');
}

export function renderExplain(plan: PlannedQuery, mode: 'plan' | 'pipeline', options: ExplainOptions): string[] {
  if (mode === 'plan' && options.json) {
    let id = 0;
    const json = (current: PlanNode): object => {
      const children = current.children.map(json);
      const result: Record<string, unknown> = { 'Node Type': current.name, 'Node Id': current.name + '_' + id++ };
      if (options.description && current.description !== undefined) result.Description = current.description;
      if (options.header) result.Header = current.columns.map((column) => ({ Name: column.name, Type: column.type ?? 'Unknown' }));
      if (current.indexes !== undefined) result.Indexes = current.indexes.map((index) => ({
        Type: index.type,
        ...(index.name === undefined ? {} : { Name: index.name }),
        ...(options.description && index.description !== undefined ? { Description: index.description } : {}),
        ...(index.type === 'PrimaryKey' || index.type === 'Partition' ? { Keys: index.keys } : {}),
        Condition: index.condition,
      }));
      if (children.length > 0) result.Plans = children;
      return result;
    };
    return [JSON.stringify([{ Plan: json(plan.root) }], null, 2)];
  }
  if (mode === 'pipeline') {
    const root = plan.root.name === 'Expression' ? plan.root :
      node('Expression', 'ExpressionTransform', plan.columns, [plan.root]);
    if (options.graph) {
      const lines = ['digraph', '{', '  rankdir="LR";'];
      const edges: string[] = [];
      let id = 0;
      const graph = (current: PlanNode): number => {
        const children = current.children.map(graph);
        const index = id++;
        lines.push('  n' + index + ' [label=' + JSON.stringify(current.name + '\n' + current.processor) + '];');
        for (const child of children) edges.push('  n' + child + ' -> n' + index + ';');
        return index;
      };
      graph(root);
      return [...lines, ...edges, '}'];
    }
    const lines: string[] = [];
    const pipeline = (current: PlanNode, depth: number): void => {
      const indent = ' '.repeat(depth);
      lines.push(indent + '(' + current.name + ')', indent + current.processor);
      if (options.header) lines.push(indent + 'Header: ' + columnHeader(current.columns));
      for (const child of current.children) pipeline(child, depth + 2);
    };
    pipeline(root, 0);
    return lines;
  }
  const lines = ['Output: ' + plan.output.join(', '), ''];
  const tree = (current: PlanNode, indent: string, prefix: string): void => {
    lines.push(indent + prefix + current.name +
      (options.description && current.description !== undefined ? ' (' + current.description + ')' : ''));
    const detailIndent = indent + (prefix === '├──' ? '│  ' : prefix === '└──' ? '   ' : '');
    const detailPrefix = current.children.length > 0 ? '│  ' : '   ';
    const details = [...current.details];
    if (options.header) details.unshift('Header: ' + columnHeader(current.columns));
    if (current.outputColumns && current.columns.length > 0) {
      details.push('Output: ' + current.columns.map((column) => column.name).join(', '));
    }
    for (const detail of details) lines.push(detailIndent + detailPrefix + detail);
    current.children.forEach((child, index) => tree(child, detailIndent,
      index === current.children.length - 1 ? '└──' : '├──'));
  };
  tree(plan.root, '', '');
  return lines;
}
