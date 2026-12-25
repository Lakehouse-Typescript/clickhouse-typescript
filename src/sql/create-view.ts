import { ClickHouseError } from '../error-definitions.js';
import type { ColumnDefinition, DataType } from '../storage/types.js';
import type { QuerySetting, SelectStatement } from './ast.js';
import {
  matchesWord, parseCluster, parseComment, parseStorage, parseTableElements, parseUuid, type StorageDeclaration, type TableElements,
} from './create-table.js';
import { parseRefresh, type RefreshClause } from './refresh-schedule.js';
import type { QualifiedName, StatementCursor } from './statement-cursor.js';

export type ViewColumn = Pick<ColumnDefinition, 'name' | 'type' | 'comment'>;

export interface ViewSecurity {
  readonly security?: 'DEFINER' | 'INVOKER' | 'NONE';
  /** A user name, or `CURRENT_USER`. */
  readonly definer?: string;
}

interface ViewStatement extends ViewSecurity {
  readonly database?: string;
  readonly name: string;
  readonly uuid?: string;
  readonly ifNotExists: boolean;
  readonly orReplace: boolean;
  readonly clusterName?: string;
  readonly columns?: readonly ViewColumn[];
  readonly comment?: string;
  readonly query: SelectStatement;
  readonly querySql: string;
}

export interface CreateViewStatement extends ViewStatement {
  readonly kind: 'createView';
}

export interface CreateMaterializedViewStatement extends ViewStatement {
  readonly kind: 'createMaterializedView';
  readonly target?: QualifiedName;
  readonly elements?: TableElements;
  readonly storage: StorageDeclaration;
  readonly populate?: true;
  readonly refresh?: RefreshClause;
  /** The view does not run its first refresh. */
  readonly empty?: true;
  /** The definition between the target and the query, for ON CLUSTER. */
  readonly definitionSql: string;
}

/** Reads a statement after `CREATE [OR REPLACE] [MATERIALIZED] VIEW`. */
export function parseCreateView(
  cursor: StatementCursor, materialized: boolean, orReplace: boolean,
): (CreateViewStatement | CreateMaterializedViewStatement) & { readonly querySettings?: readonly QuerySetting[] } {
  const ifNotExists = cursor.words('IF', 'NOT', 'EXISTS');
  if (orReplace && ifNotExists) throw cursor.error('OR REPLACE cannot be combined with IF NOT EXISTS');
  const name = cursor.qualifiedName();
  const uuid = parseUuid(cursor);
  const clusterName = parseCluster(cursor);
  const refresh = materialized && cursor.word('REFRESH') ? parseRefresh(cursor) : undefined;
  let target: QualifiedName | undefined;
  if (materialized && cursor.words('TO', 'INNER', 'UUID')) cursor.string();
  else if (materialized && cursor.word('TO')) target = cursor.qualifiedName();
  const definitionStart = cursor.peek().position;
  const elements = cursor.symbol('(') ? parseTableElements(cursor) : undefined;
  let security = parseSecurity(cursor);
  const { storage, querySettings } = materialized ? parseStorage(cursor) : { storage: {}, querySettings: [] };
  if (target !== undefined && Object.keys(storage).length > 0) {
    throw new ClickHouseError('INCORRECT_QUERY', "When creating a materialized view you can't declare both 'TO [db].[table]' and 'ENGINE'.");
  }
  security = { ...security, ...parseSecurity(cursor) };
  let comment = parseComment(cursor);
  security = { ...security, ...parseSecurity(cursor) };
  const populate = materialized && cursor.word('POPULATE');
  if (populate && refresh !== undefined) {
    throw new ClickHouseError('SYNTAX_ERROR', "When creating a refreshable materialized view you can't declare 'POPULATE': the first " +
      "refresh fills the view (declare 'EMPTY' to skip it).");
  }
  const empty = !populate && materialized && cursor.word('EMPTY');
  const definitionSql = cursor.text(definitionStart);
  cursor.expectWord('AS');
  const queryStart = cursor.peek().position;
  const query = cursor.select();
  const querySql = cursor.text(queryStart).trim();
  comment ??= parseComment(cursor);
  const columns = elements === undefined ? undefined : viewColumns(elements, materialized);
  const common = {
    ...name, ifNotExists, orReplace, ...security,
    ...(uuid === undefined ? {} : { uuid }),
    ...(clusterName === undefined ? {} : { clusterName }),
    ...(columns === undefined ? {} : { columns }),
    ...(comment === undefined ? {} : { comment }),
    query, querySql,
  };
  if (!materialized) return { kind: 'createView', ...common };
  return {
    kind: 'createMaterializedView', ...common, storage, definitionSql,
    ...(target === undefined ? {} : { target }),
    ...(elements === undefined ? {} : { elements }),
    ...(populate ? { populate } : {}), ...(refresh === undefined ? {} : { refresh, ...(empty ? { empty } : {}) }),
    ...(querySettings.length === 0 ? {} : { querySettings }),
  };
}

function viewColumns(elements: TableElements, materialized: boolean): readonly ViewColumn[] {
  if (!materialized && (elements.indexes.length > 0 || elements.constraints.length > 0 || elements.projections.length > 0)) {
    throw new ClickHouseError('NOT_IMPLEMENTED', 'Views have no indexes, constraints and projections');
  }
  const names = new Set<string>();
  return elements.columns.map((column) => {
    if (names.has(column.name)) {
      throw new ClickHouseError('ILLEGAL_COLUMN', `Cannot add column ${column.name}: column with this name already exists.`);
    }
    names.add(column.name);
    if (column.type === undefined) throw new ClickHouseError('NOT_IMPLEMENTED', 'Columns of a view need a data type');
    if (column.defaultKind !== undefined || column.codecs !== undefined || column.ttl !== undefined) {
      throw new ClickHouseError('NOT_IMPLEMENTED', 'Columns of a view can only have a data type and a comment');
    }
    return { name: column.name, type: column.type as DataType, ...(column.comment === undefined ? {} : { comment: column.comment }) };
  });
}

/** Reads `DEFINER = user SQL SECURITY DEFINER`, in both orders. */
export function parseSecurity(cursor: StatementCursor): ViewSecurity {
  let definer: string | undefined;
  let security: ViewSecurity['security'];
  for (let clause = 0; clause < 2; clause += 1) {
    if (matchesWord(cursor, 'DEFINER') && cursor.word('DEFINER')) {
      cursor.operator('=');
      definer = cursor.peek().kind === 'string' ? cursor.string() : cursor.identifier();
      if (/^CURRENT_USER$/i.test(definer) && cursor.symbol('(')) cursor.expectSymbol(')');
      security ??= 'DEFINER';
    } else if (cursor.words('SQL', 'SECURITY')) {
      security = cursor.word('DEFINER') ? 'DEFINER' : cursor.word('INVOKER') ? 'INVOKER' : undefined;
      if (security === undefined) {
        cursor.expectWord('NONE');
        security = 'NONE';
      }
    }
  }
  return { ...(definer === undefined ? {} : { definer }), ...(security === undefined ? {} : { security }) };
}
