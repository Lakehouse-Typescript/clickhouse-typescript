import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  decodeNativeBlocks,
  validateNativeInsertBlock,
} from '../protocol/native.js';
import { decodeRowBinary } from '../protocol/row-binary.js';
import { ClickHouseEngine, type QueryResult, type QuerySettingInput } from '../sql/engine.js';
import { formatResult } from '../protocol/text-formats.js';
import { withSessionTimeZone } from '../storage/timezone-context.js';

const HTTP_PROTOCOL_PARAMETERS = new Set([
  'query', 'database', 'default_format', 'user', 'password', 'query_id', 'session_id', 'session_timeout',
  'session_check', 'wait_end_of_query', 'buffer_size', 'compress', 'decompress', 'enable_http_compression',
  'send_progress_in_http_headers', 'send_progress_in_http_body', 'http_zlib_compression_level', 'quota_key',
  'client_name',
]);
const DEFAULT_HTTP_SESSION_TIMEOUT_SECONDS = 60;
const MAX_HTTP_SESSION_TIMEOUT_SECONDS = Math.floor(2_147_483_647 / 1000);
const sessionCleanupByServer = new WeakMap<Server, () => Promise<void>>();

interface HttpSessionEntry {
  readonly id: string;
  readonly username: string;
  readonly settings: Map<string, string>;
  timeoutSeconds: number;
  expiresAt: number | undefined;
  busy: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function rowBinaryInputFormat(sql: string): string | undefined {
  const match = /\bFORMAT\s+(ROWBINARYWITHNAMESANDTYPES|ROWBINARYWITHNAMES|ROWBINARY)\s*;?\s*$/i.exec(sql);
  return match?.[1];
}

type ColumnarFormat = 'PARQUET' | 'ARROW' | 'ARROWSTREAM';

function isInputInsert(sql: string): boolean {
  return /^\s*INSERT\b/i.test(sql) && /\bSELECT\b/i.test(sql) && /\binput\s*\(/i.test(sql);
}

function inlineInputInsert(body: Buffer): { readonly sql: string; readonly data: Buffer } | undefined {
  if (!/^\s*INSERT\b/i.test(body.subarray(0, 64).toString('utf8'))) return undefined;
  const header = /^\s*INSERT\b[\s\S]*?\bFORMAT\s+[A-Za-z][A-Za-z0-9_]*[ \t]*\r?\n/i.exec(body.toString('latin1'));
  if (header === null || !isInputInsert(header[0])) return undefined;
  const end = header[0].length;
  return { sql: body.subarray(0, end).toString('utf8'), data: body.subarray(end) };
}

function inlineColumnarInsert(body: Buffer): { readonly sql: string; readonly data: Buffer; readonly format: ColumnarFormat } | undefined {
  if (!/^\s*INSERT\b/i.test(body.subarray(0, 64).toString('utf8'))) return undefined;
  const header = /^\s*INSERT\b[\s\S]*?\bFORMAT\s+(PARQUET|ARROWSTREAM|ARROW)[ \t]*\r?\n/i.exec(body.toString('latin1'));
  if (header === null) return undefined;
  const end = header[0].length;
  return { sql: body.subarray(0, end).toString('utf8'), data: body.subarray(end), format: header[1]!.toUpperCase() as ColumnarFormat };
}

export interface HttpServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly maxQueryBytes?: number;
}

export function createHttpServer(
  engine: ClickHouseEngine,
  options: HttpServerOptions = {},
): Server {
  const maxQueryBytes = options.maxQueryBytes ?? 64 * 1024 * 1024;
  const sessions = new Map<string, HttpSessionEntry>();
  const server = createServer((request, response) => {
    void handleRequest(engine, request, response, maxQueryBytes, sessions).catch(() => {
      if (response.headersSent) response.destroy();
      else {
        response.writeHead(400, { 'Content-Type': 'text/plain; charset=UTF-8' });
        response.end('Bad request\n');
      }
    });
  });
  let cleanup: Promise<void> | undefined;
  const closeSessions = () => {
    cleanup ??= (async () => {
      const entries = [...sessions.values()];
      sessions.clear();
      for (const session of entries) {
        if (session.timer !== undefined) clearTimeout(session.timer);
      }
      await Promise.all(entries.map((session) => engine.releaseTemporarySession(session.settings)));
    })();
    return cleanup;
  };
  sessionCleanupByServer.set(server, closeSessions);
  server.once('close', () => {
    void closeSessions().catch((error: unknown) => {
      process.emitWarning(error instanceof Error ? error : new Error(String(error)));
    });
  });
  return server;
}

export async function listenHttpServer(
  server: Server,
  options: HttpServerOptions = {},
): Promise<void> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8123;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function closeHttpServer(server: Server): Promise<void> {
  if (server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
    });
  }
  await sessionCleanupByServer.get(server)?.();
}

async function handleRequest(
  engine: ClickHouseEngine,
  request: IncomingMessage,
  response: ServerResponse,
  maxQueryBytes: number,
  sessions: Map<string, HttpSessionEntry>,
): Promise<void> {
  const queryId = request.headers['x-clickhouse-query-id']?.toString() ?? randomUUID();
  response.setHeader('X-ClickHouse-Query-Id', queryId);

  const url = new URL(request.url ?? '/', 'http://localhost');
  if (url.pathname === '/ping' || url.pathname === '/health') {
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=UTF-8' });
    response.end('Ok.\n');
    return;
  }
  if (url.pathname === '/_internal/replication/part') {
    await handleReplicationPartRequest(engine, request, response, url);
    return;
  }
  if (url.pathname !== '/' && url.pathname !== '/query') {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=UTF-8' });
    response.end('Not found\n');
    return;
  }
  if (request.method !== 'GET' && request.method !== 'POST') {
    response.writeHead(405, { Allow: 'GET, POST', 'Content-Type': 'text/plain; charset=UTF-8' });
    response.end('Method not allowed\n');
    return;
  }

  let session: HttpSessionEntry | undefined;
  let requestSessionSettings: Map<string, string> | undefined;
  try {
    const credentials = httpCredentials(request, url);
    if (!await engine.authenticateUser(credentials.username, credentials.password)) {
      response.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="ClickHouse"',
        'Content-Type': 'text/plain; charset=UTF-8',
      });
      response.end('Code: 516. DB::Exception: Authentication failed\n');
      return;
    }
    const sessionId = url.searchParams.get('session_id');
    if (sessionId !== null) {
      session = await acquireHttpSession(
        engine,
        sessions,
        sessionId,
        credentials.username,
        url.searchParams.get('session_timeout'),
      );
    }
    const sessionSettings = session?.settings ?? new Map<string, string>();
    requestSessionSettings = sessionSettings;
    const body = request.method === 'POST' ? await readBodyBuffer(request, maxQueryBytes) : Buffer.alloc(0);
    const queryParameter = url.searchParams.get('query');
    const inlineInput = queryParameter === null && request.method === 'POST' ? inlineInputInsert(body) : undefined;
    const inlineColumnar = queryParameter === null && request.method === 'POST' ? inlineColumnarInsert(body) : undefined;
    const parameterColumnar = queryParameter !== null && request.method === 'POST' && /^\s*INSERT\b/i.test(queryParameter)
      ? /\bFORMAT\s+(PARQUET|ARROWSTREAM|ARROW)\s*;?\s*$/i.exec(queryParameter)?.[1]?.toUpperCase() as ColumnarFormat | undefined
      : undefined;
    const columnarFormat = inlineColumnar?.format ?? parameterColumnar;
    const nativeInput = queryParameter !== null && request.method === 'POST' &&
      /^\s*INSERT\b/i.test(queryParameter) && /\bFORMAT\s+NATIVE\s*;?\s*$/i.test(queryParameter);
    const binaryInsertFormat = queryParameter !== null && request.method === 'POST' &&
      /^\s*INSERT\b/i.test(queryParameter)
      ? rowBinaryInputFormat(queryParameter)
      : undefined;
    const bodyText = inlineInput !== undefined || nativeInput || binaryInsertFormat !== undefined || columnarFormat !== undefined
      ? '' : body.toString('utf8');
    const sql = queryParameter ?? inlineInput?.sql ?? inlineColumnar?.sql ?? bodyText;
    if (sql.trim() === '') throw new Error('A query is required');
    const defaultDatabase = url.searchParams.get('database') ??
      request.headers['x-clickhouse-database']?.toString() ?? 'default';
    let result: QueryResult;
    const queryStartedAt = performance.now();
    const querySettings = httpQuerySettings(url);
    const queryParameters = httpQueryParameters(url);
    if (isInputInsert(sql)) {
      result = await engine.execute(sql, {
        inputBytes: inlineInput?.data ?? (queryParameter === null ? Buffer.alloc(0) : body),
        defaultDatabase,
        currentUser: credentials.username,
        querySettings,
        queryParameters,
        sessionSettings,
      });
    } else if (columnarFormat !== undefined) {
      const schema = await engine.prepareColumnarInsert(
        columnarFormat === 'PARQUET' ? 'Parquet' : 'Arrow',
        sql, defaultDatabase, credentials.username, querySettings, queryParameters, sessionSettings,
      );
      const data = inlineColumnar?.data ?? body;
      const rows = columnarFormat === 'PARQUET'
        ? (await import('../protocol/parquet.js')).decodeParquet(data, schema, schema.settings)
        : (await import('../protocol/arrow-ipc.js')).decodeArrow(data, columnarFormat, schema, schema.settings);
      result = await engine.executeNativeInsert(
        sql, rows, defaultDatabase, credentials.username, querySettings, queryParameters, sessionSettings,
      );
    } else if (nativeInput) {
      const schema = await engine.prepareNativeInsert(
        sql,
        defaultDatabase,
        credentials.username,
        queryParameters,
        sessionSettings,
      );
      const rows: Readonly<Record<string, unknown>>[] = [];
      for (const block of await decodeNativeBlocks(body, 0)) {
        validateNativeInsertBlock(block, schema.columns, schema.columnTypes);
        rows.push(...block.rows);
      }
      result = await engine.executeNativeInsert(
        sql,
        rows,
        defaultDatabase,
        credentials.username,
        querySettings,
        queryParameters,
        sessionSettings,
      );
    } else if (binaryInsertFormat !== undefined) {
      const schema = await engine.prepareNativeInsert(
        sql,
        defaultDatabase,
        credentials.username,
        queryParameters,
        sessionSettings,
      );
      const rows = decodeRowBinary(body, binaryInsertFormat, schema);
      result = await engine.executeNativeInsert(
        sql,
        rows,
        defaultDatabase,
        credentials.username,
        querySettings,
        queryParameters,
        sessionSettings,
      );
    } else {
      let inputData = '';
      let query = sql;
      const inlineFormat = queryParameter === null && /^\s*INSERT\b/i.test(sql)
        ? /\bFORMAT\s+[A-Za-z][A-Za-z0-9_]*[ \t]*\r?\n/i.exec(sql)
        : null;
      if (inlineFormat !== null) {
        const end = inlineFormat.index + inlineFormat[0].length;
        query = sql.slice(0, end);
        inputData = sql.slice(end);
      } else if (queryParameter !== null && body.byteLength > 0) {
        if (/\bFORMAT\s+[A-Za-z][A-Za-z0-9_]*\s*;?\s*$/i.test(sql)) {
          inputData = bodyText;
        } else if (/\bVALUES\s*;?\s*$/i.test(sql)) {
          query = `${sql}\n${bodyText}`;
        } else {
          inputData = bodyText;
        }
      }

      result = await engine.execute(query, {
        inputData,
        defaultDatabase,
        currentUser: credentials.username,
        querySettings,
        queryParameters,
        sessionSettings,
        ...(url.searchParams.get('default_format') === null
          ? {}
          : { defaultFormat: url.searchParams.get('default_format')! }),
      });
    }
    const format = result.format ?? url.searchParams.get('default_format') ?? 'TabSeparated';
    const elapsedSeconds = (performance.now() - queryStartedAt) / 1000;
    const normalizedFormat = format.toUpperCase();
    const content = result.kind === 'rows' && normalizedFormat === 'PARQUET'
      ? { body: (await import('../protocol/parquet.js')).encodeParquet(result), contentType: 'application/octet-stream' }
      : result.kind === 'rows' && (normalizedFormat === 'ARROW' || normalizedFormat === 'ARROWSTREAM')
        ? { body: (await import('../protocol/arrow-ipc.js')).encodeArrow(result, normalizedFormat), contentType: 'application/octet-stream' }
        : withSessionTimeZone(result.outputSettings?.timeZone, () => formatResult(result, format, elapsedSeconds));
    response.writeHead(200, {
      'Content-Type': content.contentType,
      'X-ClickHouse-Format': format,
    });
    response.end(content.body);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    response.writeHead(400, { 'Content-Type': 'text/plain; charset=UTF-8' });
    response.end(`Code: 62. DB::Exception: ${message}\n`);
  } finally {
    if (session !== undefined) releaseHttpSession(engine, sessions, session);
    else if (requestSessionSettings !== undefined) {
      void engine.releaseTemporarySession(requestSessionSettings).catch((error: unknown) => {
        process.emitWarning(error instanceof Error ? error : new Error(String(error)));
      });
    }
  }
}

async function acquireHttpSession(
  engine: ClickHouseEngine,
  sessions: Map<string, HttpSessionEntry>,
  id: string,
  username: string,
  timeoutInput: string | null,
): Promise<HttpSessionEntry> {
  if (id.length === 0 || id.length > 256) throw new Error('session_id must contain between 1 and 256 characters');
  let session = sessions.get(id);
  if (session?.expiresAt !== undefined && session.expiresAt <= Date.now()) {
    if (session.timer !== undefined) clearTimeout(session.timer);
    sessions.delete(id);
    void engine.releaseTemporarySession(session.settings).catch((error: unknown) => {
      process.emitWarning(error instanceof Error ? error : new Error(String(error)));
    });
    session = undefined;
  }
  if (session !== undefined && session.username !== username) {
    throw new Error(`HTTP session ${id} belongs to another user`);
  }
  if (session?.busy === true) throw new Error(`HTTP session ${id} is already running a query`);
  const timeoutSeconds = timeoutInput === null
    ? session?.timeoutSeconds ?? DEFAULT_HTTP_SESSION_TIMEOUT_SECONDS
    : parseHttpSessionTimeout(timeoutInput);
  if (session === undefined) {
    session = {
      id,
      username,
      settings: new Map(),
      timeoutSeconds,
      expiresAt: undefined,
      busy: false,
      timer: undefined,
    };
    sessions.set(id, session);
  }
  if (session.timer !== undefined) clearTimeout(session.timer);
  session.timeoutSeconds = timeoutSeconds;
  session.expiresAt = undefined;
  session.busy = true;
  return session;
}

function releaseHttpSession(
  engine: ClickHouseEngine,
  sessions: Map<string, HttpSessionEntry>,
  session: HttpSessionEntry,
): void {
  session.busy = false;
  session.expiresAt = Date.now() + session.timeoutSeconds * 1000;
  session.timer = setTimeout(() => {
    if (sessions.get(session.id) === session && !session.busy &&
        session.expiresAt !== undefined && session.expiresAt <= Date.now()) {
      sessions.delete(session.id);
      void engine.releaseTemporarySession(session.settings).catch((error: unknown) => {
        process.emitWarning(error instanceof Error ? error : new Error(String(error)));
      });
    }
  }, session.timeoutSeconds * 1000);
  session.timer.unref();
}

function parseHttpSessionTimeout(value: string): number {
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_HTTP_SESSION_TIMEOUT_SECONDS) {
    throw new Error(`session_timeout must be an integer from 1 to ${MAX_HTTP_SESSION_TIMEOUT_SECONDS}`);
  }
  return timeout;
}

async function handleReplicationPartRequest(
  engine: ClickHouseEngine,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  if (request.method !== 'GET') {
    response.writeHead(405, { Allow: 'GET', 'Content-Type': 'text/plain; charset=UTF-8' });
    response.end('Method not allowed\n');
    return;
  }
  const database = url.searchParams.get('database');
  const table = url.searchParams.get('table');
  const part = url.searchParams.get('part');
  const replicationPath = request.headers['x-clickhouse-replication-path']?.toString() ?? '';
  const replicaName = request.headers['x-clickhouse-replication-replica']?.toString() ?? '';
  const token = request.headers['x-clickhouse-replication-token']?.toString() ?? '';
  if (database === null || table === null || part === null || replicationPath === '' || replicaName === '' || token === '') {
    response.writeHead(400, { 'Content-Type': 'text/plain; charset=UTF-8' });
    response.end('Replication part request is incomplete\n');
    return;
  }
  try {
    if (!await engine.authorizeReplicationTransfer(database, table, replicationPath, replicaName, token)) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=UTF-8' });
      response.end('Replica is not active in Keeper\n');
      return;
    }
    const file = url.searchParams.get('file');
    if (file === null) {
      const files = await engine.getReplicatedPartManifest(database, table, part);
      response.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
      response.end(JSON.stringify({ files }));
      return;
    }
    const stream = await engine.openReplicatedPartFile(database, table, part, file);
    response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    stream.on('error', (error: Error) => response.destroy(error));
    stream.pipe(response);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=UTF-8' });
    response.end(`${message}\n`);
  }
}

function httpQuerySettings(url: URL): QuerySettingInput[] {
  return [...url.searchParams.entries()]
    .filter(([name]) => !HTTP_PROTOCOL_PARAMETERS.has(name) && !name.startsWith('param_'))
    .map(([name, value]) => ({ name, value, important: true }));
}

function httpQueryParameters(url: URL): Readonly<Record<string, string>> {
  const parameters: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (!key.startsWith('param_')) continue;
    const name = key.slice('param_'.length);
    if (name === '') throw new Error('HTTP query parameter names cannot be empty');
    parameters[name] = value;
  }
  return parameters;
}

function httpCredentials(
  request: IncomingMessage,
  url: URL,
): { readonly username: string; readonly password: string } {
  const headerUser = request.headers['x-clickhouse-user']?.toString();
  const headerKey = request.headers['x-clickhouse-key']?.toString();
  if (headerUser !== undefined || headerKey !== undefined) {
    return { username: headerUser ?? 'default', password: headerKey ?? '' };
  }

  const authorization = request.headers.authorization;
  if (authorization !== undefined && /^Basic\s/i.test(authorization)) {
    const decoded = Buffer.from(authorization.replace(/^Basic\s/i, ''), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator < 0) return { username: '', password: '\u0000' };
    return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  }
  if (authorization !== undefined) return { username: '', password: '\u0000' };

  return {
    username: url.searchParams.get('user') ?? 'default',
    password: url.searchParams.get('password') ?? '',
  };
}

async function readBodyBuffer(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.byteLength;
    if (size > maxBytes) throw new Error(`Request body exceeds ${maxBytes} bytes`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}
