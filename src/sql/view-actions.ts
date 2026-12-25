import { ClickHouseError } from '../error-definitions.js';
import type { RefreshableViews } from './refreshable-views.js';
import type { StatementCursor } from './statement-cursor.js';

const ACTIONS = ['REFRESH', 'START', 'STOP', 'PAUSE', 'CANCEL', 'WAIT', 'TEST'] as const;
type Action = typeof ACTIONS[number];

/** `SYSTEM <action> VIEW name` and `SYSTEM START | STOP | PAUSE VIEWS`. */
export interface ViewActionStatement {
  readonly kind: 'viewAction';
  readonly action: Action;
  readonly database?: string;
  /** Without a name the statement is about all views. */
  readonly name?: string;
  /** The time of SET FAKE TIME. */
  readonly time?: string;
}

/** Reads a statement after SYSTEM, if it is about refreshable views. */
export function parseViewAction(cursor: StatementCursor): ViewActionStatement | undefined {
  for (const action of ACTIONS) {
    if ((action === 'START' || action === 'STOP' || action === 'PAUSE') && cursor.words(action, 'VIEWS')) return { kind: 'viewAction', action };
    if (!cursor.words(action, 'VIEW')) continue;
    const statement = { kind: 'viewAction', action, ...cursor.qualifiedName() } as const;
    if (action !== 'TEST' || cursor.words('UNSET', 'FAKE', 'TIME')) return statement;
    if (!cursor.words('SET', 'FAKE', 'TIME')) throw cursor.error('Expected one of: SET FAKE TIME, UNSET FAKE TIME');
    return { ...statement, time: cursor.string() };
  }
  return undefined;
}

export interface ViewActionHost {
  readonly views: RefreshableViews;
  databaseExists(name: string): Promise<boolean>;
  /** Whether the user may run SYSTEM statements for a view. */
  isAllowed(database: string, name: string): Promise<boolean>;
  /** The milliseconds of a time in the time zone of the server. */
  time(text: string): number;
}

export async function runViewAction(host: ViewActionHost, statement: ViewActionStatement, defaultDatabase: string): Promise<void> {
  const { action, name, time } = statement;
  const { views } = host;
  if (name === undefined) {
    for (const view of views.names()) {
      if (await host.isAllowed(view.database, view.name)) views.setEnabled(view.database, view.name, action === 'START', action === 'STOP');
    }
    return;
  }
  const database = statement.database ?? defaultDatabase;
  if (!await host.databaseExists(database)) throw new ClickHouseError('UNKNOWN_DATABASE', `Database ${database} does not exist.`);
  switch (action) {
    case 'REFRESH': return views.refresh(database, name);
    case 'CANCEL': return views.cancel(database, name);
    case 'WAIT': return views.wait(database, name);
    case 'TEST': return views.setFakeTime(database, name, time === undefined ? undefined : host.time(time));
    default: return views.setEnabled(database, name, action === 'START', action === 'STOP');
  }
}
