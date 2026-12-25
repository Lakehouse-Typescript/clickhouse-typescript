import type {
  ColumnValue,
  ColumnDefaultKind,
  DataType,
  DictionaryDefinition,
  ExactNumericLiteral,
} from '../storage/types.js';
import type { AccessPrivilege } from '../storage/access-control.js';
import type { BackgroundAction, SyncReplicaMode } from '../storage/background-actions.js';
import type { JsonObject } from '../storage/json-data.js';
import type { AlterTableStatement, PartitionReference } from './alter-commands.js';
import type { CreateTableStatement } from './create-table.js';
import type { CreateMaterializedViewStatement, CreateViewStatement } from './create-view.js';
import type { AlterDatabaseStatement, CreateDatabaseStatement } from './database-statements.js';
import type { InsertColumn } from './insert-columns.js';
import type { ObjectStatement } from './object-statements.js';
import type { ViewTableFunction } from './parameterized-views.js';
import type { ShowAccessStatement, ShowCreateStatement, ShowStatement } from './show-statements.js';
import type { ViewActionStatement } from './view-actions.js';

export type WindowFrameUnit = 'ROWS' | 'RANGE' | 'GROUPS';
export type WindowIntervalUnit = 'SECOND' | 'MINUTE' | 'HOUR' | 'DAY' | 'WEEK' | 'MONTH' | 'QUARTER' | 'YEAR';

export type WindowFrameBound =
  | { readonly kind: 'unbounded'; readonly direction: 'PRECEDING' | 'FOLLOWING' }
  | { readonly kind: 'currentRow' }
  | {
      readonly kind: 'offset';
      readonly offset: number;
      readonly expression?: Expression;
      readonly direction: 'PRECEDING' | 'FOLLOWING';
    }
  | {
      readonly kind: 'interval';
      readonly offset: number;
      readonly unit: WindowIntervalUnit;
      readonly direction: 'PRECEDING' | 'FOLLOWING';
    };

export interface WindowFrame {
  readonly unit: WindowFrameUnit;
  readonly start: WindowFrameBound;
  readonly end: WindowFrameBound;
}

export type Expression =
  | {
      readonly kind: 'literal';
      readonly value: ColumnValue;
      readonly numericText?: string;
      readonly dataType?: DataType;
      readonly displayName?: string;
    }
  | { readonly kind: 'queryParameter'; readonly name: string; readonly dataType: DataType; readonly typeText?: string }
  | { readonly kind: 'identifier'; readonly name: string }
  | { readonly kind: 'star'; readonly qualifier?: string }
  /** The names are those that enable_named_columns_in_function_tuple gives the elements. */
  | { readonly kind: 'tuple'; readonly elements: readonly Expression[]; readonly elementNames?: readonly string[] }
  | {
      readonly kind: 'case';
      readonly operand?: Expression;
      readonly branches: readonly { readonly condition: Expression; readonly result: Expression }[];
      readonly elseExpression?: Expression;
      readonly displayName: string;
    }
  | { readonly kind: 'unary'; readonly operator: string; readonly operand: Expression; readonly literalSign?: true }
  | { readonly kind: 'binary'; readonly operator: string; readonly left: Expression; readonly right: Expression }
  | { readonly kind: 'function'; readonly name: string; readonly arguments: readonly Expression[];
      readonly parameters?: readonly Expression[]; readonly displayName?: string; readonly originalName?: string;
      readonly arrayLiteral?: true; readonly correlated?: CorrelatedValues;
      /** Column names of the arguments, only for formatRow. */
      readonly argumentNames?: readonly string[];
      /** As in a tuple, only for the function `tuple`. */
      readonly elementNames?: readonly string[];
      /** What follows a column matcher inside an expression, such as EXCEPT. Only for the function `columns`. */
      readonly modifiers?: readonly SelectModifier[] }
  | { readonly kind: 'lambda'; readonly parameters: readonly string[]; readonly body: Expression }
  | {
      readonly kind: 'windowFunction';
      readonly name: string;
      readonly arguments: readonly Expression[];
      readonly parameters?: readonly Expression[];
      readonly partitionBy: readonly Expression[];
      readonly orderBy: readonly OrderItem[];
      readonly base?: string;
      readonly windowName?: string;
      readonly frame?: WindowFrame;
      readonly nullTreatment?: 'IGNORE' | 'RESPECT';
      readonly originalName?: string;
      readonly displayName: string;
    }
  | { readonly kind: 'scalarSubquery'; readonly query: SelectStatement; readonly displayName: string }
  | { readonly kind: 'existsSubquery'; readonly query: SelectStatement; readonly displayName: string }
  | {
      readonly kind: 'membership';
      readonly operand: Expression;
      readonly values: readonly Expression[];
      readonly subquery?: SelectStatement;
      readonly subquerySql?: string;
      readonly global?: true;
      readonly shardValues?: ReadonlyMap<string, readonly Expression[]>;
      readonly constantSet?: true;
      readonly preparedSet?: { readonly types: readonly DataType[]; readonly keys: ReadonlySet<string> };
      readonly tupleAsValue?: true;
      /** The right side as written, if all of it is constant. Its set follows ClickHouse's rules for constant sets. */
      readonly constants?: readonly Expression[];
      /** The values were written as a list, so one value in it is still a list. */
      readonly valueList?: true;
      readonly nullAsFalse?: true;
      readonly displayName?: string;
      readonly negated: boolean;
    };

export interface SelectItem {
  readonly expression: Expression;
  readonly alias?: string;
  readonly outputName?: string;
  /** The name in its table of a column that `*` or COLUMNS stands for. */
  readonly sourceName?: string;
  /** Name of the column in the result, as ClickHouse writes it. */
  readonly columnName?: (identifier?: (name: string) => string) => string;
  readonly valueKey?: string;
  readonly modifiers?: readonly SelectModifier[];
}

export type SelectModifier =
  | { readonly kind: 'except'; readonly columns: readonly string[]; readonly pattern?: string; readonly strict?: true }
  | { readonly kind: 'like'; readonly pattern: string; readonly caseInsensitive: boolean; readonly negated: boolean }
  | {
      readonly kind: 'replace';
      readonly replacements: readonly { readonly column: string; readonly expression: Expression }[];
    }
  | { readonly kind: 'apply'; readonly functionName: string; readonly originalName?: string; readonly sqlFunction?: string;
      readonly parameters?: readonly Expression[];
      readonly lambda?: Extract<Expression, { kind: 'lambda' }> };

export interface OrderItem {
  readonly expression: Expression;
  readonly direction: 'ASC' | 'DESC';
  readonly all?: true;
  readonly nulls?: 'FIRST' | 'LAST';
  /** The language whose order texts have. */
  readonly collation?: string;
  readonly fill?: FillSpecification;
}

export interface FillSpecification {
  readonly from?: Expression;
  readonly to?: Expression;
  readonly step?: Expression;
  readonly staleness?: Expression;
}

export interface InterpolateItem {
  readonly column: string;
  readonly expression?: Expression;
}

export interface InterpolateClause {
  readonly items?: readonly InterpolateItem[];
}

export interface QuerySetting {
  readonly name: string;
  readonly value?: Expression;
}

export interface WindowSpecification {
  /** The named window that this one extends, as in OVER (w ORDER BY x). */
  readonly base?: string;
  readonly partitionBy: readonly Expression[];
  readonly orderBy: readonly OrderItem[];
  readonly frame?: WindowFrame;
}

export interface WindowDefinition extends WindowSpecification {
  readonly name: string;
}

/** The results of a subquery for each combination of the outer values that it uses. */
export interface CorrelatedValues {
  readonly values: ReadonlyMap<string, ColumnValue>;
  readonly type?: DataType;
}

/** Rows of a result: a negative number counts from the end, and one between 0 and 1 is a share of all rows. */
export interface RowRange {
  readonly limit?: number;
  readonly offset?: number;
}

export interface LimitByClause {
  readonly limit: number;
  readonly offset: number;
  readonly limitExpression?: Expression;
  readonly offsetExpression?: Expression;
  readonly expressions: readonly Expression[];
  readonly all?: true;
}

export type UnionMode = 'ALL' | 'DISTINCT';
export type SetOperationOperator = 'UNION' | 'INTERSECT' | 'EXCEPT';

export interface UnionBranch {
  readonly operator?: SetOperationOperator;
  readonly mode?: UnionMode;
  readonly query: SelectStatement;
}

export type JoinType = 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS' | 'ASOF';
export type JoinStrictness = 'ALL' | 'ANY' | 'SEMI' | 'ANTI';

export interface NumbersTableFunction {
  readonly sourceName?: 'numbers_mt' | 'zeros' | 'zeros_mt' | 'generate_series';
  readonly arguments?: readonly Expression[];
  readonly start: bigint;
  readonly endExclusive?: bigint;
  readonly step: bigint;
}

/** A table function inside remote() and cluster(), which the other server runs. */
export interface RemoteSource {
  readonly text: string;
  readonly tableFunction?: SelectTableFunction;
  /** The query of view(). */
  readonly query?: SelectStatement;
}

export type RemoteTableFunction =
  | {
      readonly kind: 'cluster';
      readonly clusterName: string;
      /** Reads every replica as if it were a shard. */
      readonly allReplicas?: boolean;
      readonly database: string;
      readonly table: string;
      readonly source?: RemoteSource;
      readonly shardingKey?: Expression;
    }
  | {
      readonly kind: 'remote';
      readonly address: string;
      readonly database: string;
      readonly table: string;
      /** What is read on the other server instead of a table. */
      readonly source?: RemoteSource;
      readonly user: string;
      readonly password: string;
      readonly secure?: boolean;
      readonly shardingKey?: Expression;
    };

export interface FileTableFunction {
  readonly kind: 'file';
  readonly path: string | readonly string[];
  readonly format?: string;
  readonly structure?: string;
  readonly compression?: string;
}

/** A table without rows. It accepts every row and drops it. */
export interface NullTableFunction {
  readonly kind: 'null';
  readonly structure: string;
}

export type InsertTableFunction = RemoteTableFunction | FileTableFunction | NullTableFunction;

export interface PrimesTableFunction {
  readonly kind: 'primes';
  readonly arguments: readonly Expression[];
}

export interface FormatTableFunction {
  readonly kind: 'format';
  readonly arguments: readonly Expression[];
}

export interface InputTableFunction {
  readonly kind: 'input';
  readonly structure: Expression;
}

export interface MergeTableFunction {
  readonly kind: 'merge';
  readonly arguments: readonly Expression[];
}

export interface GenerateRandomTableFunction {
  readonly kind: 'generateRandom';
  readonly arguments: readonly Expression[];
  readonly settings?: readonly QuerySetting[];
}

export type SelectTableFunction = NumbersTableFunction | InsertTableFunction | FormatTableFunction | InputTableFunction |
  MergeTableFunction | GenerateRandomTableFunction | PrimesTableFunction | ViewTableFunction;

export interface CommonTableExpression {
  readonly name: string;
  readonly query: SelectStatement;
  readonly recursive?: true;
  readonly materialized?: true;
}

export interface WithExpressionDefinition {
  readonly name: string;
  readonly expression: Expression;
}

export interface JoinClause {
  readonly type: JoinType;
  readonly strictness: JoinStrictness;
  readonly global?: true;
  readonly implicitStrictness?: boolean;
  readonly natural?: boolean;
  readonly database?: string;
  readonly table: string;
  readonly tableFunction?: SelectTableFunction;
  readonly subquery?: SelectStatement;
  readonly alias?: string;
  readonly aliasColumns?: readonly string[];
  readonly final?: boolean;
  readonly sample?: SampleClause;
  readonly asofLeft?: boolean;
  readonly on?: Expression;
  readonly using?: readonly string[];
}

export interface SampleClause {
  readonly size: string;
  readonly offset?: string;
}

export interface ArrayJoinItem {
  readonly expression: Expression;
  readonly alias?: string;
}

export interface ArrayJoinClause {
  readonly left: boolean;
  readonly items: readonly ArrayJoinItem[];
}

export interface SelectStatement {
  readonly kind: 'select';
  readonly items: readonly SelectItem[];
  readonly valuesTable?:
    | { readonly kind: 'function'; readonly arguments: readonly Expression[]; readonly schemaCandidate: boolean }
    | { readonly kind: 'rows'; readonly rows: readonly (readonly Expression[])[] };
  readonly distinct?: boolean;
  readonly database?: string;
  readonly table?: string;
  readonly tableFunction?: SelectTableFunction;
  readonly subquery?: SelectStatement;
  readonly ctes?: readonly CommonTableExpression[];
  readonly withExpressions?: readonly WithExpressionDefinition[];
  readonly inlineAliases?: readonly WithExpressionDefinition[];
  readonly alias?: string;
  readonly aliasColumns?: readonly string[];
  readonly final?: boolean;
  readonly sample?: SampleClause;
  readonly joins: readonly JoinClause[];
  readonly arrayJoin?: ArrayJoinClause;
  readonly prewhere?: Expression;
  readonly where?: Expression;
  readonly groupBy: readonly Expression[];
  readonly groupByAll?: boolean;
  readonly groupByModifier?: 'ROLLUP' | 'CUBE' | 'GROUPING SETS';
  readonly groupingSets?: readonly (readonly Expression[])[];
  readonly windows?: readonly WindowDefinition[];
  readonly withTotals?: boolean;
  readonly having?: Expression;
  readonly qualify?: Expression;
  readonly orderBy: readonly OrderItem[];
  readonly interpolate?: InterpolateClause;
  readonly limit?: number;
  readonly offset?: number;
  /** LIMIT and OFFSET values that are not plain numbers. They are replaced before the query runs. */
  readonly limitExpression?: Expression;
  readonly offsetExpression?: Expression;
  /** Negative and fractional limits, which need the number of all result rows. */
  readonly limitRange?: RowRange;
  readonly limitWithTies?: true;
  readonly limitBy?: LimitByClause;
  readonly settings?: readonly QuerySetting[];
  readonly outerSettings?: readonly QuerySetting[];
  readonly format?: string;
  readonly unionHead?: SelectStatement;
  readonly union?: readonly UnionBranch[];
}

/** `SYSTEM DROP REPLICA 'r'`, `SYSTEM RESTART REPLICA` and `SYSTEM RESTORE REPLICA`. */
export interface ReplicaActionStatement {
  readonly kind: 'replicaAction';
  readonly clusterName?: string;
  readonly action: 'DROP' | 'RESTART' | 'RESTORE';
  /** The replica that DROP removes. */
  readonly replica?: string;
  readonly target:
    | { readonly kind: 'table'; readonly database?: string; readonly name: string }
    | { readonly kind: 'database'; readonly database: string }
    | { readonly kind: 'path'; readonly path: string }
    | { readonly kind: 'all' };
}

export interface ExplainStatement {
  readonly kind: 'explain';
  readonly mode: 'plan' | 'pipeline' | 'estimate';
  readonly options: readonly QuerySetting[];
  readonly query: SelectStatement;
}

export interface MutationAssignment {
  readonly column: string;
  readonly expression: Expression;
}

export type Statement = (
  | { readonly kind: 'use'; readonly database: string }
  | { readonly kind: 'killQuery'; readonly where: Expression; readonly test: boolean; readonly sync: boolean;
      readonly format?: string; readonly settings?: readonly QuerySetting[] }
  | { readonly kind: 'existsObject'; readonly object: 'table' | 'view' | 'dictionary' | 'database'; readonly database?: string;
      readonly name: string; readonly temporary?: boolean; readonly format?: string }
  | { readonly kind: 'explainAst'; readonly querySql: string; readonly graph: boolean; readonly optimize: boolean }
  | { readonly kind: 'explainSyntax'; readonly querySql: string; readonly oneline: boolean;
      readonly runQueryTreePasses: boolean; readonly queryTreePasses?: number; readonly singleRecord?: boolean }
  | { readonly kind: 'createFunction'; readonly name: string; readonly ifNotExists: boolean;
      readonly orReplace: boolean; readonly lambda: Extract<Expression, { kind: 'lambda' }>;
      readonly lambdaSql: string }
  | { readonly kind: 'dropFunction'; readonly name: string; readonly ifExists: boolean }
  | { readonly kind: 'showFunctions'; readonly pattern?: string; readonly caseInsensitive?: boolean }
  | {
      readonly kind: 'createDictionary';
      readonly database?: string;
      readonly name: string;
      readonly onClusterName?: string;
      /** The text after the name and the cluster. */
      readonly definitionSql: string;
      readonly ifNotExists: boolean;
      readonly orReplace: boolean;
      readonly columns: readonly {
        readonly name: string;
        readonly type: DataType;
        readonly defaultKind?: ColumnDefaultKind;
        readonly defaultExpression?: string;
      }[];
      readonly definition: Omit<DictionaryDefinition, 'definer'>;
      readonly sourceCurrentDatabase?: true;
      readonly comment?: string;
    }
  | ShowStatement
  | ShowCreateStatement
  | ShowAccessStatement
  | { readonly kind: 'reloadDictionary'; readonly database?: string; readonly name?: string }
  | ViewActionStatement
  | {
      readonly kind: 'systemAction';
      readonly action: BackgroundAction;
      readonly start: boolean;
      readonly database?: string;
      readonly name?: string;
      readonly clusterName?: string;
      readonly volume?: { readonly policy: string; readonly name: string };
    }
  | {
      readonly kind: 'killMutation';
      readonly where: Expression;
      readonly whereSql: string;
      readonly test: boolean;
      readonly clusterName?: string;
      readonly format?: string;
      readonly settings?: readonly QuerySetting[];
    }
  | {
      readonly kind: 'syncReplica';
      readonly database?: string;
      readonly name: string;
      readonly clusterName?: string;
      readonly ifExists: boolean;
      readonly mode: SyncReplicaMode;
      readonly sourceReplicas?: readonly string[];
    }
  | ReplicaActionStatement
  | ExplainStatement
  | {
      readonly kind: 'createUser';
      readonly name: string;
      readonly password?: string;
      readonly ifNotExists: boolean;
    }
  | { readonly kind: 'alterUserPassword'; readonly name: string; readonly password: string }
  | { readonly kind: 'dropUser'; readonly name: string; readonly ifExists: boolean }
  | { readonly kind: 'createRole'; readonly name: string; readonly ifNotExists: boolean }
  | { readonly kind: 'dropRole'; readonly name: string; readonly ifExists: boolean }
  | {
      readonly kind: 'grant';
      readonly privileges?: readonly AccessPrivilege[];
      readonly roles?: readonly string[];
      readonly database?: string;
      readonly table?: string;
      readonly grantees: readonly string[];
      readonly withGrantOption: boolean;
    }
  | {
      readonly kind: 'revoke';
      readonly privileges?: readonly AccessPrivilege[];
      readonly roles?: readonly string[];
      readonly database?: string;
      readonly table?: string;
      readonly grantees: readonly string[];
    }
  | { readonly kind: 'setSettings'; readonly settings: readonly QuerySetting[] }
  | CreateDatabaseStatement
  | AlterDatabaseStatement
  | {
      readonly kind: 'dropDatabase';
      readonly name: string;
      readonly ifExists: boolean;
      readonly clusterName?: string;
      readonly sync: boolean;
    }
  | CreateViewStatement
  | CreateMaterializedViewStatement
  | CreateTableStatement
  | AlterTableStatement
  | ObjectStatement
  | { readonly kind: 'describeTable'; readonly database?: string; readonly name: string; readonly tableFunction?: SelectTableFunction;
      /** The query of `DESCRIBE (SELECT ...)`. */ readonly query?: SelectStatement }
  | {
      readonly kind: 'insert';
      /** The rows come from a file of the client. */
      readonly infile?: boolean;
      readonly database?: string;
      readonly name: string;
      readonly tableFunction?: InsertTableFunction;
      readonly columns?: readonly InsertColumn[];
      readonly values?: readonly (readonly InsertValue[])[];
      /** The text of the rows after VALUES. */
      readonly valuesText?: string;
      readonly format?: string;
      readonly settings?: readonly QuerySetting[];
      readonly returning?: SelectStatement;
    }
  | {
      readonly kind: 'insertSelect';
      readonly database?: string;
      readonly name: string;
      readonly tableFunction?: InsertTableFunction;
      readonly columns?: readonly InsertColumn[];
      readonly select: SelectStatement;
      readonly settings?: readonly QuerySetting[];
      readonly returning?: SelectStatement;
    }
  | {
      readonly kind: 'mutateTable';
      readonly database?: string;
      readonly name: string;
      readonly onClusterName?: string;
      /** The text after the name and the cluster. */
      readonly changesSql?: string;
      readonly operation: 'update' | 'delete';
      readonly alterCommand?: string;
      readonly lightweight?: boolean;
      readonly partition?: PartitionReference;
      readonly assignments?: readonly MutationAssignment[];
      readonly where: Expression;
      readonly settings?: readonly QuerySetting[];
    }
  | SelectStatement
) & { readonly querySettings?: readonly QuerySetting[]; readonly outputFormat?: string; readonly intoOutfile?: boolean };

export const DEFAULT_INSERT_VALUE = Symbol('DEFAULT_INSERT_VALUE');

export interface InsertExpression {
  readonly kind: 'insertExpression';
  readonly expression: Expression;
}

export type InsertValue =
  | string
  | number
  | bigint
  | boolean
  | Uint8Array
  | JsonObject
  | null
  | ExactNumericLiteral
  | typeof DEFAULT_INSERT_VALUE
  | InsertExpression
  | Extract<Expression, { readonly kind: 'queryParameter' }>
  | readonly InsertValue[];
