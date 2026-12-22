import type {
  CompressionCodec,
  ColumnDefinition,
  ColumnValue,
  ColumnDefaultKind,
  DataType,
  DictionaryDefinition,
  GenerateRandomTableDefinition,
  ExactNumericLiteral,
  JoinTableDefinition,
  MinMaxIndexDefinition,
  PartitionExpression,
  PartitionValue,
  TableTtlRule,
  TableEngine,
} from '../storage/types.js';
import type { AccessPrivilege } from '../storage/access-control.js';
import type { BackgroundAction, SyncReplicaMode } from '../storage/background-actions.js';
import type { JsonObject } from '../storage/json-data.js';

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
  | { readonly kind: 'queryParameter'; readonly name: string; readonly dataType: DataType }
  | { readonly kind: 'identifier'; readonly name: string }
  | { readonly kind: 'star'; readonly qualifier?: string }
  | { readonly kind: 'tuple'; readonly elements: readonly Expression[] }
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
      readonly arrayLiteral?: true }
  | { readonly kind: 'lambda'; readonly parameters: readonly string[]; readonly body: Expression }
  | {
      readonly kind: 'windowFunction';
      readonly name: string;
      readonly arguments: readonly Expression[];
      readonly parameters?: readonly Expression[];
      readonly partitionBy: readonly Expression[];
      readonly orderBy: readonly OrderItem[];
      readonly windowName?: string;
      readonly frame?: WindowFrame;
      readonly nullTreatment?: 'IGNORE' | 'RESPECT';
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
      readonly nullAsFalse?: true;
      readonly displayName?: string;
      readonly negated: boolean;
    };

export interface SelectItem {
  readonly expression: Expression;
  readonly alias?: string;
  readonly outputName?: string;
  readonly valueKey?: string;
  readonly modifiers?: readonly SelectModifier[];
}

export type SelectModifier =
  | { readonly kind: 'except'; readonly columns: readonly string[] }
  | {
      readonly kind: 'replace';
      readonly replacements: readonly { readonly column: string; readonly expression: Expression }[];
    }
  | { readonly kind: 'apply'; readonly functionName: string; readonly originalName?: string;
      readonly lambda?: Extract<Expression, { kind: 'lambda' }> };

export interface OrderItem {
  readonly expression: Expression;
  readonly direction: 'ASC' | 'DESC';
  readonly all?: true;
  readonly nulls?: 'FIRST' | 'LAST';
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
  readonly partitionBy: readonly Expression[];
  readonly orderBy: readonly OrderItem[];
  readonly frame?: WindowFrame;
}

export interface WindowDefinition extends WindowSpecification {
  readonly name: string;
}

export interface LimitByClause {
  readonly limit: number;
  readonly offset: number;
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

export type RemoteTableFunction =
  | {
      readonly kind: 'cluster';
      readonly clusterName: string;
      readonly database: string;
      readonly table: string;
      readonly shardingKey?: Expression;
    }
  | {
      readonly kind: 'remote';
      readonly address: string;
      readonly database: string;
      readonly table: string;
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

export type InsertTableFunction = RemoteTableFunction | FileTableFunction;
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
  MergeTableFunction | GenerateRandomTableFunction;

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
  readonly limitWithTies?: true;
  readonly limitBy?: LimitByClause;
  readonly settings?: readonly QuerySetting[];
  readonly outerSettings?: readonly QuerySetting[];
  readonly format?: string;
  readonly unionHead?: SelectStatement;
  readonly union?: readonly UnionBranch[];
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
    }
  | { readonly kind: 'dropDictionary'; readonly database?: string; readonly name: string; readonly ifExists: boolean }
  | { readonly kind: 'showCreateDictionary'; readonly database?: string; readonly name: string }
  | { readonly kind: 'showDictionaries'; readonly database?: string }
  | { readonly kind: 'reloadDictionary'; readonly database?: string; readonly name?: string }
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
  | { readonly kind: 'showGrants'; readonly name?: string }
  | { readonly kind: 'setSettings'; readonly settings: readonly QuerySetting[] }
  | {
      readonly kind: 'createDatabase';
      readonly name: string;
      readonly ifNotExists: boolean;
      readonly clusterName?: string;
    }
  | {
      readonly kind: 'dropDatabase';
      readonly name: string;
      readonly ifExists: boolean;
      readonly clusterName?: string;
      readonly sync: boolean;
    }
  | {
      readonly kind: 'createView';
      readonly database?: string;
      readonly name: string;
      readonly ifNotExists: boolean;
      readonly orReplace: boolean;
      readonly clusterName?: string;
      readonly columns?: readonly Pick<ColumnDefinition, 'name' | 'type'>[];
      readonly query: SelectStatement;
      readonly querySql: string;
    }
  | {
      readonly kind: 'createMaterializedView';
      readonly database?: string;
      readonly name: string;
      readonly ifNotExists: boolean;
      readonly clusterName?: string;
      readonly clusterEngineSql?: string;
      readonly columns?: readonly Pick<ColumnDefinition, 'name' | 'type'>[];
      readonly populate?: true;
      readonly target?: { readonly database?: string; readonly name: string };
      readonly engine?: TableEngine;
      readonly versionColumn?: string;
      readonly deletedColumn?: string;
      readonly summingColumns?: readonly string[];
      readonly signColumn?: string;
      readonly coalescingColumns?: readonly string[];
      readonly minRowsToKeep?: number;
      readonly maxRowsToKeep?: number;
      readonly orderBy?: readonly string[];
      readonly primaryKey?: readonly string[];
      readonly sampleBy?: string;
      readonly partitionBy?: PartitionExpression;
      readonly indexGranularity: number;
      readonly query: SelectStatement;
      readonly querySql: string;
    }
  | {
      readonly kind: 'createTable';
      readonly database?: string;
      readonly name: string;
      readonly ifNotExists: boolean;
      readonly temporary?: boolean;
      readonly orReplace?: boolean;
      readonly asSelect?: SelectStatement;
      readonly asTable?: { readonly database?: string; readonly name: string };
      readonly inheritTableEngine?: true;
      readonly onClusterName?: string;
      readonly clusterDefinitionSql?: string;
      readonly columns: readonly {
        readonly name: string;
        readonly type: DataType;
        readonly codec?: CompressionCodec;
        readonly defaultKind?: ColumnDefaultKind;
        readonly defaultExpression?: string;
      }[];
      readonly orderBy: readonly string[];
      readonly primaryKey?: readonly string[];
      readonly sampleBy?: string;
      readonly partitionBy?: PartitionExpression;
      readonly indexGranularity: number;
      readonly nonReplicatedDeduplicationWindow?: number;
      readonly mergeWithTtlTimeout?: number;
      readonly materializeTtlRecalculateOnly?: boolean;
      readonly ttlOnlyDropParts?: boolean;
      readonly skipIndexes?: readonly MinMaxIndexDefinition[];
      readonly ttlRules?: readonly TableTtlRule[];
      readonly engine: TableEngine;
      readonly joinTable?: JoinTableDefinition;
      readonly mergeTable?: MergeTableFunction;
      readonly aliasTable?: readonly Expression[];
      readonly randomTableFunction?: GenerateRandomTableFunction;
      readonly randomTable?: GenerateRandomTableDefinition;
      readonly setPersistent?: boolean;
      readonly clusterName?: string;
      readonly remoteDatabase?: string;
      readonly remoteTable?: string;
      readonly shardingKey?: string;
      readonly replicationPath?: string;
      readonly replicaName?: string;
      readonly versionColumn?: string;
      readonly deletedColumn?: string;
      readonly summingColumns?: readonly string[];
      readonly signColumn?: string;
      readonly coalescingColumns?: readonly string[];
      readonly minRowsToKeep?: number;
      readonly maxRowsToKeep?: number;
    }
  | {
      readonly kind: 'alterTableAddColumn';
      readonly database?: string;
      readonly name: string;
      readonly ifNotExists: boolean;
      readonly column: {
        readonly name: string;
        readonly type: DataType;
        readonly codec?: CompressionCodec;
        readonly defaultKind?: ColumnDefaultKind;
        readonly defaultExpression?: string;
      };
    }
  | {
      readonly kind: 'alterTableAddIndex';
      readonly database?: string;
      readonly name: string;
      readonly ifNotExists: boolean;
      readonly index: MinMaxIndexDefinition;
    }
  | {
      readonly kind: 'alterTableChangeIndexMaterialization';
      readonly database?: string;
      readonly name: string;
      readonly indexName: string;
      readonly materialize: boolean;
      readonly partition?: PartitionValue;
      readonly byId?: true;
    }
  | {
      readonly kind: 'alterTableDropIndex';
      readonly database?: string;
      readonly name: string;
      readonly ifExists: boolean;
      readonly indexName: string;
    }
  | {
      readonly kind: 'alterTableDropColumn';
      readonly database?: string;
      readonly name: string;
      readonly ifExists: boolean;
      readonly column: string;
    }
  | {
      readonly kind: 'alterTableRenameColumn';
      readonly database?: string;
      readonly name: string;
      readonly ifExists: boolean;
      readonly column: string;
      readonly newName: string;
    }
  | {
      readonly kind: 'alterTableModifyColumn';
      readonly database?: string;
      readonly name: string;
      readonly ifExists: boolean;
      readonly column: {
        readonly name: string;
        readonly type: DataType;
        readonly codec?: CompressionCodec;
        readonly defaultKind?: ColumnDefaultKind;
        readonly defaultExpression?: string;
      };
    }
  | {
      readonly kind: 'alterTableModifyTtl';
      readonly database?: string;
      readonly name: string;
      readonly ttlRules: readonly TableTtlRule[];
      readonly settings?: readonly QuerySetting[];
    }
  | {
      readonly kind: 'alterTableSettings';
      readonly database?: string;
      readonly name: string;
      readonly reset: boolean;
      readonly settings: readonly QuerySetting[];
    }
  | {
      readonly kind: 'alterTableMaterializeTtl';
      readonly database?: string;
      readonly name: string;
      readonly partition?: PartitionValue;
      readonly byId?: true;
      readonly partitionSql?: string;
      readonly settings?: readonly QuerySetting[];
    }
  | {
      readonly kind: 'alterTableRemoveTtl';
      readonly database?: string;
      readonly name: string;
    }
  | {
      readonly kind: 'dropTable';
      readonly targets: readonly { readonly database?: string; readonly name: string }[];
      readonly ifExists: boolean;
      readonly ifEmpty: boolean;
      readonly temporary?: boolean;
      readonly clusterName?: string;
      readonly sync: boolean;
    }
  | {
      readonly kind: 'renameTable';
      readonly pairs: readonly {
        readonly from: { readonly database?: string; readonly name: string };
        readonly to: { readonly database?: string; readonly name: string };
      }[];
      readonly clusterName?: string;
    }
  | {
      readonly kind: 'truncateTable';
      readonly database?: string;
      readonly name: string;
      readonly ifExists: boolean;
      readonly temporary?: boolean;
      readonly clusterName?: string;
      readonly sync: boolean;
    }
  | { readonly kind: 'dropView'; readonly database?: string; readonly name: string; readonly ifExists: boolean;
      readonly clusterName?: string; readonly sync?: boolean }
  | { readonly kind: 'dropMaterializedView'; readonly database?: string; readonly name: string; readonly ifExists: boolean }
  | {
      readonly kind: 'dropPartition';
      readonly database?: string;
      readonly name: string;
      readonly partition: PartitionValue;
      readonly byId?: true;
    }
  | { readonly kind: 'showDatabases' }
  | { readonly kind: 'showTables'; readonly database?: string }
  | { readonly kind: 'showCreateTable'; readonly database?: string; readonly name: string }
  | { readonly kind: 'describeTable'; readonly database?: string; readonly name: string; readonly tableFunction?: SelectTableFunction }
  | { readonly kind: 'optimizeTable'; readonly database?: string; readonly name: string; readonly final?: boolean }
  | {
      readonly kind: 'insert';
      readonly database?: string;
      readonly name: string;
      readonly tableFunction?: InsertTableFunction;
      readonly columns?: readonly string[];
      readonly values?: readonly (readonly InsertValue[])[];
      readonly format?: string;
      readonly settings?: readonly QuerySetting[];
      readonly returning?: SelectStatement;
    }
  | {
      readonly kind: 'insertSelect';
      readonly database?: string;
      readonly name: string;
      readonly tableFunction?: InsertTableFunction;
      readonly columns?: readonly string[];
      readonly select: SelectStatement;
      readonly settings?: readonly QuerySetting[];
      readonly returning?: SelectStatement;
    }
  | {
      readonly kind: 'mutateTable';
      readonly database?: string;
      readonly name: string;
      readonly operation: 'update' | 'delete';
      readonly alterCommand?: string;
      readonly lightweight?: boolean;
      readonly assignments?: readonly MutationAssignment[];
      readonly where: Expression;
      readonly settings?: readonly QuerySetting[];
    }
  | SelectStatement
) & { readonly querySettings?: readonly QuerySetting[]; readonly outputFormat?: string };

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
