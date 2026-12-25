import { ClickHouseError } from '../error-definitions.js';
import type { ClickHouseEngine } from '../sql/engine.js';

const DEFAULT_TIMEOUT_SECONDS = 60;
const MAX_TIMEOUT_SECONDS = 3600;

export interface HttpSession {
  readonly key: string;
  readonly settings: Map<string, string>;
  timeoutSeconds: number;
  busy: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Sessions keep settings, the current database and temporary tables between requests. Every user has their own. */
export class HttpSessions {
  private readonly sessions = new Map<string, HttpSession>();

  constructor(private readonly engine: ClickHouseEngine) {}

  acquire(username: string, id: string, timeout: string | null, mustExist: boolean): HttpSession {
    if (id === '') {
      throw new ClickHouseError('SESSION_ID_EMPTY', 'Session id query parameter was provided, but it was empty');
    }
    const key = `${username}\0${id}`;
    let session = this.sessions.get(key);
    const timeoutSeconds = timeout === null ? session?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS : parseTimeout(timeout);
    if (session === undefined) {
      if (mustExist) throw new ClickHouseError('SESSION_NOT_FOUND', `Session ${id} not found`);
      session = { key, settings: new Map(), timeoutSeconds, busy: false, timer: undefined };
      this.sessions.set(key, session);
    } else if (session.busy) {
      throw new ClickHouseError('SESSION_IS_LOCKED', `Session ${id} is locked by a concurrent client`);
    }
    clearTimeout(session.timer);
    session.timeoutSeconds = timeoutSeconds;
    session.busy = true;
    return session;
  }

  release(session: HttpSession, close: boolean): void {
    session.busy = false;
    const end = (): void => {
      if (session.busy || this.sessions.get(session.key) !== session) return;
      this.sessions.delete(session.key);
      this.dropTemporaryTables(session.settings);
    };
    if (close) {
      end();
      return;
    }
    session.timer = setTimeout(end, session.timeoutSeconds * 1000);
    session.timer.unref();
  }

  dropTemporaryTables(settings: Map<string, string>): void {
    void this.engine.releaseTemporarySession(settings).catch(warn);
  }

  async closeAll(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of sessions) clearTimeout(session.timer);
    await Promise.all(sessions.map((session) => this.engine.releaseTemporarySession(session.settings)));
  }
}

function parseTimeout(value: string): number {
  if (!/^\d+$/.test(value)) throw new ClickHouseError('INVALID_SESSION_TIMEOUT', `Invalid session timeout: '${value}'`);
  const timeout = Number(value);
  if (timeout > MAX_TIMEOUT_SECONDS) {
    throw new ClickHouseError('INVALID_SESSION_TIMEOUT', `Session timeout '${value}' is larger than max_session_timeout: ` +
      `${MAX_TIMEOUT_SECONDS}. Maximum session timeout could be modified in configuration file.`);
  }
  return timeout;
}

export function warn(error: unknown): void {
  process.emitWarning(error instanceof Error ? error : new Error(String(error)));
}
