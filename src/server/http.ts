import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { ClickHouseError } from '../error-definitions.js';
import { applyNativeQuerySettings, quoteIdentifier, type ClickHouseEngine } from '../sql/engine.js';
import type { QueryOrigin } from '../sql/query-control.js';
import { formatContentType, formatHttpResult, readExternalFiles, runHttpQuery } from './http-query.js';
import { HttpReply } from './http-reply.js';
import { HttpResultStream, resultFormat } from './http-result-stream.js';
import { httpCredentials, httpQueryParameters, httpQuerySettings, isEnabled, readHttpInput, type HttpCredentials } from './http-request.js';
import { HttpSessions, warn, type HttpSession } from './http-sessions.js';
import { PLAY_PAGE } from './play-page.js';
import { handleReplicationPartRequest } from './replication-part.js';

const HTML = 'text/html; charset=UTF-8';
const KEEP_ALIVE_MILLISECONDS = 30_000;
const CLOSE_IDLE_MILLISECONDS = 50;
const MAX_REQUESTS_PER_CONNECTION = 9_999;
const sessionsByServer = new WeakMap<Server, HttpSessions>();

export interface HttpServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly maxQueryBytes?: number;
}

export function createHttpServer(engine: ClickHouseEngine, options: HttpServerOptions = {}): Server {
  const maxQueryBytes = options.maxQueryBytes ?? 64 * 1024 * 1024;
  const sessions = new HttpSessions(engine);
  const server = createServer({ keepAliveTimeout: KEEP_ALIVE_MILLISECONDS }, (request, response) => {
    // A server that is closing answers what has arrived. Clients have to connect to another one after that.
    if (!server.listening) response.shouldKeepAlive = false;
    void handleRequest(engine, request, response, maxQueryBytes, sessions).catch((error: unknown) => {
      if (response.headersSent) response.destroy();
      else new HttpReply(request, response).sendError(error);
    });
  });
  server.maxRequestsPerSocket = MAX_REQUESTS_PER_CONNECTION;
  sessionsByServer.set(server, sessions);
  server.once('close', () => { void sessions.closeAll().catch(warn); });
  return server;
}

export async function listenHttpServer(server: Server, options: HttpServerOptions = {}): Promise<void> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8123;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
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
      // Connections with a query become idle later. Otherwise they would stay open for the time of keep-alive.
      const timer = setInterval(() => server.closeIdleConnections(), CLOSE_IDLE_MILLISECONDS);
      server.close((error) => {
        clearInterval(timer);
        if (error === undefined) resolve();
        else reject(error);
      });
      server.closeIdleConnections();
    });
  }
  await sessionsByServer.get(server)?.closeAll();
}

async function handleRequest(
  engine: ClickHouseEngine, request: IncomingMessage, response: ServerResponse, maxQueryBytes: number, sessions: HttpSessions,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const { method } = request;
  if (url.pathname === '/_internal/replication/part') {
    await handleReplicationPartRequest(engine, request, response, url);
    return;
  }
  if (method === 'OPTIONS') {
    response.writeHead(204, {
      Connection: 'Close',
      ...(request.headers.origin === undefined ? {} : {
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'origin, x-requested-with, x-clickhouse-format, ' +
          'x-clickhouse-user, x-clickhouse-key, Authorization',
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Max-Age': '86400',
      }),
    });
    response.end();
    return;
  }
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
    response.writeHead(501, { Connection: 'Close', 'Content-Length': '0' });
    response.end();
    return;
  }
  const reply = new HttpReply(request, response);
  if (method !== 'POST') {
    const isPlain = url.search === '';
    if (isPlain && (url.pathname === '/' || url.pathname === '/ping')) {
      reply.sendPage(200, 'Ok.\n', HTML);
      return;
    }
    if (isPlain && (url.pathname === '/replicas_status' || url.pathname === '/health')) {
      response.end('Ok.\n');
      return;
    }
    if (url.pathname === '/play') {
      reply.sendPage(200, PLAY_PAGE, HTML);
      return;
    }
  }
  await handleQuery(engine, request, url, maxQueryBytes, sessions, reply);
}

async function handleQuery(
  engine: ClickHouseEngine, request: IncomingMessage, url: URL, maxQueryBytes: number, sessions: HttpSessions, reply: HttpReply,
): Promise<void> {
  let session: HttpSession | undefined;
  let closeSession = false;
  let sessionSettings: Map<string, string> | undefined;
  try {
    const credentials = httpCredentials(request, url);
    await authenticate(engine, credentials);
    const { username } = credentials;
    const sessionId = url.searchParams.get('session_id');
    if (sessionId !== null) {
      session = sessions.acquire(username, sessionId, url.searchParams.get('session_timeout'),
        url.searchParams.get('session_check') === '1');
      closeSession = url.searchParams.get('close_session') === '1';
    }
    sessionSettings = session?.settings ?? new Map<string, string>();
    const input = await readHttpInput(request, url, maxQueryBytes);
    const { parameters } = input;
    const database = request.headers['x-clickhouse-database']?.toString() ?? parameters.get('database') ??
      engine.sessionDatabase(sessionSettings) ?? 'default';
    if (!await engine.databaseExists(database)) {
      throw new ClickHouseError('UNKNOWN_DATABASE', `Database ${database} does not exist`);
    }
    for (const role of parameters.getAll('role')) await checkRole(engine, role);
    const querySettings = httpQuerySettings(parameters, request.method, input.files);
    const target = await tableOfPath(engine, url, database);
    if (target !== undefined && !target.exists && input.text.byteLength === 0 && !target.table.includes('.')) {
      applyNativeQuerySettings(new Map(), querySettings);
      throw new ClickHouseError('UNKNOWN_TABLE', `There is no handle ${url.pathname}.` +
        `${url.pathname === '/ping' ? ' Maybe you meant /ping?' : ''} Or table ${target.database}.${target.table} (which does not exist)`);
    }
    // A table that does not exist is reported by the query that reads it.
    const text = target === undefined || target.exists && input.text.byteLength > 0 ? input.text
      : Buffer.from(`SELECT * FROM ${quoteIdentifier(target.database)}.${quoteIdentifier(target.table)}`);
    const defaultFormat = request.headers['x-clickhouse-format']?.toString() ?? target?.format ??
      parameters.get('default_format') ?? undefined;
    const startedAt = performance.now();
    const queryId = parameters.get('query_id') ?? request.headers['x-clickhouse-query-id']?.toString();
    const compressBlocks = isEnabled(parameters.get('compress'));
    const resultStream = request.method === 'HEAD' || isEnabled(parameters.get('wait_end_of_query')) ? undefined
      : new HttpResultStream(reply, defaultFormat, compressBlocks);
    const result = await runHttpQuery(engine, text, {
      defaultDatabase: database, currentUser: username, sessionSettings,
      querySettings,
      queryParameters: httpQueryParameters(parameters),
      externalTables: await readExternalFiles(engine, input.files, parameters),
      origin: queryOrigin(request, parameters), nativeOutput: true,
      onStart: (query) => { reply.start(query); },
      ...(queryId === undefined || queryId === '' ? {} : { queryId }),
      ...(defaultFormat === undefined ? {} : { defaultFormat }),
      ...(resultStream === undefined ? {} : { resultStream }),
    });
    if (result.rowsStreamed !== undefined) {
      await resultStream!.end(result);
      return;
    }
    const format = resultFormat(result, defaultFormat);
    const content = await formatHttpResult(result, format, (performance.now() - startedAt) / 1000);
    reply.sendResult(result, content, format, compressBlocks);
  } catch (error) {
    const format = reply.outputFormat;
    reply.sendError(error, format === undefined ? undefined : await formatContentType(format));
  } finally {
    if (session !== undefined) sessions.release(session, closeSession);
    else if (sessionSettings !== undefined) sessions.dropTemporaryTables(sessionSettings);
  }
}

async function authenticate(engine: ClickHouseEngine, { username, password }: HttpCredentials): Promise<void> {
  if (await engine.authenticateUser(username, password)) return;
  const problem = 'Authentication failed: password is incorrect, or there is no user with such name';
  if (username !== 'default') throw new ClickHouseError('AUTHENTICATION_FAILED', `${username}: ${problem}`);
  throw new ClickHouseError('REQUIRED_PASSWORD', `${username}: ${problem}`);
}

async function checkRole(engine: ClickHouseEngine, role: string): Promise<void> {
  if (!await engine.roleExists(role)) {
    throw new ClickHouseError('UNKNOWN_ROLE', `There is no role \`${role}\` in \`user directories\``);
  }
  throw new ClickHouseError('NOT_IMPLEMENTED', 'Restricting a query to some of the roles of a user is not supported');
}

/** Finds the table of a path such as /table, /table.json or /database/table. */
async function tableOfPath(
  engine: ClickHouseEngine, url: URL, defaultDatabase: string,
): Promise<{ readonly database: string; readonly table: string; readonly exists: boolean; readonly format?: string } | undefined> {
  if (url.pathname === '/' || url.pathname === '/query') return undefined;
  const parts = url.pathname.slice(1).split('/').map((part) => decodeURIComponent(part));
  const database = parts.length === 2 ? parts[0]! : defaultDatabase;
  const table = parts.at(-1)!;
  if (parts.length <= 2) {
    if (await engine.tableExists(database, table)) return { database, table, exists: true };
    const dot = table.lastIndexOf('.');
    if (dot > 0 && await engine.tableExists(database, table.slice(0, dot))) {
      return { database, table: table.slice(0, dot), format: table.slice(dot + 1), exists: true };
    }
  }
  return { database, table, exists: false };
}

function queryOrigin(request: IncomingMessage, parameters: URLSearchParams): QueryOrigin {
  const { remoteAddress, remotePort } = request.socket;
  const header = (name: string): string => request.headers[name]?.toString() ?? '';
  return {
    interface: 'HTTP', httpMethod: request.method ?? 'UNKNOWN', userAgent: header('user-agent'), referer: header('referer'),
    forwardedFor: header('x-forwarded-for'), quotaKey: parameters.get('quota_key') ?? header('x-clickhouse-quota'),
    clientName: parameters.get('client_name') ?? '',
    ...(remoteAddress === undefined ? {} : { address: remoteAddress }), ...(remotePort === undefined ? {} : { port: remotePort }),
  };
}
