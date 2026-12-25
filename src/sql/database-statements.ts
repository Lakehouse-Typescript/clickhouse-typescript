import { ClickHouseError } from '../error-definitions.js';
import type { QuerySetting } from './ast.js';
import { parseCluster, parseComment, parseUuid } from './create-table.js';
import type { StatementCursor } from './statement-cursor.js';
import { parseTableSettings, splitQuerySettings } from './table-settings.js';

export interface CreateDatabaseStatement {
  readonly kind: 'createDatabase';
  readonly name: string;
  readonly ifNotExists: boolean;
  readonly clusterName?: string;
  readonly uuid?: string;
  readonly engine?: 'Atomic' | 'Memory';
  readonly comment?: string;
}

export interface AlterDatabaseStatement {
  readonly kind: 'alterDatabase';
  readonly name: string;
  readonly comment: string;
}

/** Database engines that the real server has and this one does not. */
const OTHER_ENGINES = ['Replicated', 'Overlay', 'MySQL', 'PostgreSQL', 'MaterializedPostgreSQL', 'SQLite', 'Filesystem', 'S3', 'HDFS', 'Backup',
  'DataLakeCatalog', 'Remote'];

/** Reads a statement after `CREATE DATABASE`. */
export function parseCreateDatabase(
  cursor: StatementCursor,
): CreateDatabaseStatement & { readonly querySettings?: readonly QuerySetting[] } {
  const ifNotExists = cursor.words('IF', 'NOT', 'EXISTS');
  const name = cursor.identifier();
  const uuid = parseUuid(cursor);
  const clusterName = parseCluster(cursor);
  const engine = cursor.word('ENGINE') ? parseDatabaseEngine(cursor) : undefined;
  let comment = parseComment(cursor);
  let querySettings: readonly QuerySetting[] = [];
  if (cursor.word('SETTINGS')) {
    const settings = splitQuerySettings('', parseTableSettings(cursor));
    querySettings = settings.query;
    for (const setting of settings.table) {
      if (setting.name !== 'disk' || setting.value !== "'default'") {
        throw setting.name === 'disk' ? new ClickHouseError('UNKNOWN_DISK', `Unknown disk ${setting.value}.`) :
          new ClickHouseError('UNKNOWN_SETTING', `Unknown setting '${setting.name}'.`);
      }
    }
  }
  comment ??= parseComment(cursor);
  return {
    kind: 'createDatabase', name, ifNotExists,
    ...(clusterName === undefined ? {} : { clusterName }),
    ...(uuid === undefined ? {} : { uuid }),
    ...(engine === undefined ? {} : { engine }),
    ...(comment === undefined ? {} : { comment }),
    ...(querySettings.length === 0 ? {} : { querySettings }),
  };
}

function parseDatabaseEngine(cursor: StatementCursor): 'Atomic' | 'Memory' {
  cursor.operator('=');
  const name = cursor.identifier();
  let hasArguments = false;
  if (cursor.symbol('(') && !cursor.symbol(')')) {
    hasArguments = true;
    do cursor.expression(); while (cursor.symbol(','));
    cursor.expectSymbol(')');
  }
  if (name === 'Ordinary') {
    throw new ClickHouseError('UNKNOWN_DATABASE_ENGINE',
      'Ordinary database engine is deprecated (see also allow_deprecated_database_ordinary setting).');
  }
  if (OTHER_ENGINES.includes(name)) throw new ClickHouseError('NOT_IMPLEMENTED', `The database engine ${name} is not supported`);
  if (name !== 'Atomic' && name !== 'Memory') throw new ClickHouseError('UNKNOWN_DATABASE_ENGINE', `Unknown database engine: ${name}.`);
  if (hasArguments) throw new ClickHouseError('BAD_ARGUMENTS', `Database engine \`${name}\` cannot have arguments.`);
  return name;
}

/** Reads a statement after `ALTER DATABASE`. */
export function parseAlterDatabase(cursor: StatementCursor): AlterDatabaseStatement {
  const name = cursor.identifier();
  if (parseCluster(cursor) !== undefined) throw new ClickHouseError('NOT_IMPLEMENTED', 'ALTER DATABASE ON CLUSTER is not supported');
  cursor.expectWord('MODIFY');
  if (cursor.word('SETTING')) {
    const [setting] = parseTableSettings(cursor);
    throw new ClickHouseError('BAD_ARGUMENTS', `Database engine Atomic does not support altering setting \`${setting!.name}\`.`);
  }
  cursor.expectWord('COMMENT');
  return { kind: 'alterDatabase', name, comment: cursor.string() };
}
