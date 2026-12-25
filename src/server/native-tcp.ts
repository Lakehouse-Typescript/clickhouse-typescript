import { createServer, type Server, type Socket } from 'node:net';
import { hostname } from 'node:os';
import { describeError, SERVER_VERSION, type ErrorDescription } from '../error-classification.js';
import { ClickHouseError } from '../error-definitions.js';
import {
  BLOCK_PREFIX_BYTES, compressedPayloadLength, decodeCompressedBlock, encodeCompressedBlocks,
} from '../protocol/compressed-block.js';
import type { QueryControl, QueryOrigin } from '../sql/query-control.js';
import type { InsertRow } from '../storage/merge-tree.js';
import { systemTimeZone, type DataType } from '../storage/types.js';
import { RESULT_BLOCK_BYTES, RESULT_BLOCK_ROWS } from '../sql/result-stream.js';
import type {
  ExternalTableInput,
  NativeTableReference,
  QueryResult,
  QuerySettingInput,
} from '../sql/engine.js';
import { ClickHouseEngine } from '../sql/engine.js';
import {
  decodeNativeBlock,
  encodeNativeBlock,
  encodeNativeString,
  encodeVarUInt,
  readVarUInt,
  validateNativeInsertBlock,
  normalizeNativeInsertRows,
  type NativeBlockReader,
} from '../protocol/native.js';
import { parseNativeQueryParameter } from '../protocol/native-query-parameters.js';

const SERVER_PROTOCOL_REVISION = 54_459;
const MIN_PROTOCOL_VERSION_WITH_ADDENDUM = 54_458;
const MIN_PROTOCOL_VERSION_WITH_PARAMETERS = 54_459;
const SERVER_TIME_ZONE = systemTimeZone() ?? 'UTC';
const MAX_STRING_BYTES = 64 * 1024 * 1024;
const MAX_QUERY_SETTINGS = 65_536;
/** A client that accepts no data for this long is given up, like with the default of the setting send_timeout. */
const SEND_TIMEOUT_MILLISECONDS = 300_000;
const MAX_NATIVE_TABLE_STATUS_COUNT = 100_000;
const MAX_NATIVE_TABLE_STATUS_NAME_BYTES = 64 * 1024;
const MIN_REVISION_WITH_CLIENT_INFO = 54_032;
const MIN_REVISION_WITH_TABLES_STATUS = 54_226;
const MIN_REVISION_WITH_SERVER_TIME_ZONE = 54_058;
const MIN_REVISION_WITH_QUOTA_KEY_IN_CLIENT_INFO = 54_060;
const MIN_REVISION_WITH_SERVER_DISPLAY_NAME = 54_372;
const MIN_REVISION_WITH_VERSION_PATCH = 54_401;
const MIN_REVISION_WITH_CLIENT_WRITE_INFO = 54_420;
const MIN_REVISION_WITH_SETTINGS_SERIALIZED_AS_STRINGS = 54_429;
const MIN_REVISION_WITH_INTERSERVER_SECRET = 54_441;
const MIN_PROTOCOL_VERSION_WITH_DISTRIBUTED_DEPTH = 54_448;
const MIN_PROTOCOL_VERSION_WITH_INITIAL_QUERY_START_TIME = 54_449;
const MIN_PROTOCOL_VERSION_WITH_OPENTELEMETRY = 54_442;
const MIN_REVISION_WITH_NATIVE_BLOCK_INFO = 51_903;
const [VERSION_MAJOR = 0, VERSION_MINOR = 0, VERSION_PATCH = 0] = SERVER_VERSION.split('.').map(Number);
const socketsByServer = new WeakMap<Server, Set<Socket>>();

export interface NativeTcpServerOptions {
  readonly host?: string;
  readonly port?: number;
}

interface NativeQuery {
  readonly sql: string;
  readonly queryId: string;
  readonly compression: boolean;
  readonly settings: readonly QuerySettingInput[];
  readonly parameters: Readonly<Record<string, string>>;
}

export function createNativeTcpServer(engine: ClickHouseEngine): Server {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.once('close', () => sockets.delete(socket));
    const sessionSettings = new Map<string, string>();
    void handleConnection(engine, socket, sessionSettings)
      .catch(() => socket.destroy())
      .finally(() => {
        void engine.releaseTemporarySession(sessionSettings).catch((error: unknown) => {
          process.emitWarning(error instanceof Error ? error : new Error(String(error)));
        });
      });
  });
  socketsByServer.set(server, sockets);
  return server;
}

export async function listenNativeTcpServer(
  server: Server,
  options: NativeTcpServerOptions = {},
): Promise<void> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 9000;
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

export async function closeNativeTcpServer(server: Server): Promise<void> {
  if (!server.listening) return;
  for (const socket of socketsByServer.get(server) ?? []) socket.destroy();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error));
  });
}

async function handleConnection(
  engine: ClickHouseEngine,
  socket: Socket,
  sessionSettings: Map<string, string>,
): Promise<void> {
  const reader = new SocketByteReader(socket);
  const packet = await readVarUInt(reader);
  if (packet !== 0n) throw new Error(`Expected Native Hello packet, got ${packet}`);

  const clientName = await readBoundedString(reader);
  await readVarUInt(reader);
  await readVarUInt(reader);
  const requestedProtocolRevision = await readVarUInt(reader);
  const clientProtocolRevision = Number(
    requestedProtocolRevision > BigInt(SERVER_PROTOCOL_REVISION)
      ? BigInt(SERVER_PROTOCOL_REVISION)
      : requestedProtocolRevision,
  );
  const connectionDatabase = await readBoundedString(reader) || 'default';
  const username = await readBoundedString(reader);
  const password = await readBoundedString(reader);
  const currentUser = username === '' ? 'default' : username;
  if (!await engine.authenticateUser(currentUser, password)) {
    await writeSocket(socket, encodeException(new ClickHouseError('AUTHENTICATION_FAILED',
      `${currentUser}: Authentication failed: password is incorrect, or there is no user with such name`)));
    socket.end();
    return;
  }
  if (!await engine.databaseExists(connectionDatabase)) {
    await writeSocket(socket, encodeException(new ClickHouseError('UNKNOWN_DATABASE', `Database ${connectionDatabase} does not exist`)));
    socket.end();
    return;
  }
  const origin: QueryOrigin = {
    interface: 'TCP', clientName,
    ...(socket.remoteAddress === undefined ? {} : { address: socket.remoteAddress }),
    ...(socket.remotePort === undefined ? {} : { port: socket.remotePort }),
  };
  await writeSocket(socket, encodeHello(clientProtocolRevision));
  if (clientProtocolRevision >= MIN_PROTOCOL_VERSION_WITH_ADDENDUM) await readBoundedString(reader);

  while (!socket.destroyed) {
    const defaultDatabase = engine.sessionDatabase(sessionSettings) ?? connectionDatabase;
    const packetType = await readVarUInt(reader);
    if (packetType === 4n) {
      await writeSocket(socket, encodeVarUInt(4));
      continue;
    }
    if (packetType === 3n) {
      continue;
    }
    if (packetType === 5n) {
      try {
        await handleNativeTableStatus(engine, socket, reader, defaultDatabase, clientProtocolRevision);
      } catch (error) {
        await writeSocket(socket, encodeException(error, 'UNEXPECTED_PACKET_FROM_CLIENT'));
        socket.end();
        return;
      }
      continue;
    }
    if (packetType !== 1n) {
      await writeSocket(socket, encodeException(new ClickHouseError('UNKNOWN_PACKET_FROM_CLIENT', `Unknown packet ${packetType} from client`)));
      socket.end();
      return;
    }

    let query: NativeQuery;
    try {
      query = await readQuery(reader, clientProtocolRevision);
    } catch (error) {
      await writeSocket(socket, encodeException(error, 'UNEXPECTED_PACKET_FROM_CLIENT'));
      socket.end();
      return;
    }

    let inputSchema: { readonly columns: readonly string[]; readonly columnTypes: readonly DataType[] } | undefined;
    if (/^\s*INSERT\b/i.test(query.sql) && /\bSELECT\b/i.test(query.sql) && /\binput\s*\(/i.test(query.sql)) {
      try {
        inputSchema = await engine.prepareNativeInput(query.sql, defaultDatabase, currentUser,
          query.parameters, sessionSettings);
      } catch (error) {
        await writeSocket(socket, encodeException(error));
        socket.end();
        return;
      }
    }
    if (isNativeInsertQuery(query.sql) || inputSchema !== undefined) {
      try {
        await handleNativeInsert(
          engine,
          socket,
          reader,
          query,
          origin,
          defaultDatabase,
          currentUser,
          sessionSettings,
          clientProtocolRevision,
          inputSchema,
        );
      } catch (error) {
        await writeSocket(socket, encodeException(error));
        socket.end();
        return;
      }
      continue;
    }

    let externalTables: ExternalTableInput[];
    try {
      externalTables = await readExternalTables(reader, query.compression, clientProtocolRevision);
    } catch (error) {
      await writeSocket(socket, encodeException(error, 'UNEXPECTED_PACKET_FROM_CLIENT'));
      socket.end();
      return;
    }

    try {
      const result = await runCancellable(reader, (onStart) => engine.execute(query.sql, {
        queryId: query.queryId, origin, onStart, defaultDatabase,
        nativeOutput: true,
        currentUser,
        externalTables,
        querySettings: query.settings,
        queryParameters: query.parameters,
        sessionSettings,
        resultStream: {
          rows: RESULT_BLOCK_ROWS, bytes: RESULT_BLOCK_BYTES, allowsEndless: true, accepts: () => true,
          write: (part) => writeNativeData(socket, part, query.compression, clientProtocolRevision, true),
        },
      }));
      if (result && result.kind !== 'command') {
        await writeNativeProgress(socket, result, clientProtocolRevision);
        await writeNativeData(socket, result, query.compression, clientProtocolRevision, true);
        await writeSocket(socket, encodeProfileInfo(result));
      }
      await writeSocket(socket, encodeVarUInt(5));
    } catch (error) {
      await writeSocket(socket, encodeException(error));
    }
  }

  reader.close();
}

/** Runs a query while it watches the connection. Returns nothing when the client has cancelled the query. */
async function runCancellable(
  reader: SocketByteReader, execute: (onStart: (query: QueryControl) => void) => Promise<QueryResult>,
): Promise<QueryResult | undefined> {
  let running = true;
  let cancelled = false;
  let control: QueryControl | undefined;
  const cancel = (): void => {
    if (!running) return;
    cancelled = true;
    control?.cancel();
  };
  // The next packet is only looked at. Whoever reads after this query will get it.
  void reader.peekByte().then((packet) => {
    if (running && packet === 3) {
      reader.skipByte();
      cancel();
    }
  }, cancel);
  try {
    const result = await execute((query) => {
      control = query;
      if (cancelled) query.cancel();
    });
    return cancelled ? undefined : result;
  } catch (error) {
    if (cancelled) return undefined;
    throw error;
  } finally {
    running = false;
  }
}

async function readQuery(reader: SocketByteReader, clientProtocolRevision: number): Promise<NativeQuery> {
  const queryId = await readBoundedString(reader);
  if (clientProtocolRevision >= MIN_REVISION_WITH_CLIENT_INFO) {
    await reader.readBytes(1);
    await readBoundedString(reader);
    await readBoundedString(reader);
    await readBoundedString(reader);
    if (clientProtocolRevision >= MIN_PROTOCOL_VERSION_WITH_INITIAL_QUERY_START_TIME) await reader.readBytes(8);
    await reader.readBytes(1);
    await readBoundedString(reader);
    await readBoundedString(reader);
    await readBoundedString(reader);
    await readVarUInt(reader);
    await readVarUInt(reader);
    await readVarUInt(reader);
    if (clientProtocolRevision >= MIN_REVISION_WITH_QUOTA_KEY_IN_CLIENT_INFO) await readBoundedString(reader);
    if (clientProtocolRevision >= MIN_PROTOCOL_VERSION_WITH_DISTRIBUTED_DEPTH) await readVarUInt(reader);
    if (clientProtocolRevision >= MIN_REVISION_WITH_VERSION_PATCH) await readVarUInt(reader);
    if (clientProtocolRevision >= MIN_PROTOCOL_VERSION_WITH_OPENTELEMETRY) {
      const hasOpenTelemetry = (await reader.readBytes(1)).readUInt8(0);
      if (hasOpenTelemetry !== 0) {
        await reader.readBytes(16);
        await reader.readBytes(8);
        await readBoundedString(reader);
        await reader.readBytes(1);
      }
    }
    if (clientProtocolRevision >= 54_453) {
      await readVarUInt(reader);
      await readVarUInt(reader);
      await readVarUInt(reader);
    }
  }

  let settingsCount = 0;
  const settings: QuerySettingInput[] = [];
  const parameters: Record<string, string> = Object.create(null) as Record<string, string>;
  for (;;) {
    const settingName = await readBoundedString(reader);
    if (settingName === '') break;
    settingsCount += 1;
    if (settingsCount > MAX_QUERY_SETTINGS) {
      throw new Error(`Native query contains more than ${MAX_QUERY_SETTINGS} settings`);
    }
    if (clientProtocolRevision >= MIN_REVISION_WITH_SETTINGS_SERIALIZED_AS_STRINGS) {
      const flags = await readVarUInt(reader);
      const value = await readBoundedString(reader);
      if (settingName.startsWith('param_')) {
        const name = settingName.slice('param_'.length);
        if (name === '') throw new Error('Native query parameter names cannot be empty');
        parameters[name] = value;
      } else {
        settings.push({ name: settingName, value, important: (flags & 1n) !== 0n });
      }
    } else {
      throw new Error(
        `Native query settings require protocol revision ${MIN_REVISION_WITH_SETTINGS_SERIALIZED_AS_STRINGS} or later`,
      );
    }
  }
  if (clientProtocolRevision >= MIN_REVISION_WITH_INTERSERVER_SECRET) await readBoundedString(reader);
  await readVarUInt(reader);
  const compressionFlag = await readVarUInt(reader);
  if (compressionFlag > 1n) throw new Error(`Invalid Native compression flag ${compressionFlag}`);
  const sql = await readBoundedString(reader);
  if (clientProtocolRevision >= MIN_PROTOCOL_VERSION_WITH_PARAMETERS) {
    let count = 0;
    for (;;) {
      const name = await readBoundedString(reader);
      if (name === '') break;
      if (++count > MAX_QUERY_SETTINGS) throw new Error(`Native query contains more than ${MAX_QUERY_SETTINGS} parameters`);
      await readVarUInt(reader);
      parameters[name] = parseNativeQueryParameter(await readBoundedString(reader));
    }
  }
  return { sql, queryId, compression: compressionFlag === 1n, settings, parameters };
}

async function handleNativeTableStatus(
  engine: ClickHouseEngine,
  socket: Socket,
  reader: SocketByteReader,
  defaultDatabase: string,
  clientProtocolRevision: number,
): Promise<void> {
  if (clientProtocolRevision < MIN_REVISION_WITH_TABLES_STATUS) {
    throw new Error(`Native table status requires protocol revision ${MIN_REVISION_WITH_TABLES_STATUS}`);
  }

  const count = await readVarUInt(reader);
  if (count > BigInt(MAX_NATIVE_TABLE_STATUS_COUNT)) {
    throw new Error(`Native table status request exceeds ${MAX_NATIVE_TABLE_STATUS_COUNT} tables`);
  }
  const defaultDatabaseName = defaultDatabase;
  const requestedTables: NativeTableReference[] = [];
  for (let index = 0; index < Number(count); index += 1) {
    const requestedDatabase = await readBoundedString(reader, MAX_NATIVE_TABLE_STATUS_NAME_BYTES);
    const table = await readBoundedString(reader, MAX_NATIVE_TABLE_STATUS_NAME_BYTES);
    requestedTables.push({ database: requestedDatabase, table });
  }
  const existingTables = await engine.findExistingTables(requestedTables, defaultDatabaseName);
  const chunks = [encodeVarUInt(9), encodeVarUInt(existingTables.length)];
  for (const { database, table } of existingTables) {
    chunks.push(encodeNativeString(database), encodeNativeString(table), Buffer.from([0]));
  }
  await writeSocket(socket, Buffer.concat(chunks));
}

async function consumeInsertQueryData(
  reader: SocketByteReader,
  compressed: boolean,
  clientProtocolRevision: number,
): Promise<boolean> {
  for (;;) {
    const packetType = await readVarUInt(reader);
    if (packetType === 3n) return false;
    if (packetType !== 2n) throw new Error(`Expected Native Data packet, got ${packetType}`);
    await readBoundedString(reader);
    const blockReader = compressed ? new CompressedDataReader(reader) : reader;
    const block = await decodeNativeBlock(blockReader, clientProtocolRevision);
    if (block.columns.length === 0 && block.rows.length === 0) return true;
    throw new Error('Native external tables are only available with SELECT queries');
  }
}

async function readExternalTables(
  reader: SocketByteReader,
  compressed: boolean,
  clientProtocolRevision: number,
): Promise<ExternalTableInput[]> {
  const tables = new Map<string, {
    readonly columns: readonly string[];
    readonly columnTypes: readonly DataType[];
    readonly rows: Record<string, unknown>[];
  }>();
  for (;;) {
    const packetType = await readVarUInt(reader);
    if (packetType !== 2n) throw new Error(`Expected Native Data packet, got ${packetType}`);
    const tableName = await readBoundedString(reader);
    const blockReader = compressed ? new CompressedDataReader(reader) : reader;
    const block = await decodeNativeBlock(blockReader, clientProtocolRevision);
    if (block.columns.length === 0 && block.rows.length === 0) {
      return [...tables].map(([name, table]) => ({ name, ...table }));
    }
    if (tableName === '') throw new Error('Native external table data requires a table name');
    const existing = tables.get(tableName);
    if (existing === undefined) {
      tables.set(tableName, {
        columns: block.columns,
        columnTypes: block.columnTypes,
        rows: [...block.rows],
      });
      continue;
    }
    try {
      validateNativeInsertBlock(block, existing.columns, existing.columnTypes);
    } catch (error) {
      throw new Error(`External table ${tableName}: ${errorMessage(error)}`);
    }
    for (const row of block.rows) existing.rows.push(row);
  }
}

async function handleNativeInsert(
  engine: ClickHouseEngine,
  socket: Socket,
  reader: SocketByteReader,
  query: NativeQuery,
  origin: QueryOrigin,
  defaultDatabase: string,
  currentUser: string,
  sessionSettings: Map<string, string>,
  clientProtocolRevision: number,
  inputSchema?: { readonly columns: readonly string[]; readonly columnTypes: readonly DataType[] },
): Promise<void> {
  if (!await consumeInsertQueryData(reader, query.compression, clientProtocolRevision)) {
    await writeSocket(socket, encodeVarUInt(5));
    return;
  }
  const schema = inputSchema ?? await engine.prepareNativeInsert(
    query.sql,
    defaultDatabase,
    currentUser,
    query.parameters,
    sessionSettings,
  );
  const header: QueryResult = {
    columns: schema.columns,
    columnTypes: schema.columnTypes,
    rows: [],
    kind: 'rows',
  };
  await writeNativeData(socket, header, query.compression, clientProtocolRevision, true);

  const rows: InsertRow[] = [];
  for (;;) {
    const packetType = await readVarUInt(reader);
    if (packetType === 3n) {
      await writeSocket(socket, encodeVarUInt(5));
      return;
    }
    if (packetType !== 2n) throw new Error(`Expected Native insert Data packet, got ${packetType}`);
    await readBoundedString(reader);
    const blockReader = query.compression ? new CompressedDataReader(reader) : reader;
    const block = await decodeNativeBlock(blockReader, clientProtocolRevision);
    if (block.columns.length === 0 && block.rows.length === 0) break;
    validateNativeInsertBlock(block, schema.columns, schema.columnTypes);
    for (const row of normalizeNativeInsertRows(block, schema.columns, schema.columnTypes)) rows.push(row);
  }

  const result = await engine.execute(query.sql, {
    inputRows: rows, defaultDatabase, currentUser, nativeOutput: true, queryId: query.queryId, origin,
    querySettings: query.settings, queryParameters: query.parameters, sessionSettings,
  });
  if (result.kind !== 'command') {
    await writeNativeProgress(socket, result, clientProtocolRevision);
    await writeNativeData(socket, result, query.compression, clientProtocolRevision, true);
  }
  await writeSocket(socket, encodeVarUInt(5));
}

function isNativeInsertQuery(sql: string): boolean {
  return /^\s*INSERT\b/i.test(sql) &&
    (/\bFORMAT\s+[A-Za-z_][A-Za-z0-9_]*\s*;?\s*$/i.test(sql) || /\bVALUES\s*;?\s*$/i.test(sql));
}

async function writeNativeData(
  socket: Socket,
  result: QueryResult,
  compressed: boolean,
  clientProtocolRevision: number,
  preserveDateTimeTimeZone: boolean,
): Promise<void> {
  await writeNativeBlock(socket, result, compressed, clientProtocolRevision, preserveDateTimeTimeZone, 1);
  if (result.totals !== undefined) {
    const { columnValues: _columnValues, totals, totalValues, ...block } = result;
    await writeNativeBlock(socket, {
      ...block,
      rows: [totals],
      ...(totalValues === undefined ? {} : { columnValues: [totalValues] }),
    }, compressed, clientProtocolRevision, preserveDateTimeTimeZone, 7);
  }
  if (result.extremes !== undefined) {
    const { columnValues: _columnValues, extremeValues, extremes, ...block } = result;
    await writeNativeBlock(socket, {
      ...block,
      rows: [extremes.min, extremes.max],
      ...(extremeValues === undefined ? {} : { columnValues: [extremeValues.min, extremeValues.max] }),
    }, compressed, clientProtocolRevision, preserveDateTimeTimeZone, 8);
  }
}

async function writeNativeBlock(
  socket: Socket,
  result: QueryResult,
  compressed: boolean,
  clientProtocolRevision: number,
  preserveDateTimeTimeZone: boolean,
  packetType: 1 | 7 | 8,
): Promise<void> {
  const block = encodeNativeBlock(result, {
    blockInfo: clientProtocolRevision >= MIN_REVISION_WITH_NATIVE_BLOCK_INFO,
    protocolRevision: clientProtocolRevision,
    preserveDateTimeTimeZone,
  });
  const payload = compressed ? encodeCompressedBlocks(block, 'lz4') : block;
  await writeSocket(socket, Buffer.concat([encodeVarUInt(packetType), encodeNativeString(''), payload]));
}

function encodeHello(clientProtocolRevision: number): Buffer {
  const chunks = [
    encodeVarUInt(0),
    encodeNativeString('ClickHouse'),
    encodeVarUInt(VERSION_MAJOR),
    encodeVarUInt(VERSION_MINOR),
    encodeVarUInt(SERVER_PROTOCOL_REVISION),
  ];
  if (clientProtocolRevision >= MIN_REVISION_WITH_SERVER_TIME_ZONE) {
    chunks.push(encodeNativeString(SERVER_TIME_ZONE));
  }
  if (clientProtocolRevision >= MIN_REVISION_WITH_SERVER_DISPLAY_NAME) {
    chunks.push(encodeNativeString(hostname()));
  }
  if (clientProtocolRevision >= MIN_REVISION_WITH_VERSION_PATCH) {
    chunks.push(encodeVarUInt(VERSION_PATCH));
  }
  return Buffer.concat(chunks);
}

/** Reports the size of a result, and how many rows it would have without LIMIT. */
function encodeProfileInfo(result: QueryResult): Buffer {
  const rows = result.rows.length + (result.rowsStreamed ?? 0);
  return Buffer.concat([
    encodeVarUInt(6), encodeVarUInt(rows), encodeVarUInt(rows === 0 ? 0 : 1), encodeVarUInt(result.statistics?.bytesRead ?? 0),
    Buffer.from([0]), encodeVarUInt(rows), Buffer.from([1]),
  ]);
}

async function writeNativeProgress(
  socket: Socket,
  result: QueryResult,
  clientProtocolRevision: number,
): Promise<void> {
  const statistics = result.statistics ?? { rowsRead: 0, bytesRead: 0 };
  const chunks = [
    encodeVarUInt(3),
    encodeVarUInt(statistics.rowsRead),
    encodeVarUInt(statistics.bytesRead),
    encodeVarUInt(0),
  ];
  if (clientProtocolRevision >= 54_463) chunks.push(encodeVarUInt(0));
  if (clientProtocolRevision >= MIN_REVISION_WITH_CLIENT_WRITE_INFO) {
    chunks.push(encodeVarUInt(0), encodeVarUInt(0));
  }
  if (clientProtocolRevision >= 54_460) chunks.push(encodeVarUInt(0));
  await writeSocket(socket, Buffer.concat(chunks));
}

function encodeException(error: unknown, fallback?: ErrorDescription['name']): Buffer {
  const description = describeError(fallback === undefined || error instanceof ClickHouseError ? error
    : new ClickHouseError(fallback, errorMessage(error)));
  const code = Buffer.allocUnsafe(4);
  code.writeInt32LE(description.code);
  return Buffer.concat([
    encodeVarUInt(2),
    code,
    encodeNativeString('DB::Exception'),
    encodeNativeString(`DB::Exception: ${description.message}`),
    encodeNativeString(''),
    Buffer.from([0]),
  ]);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readBoundedString(reader: NativeBlockReader, maxBytes = MAX_STRING_BYTES): Promise<string> {
  const length = await readVarUInt(reader);
  if (length > BigInt(maxBytes)) throw new Error(`Native string exceeds ${maxBytes} bytes`);
  return (await reader.readBytes(Number(length))).toString('utf8');
}

async function writeSocket(socket: Socket, data: Buffer): Promise<void> {
  if (socket.destroyed) throw new Error('Native client disconnected');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { socket.destroy(); }, SEND_TIMEOUT_MILLISECONDS);
    socket.write(data, (error) => {
      clearTimeout(timer);
      if (error == null) resolve();
      else reject(error);
    });
  });
}

class SocketByteReader implements NativeBlockReader {
  private readonly iterator: AsyncIterator<Buffer | string>;
  private readonly chunks: Buffer[] = [];
  private available = 0;
  private pending: Promise<void> | undefined;
  private closed = false;

  constructor(socket: Socket) {
    this.iterator = socket[Symbol.asyncIterator]();
  }

  peekBytes(): Buffer { return this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks); }

  async readBytes(length: number): Promise<Buffer> {
    if (this.closed) throw new Error('Native connection reader is closed');
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_STRING_BYTES) {
      throw new Error(`Invalid Native read length ${length}`);
    }
    while (this.available < length) await this.receive();
    this.available -= length;
    const first = this.chunks[0];
    if (length === 0 || first === undefined) return Buffer.alloc(0);
    if (first.byteLength > length) {
      this.chunks[0] = first.subarray(length);
      return first.subarray(0, length);
    }
    const parts: Buffer[] = [];
    for (let missing = length; missing > 0;) {
      const chunk = this.chunks[0]!;
      if (chunk.byteLength <= missing) this.chunks.shift();
      else this.chunks[0] = chunk.subarray(missing);
      parts.push(chunk.subarray(0, missing));
      missing -= Math.min(chunk.byteLength, missing);
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts, length);
  }

  /** Waits for the next byte and leaves it where it is. */
  async peekByte(): Promise<number> {
    while (this.available === 0) await this.receive();
    return this.chunks[0]![0]!;
  }

  skipByte(): void {
    const first = this.chunks[0]!;
    this.available -= 1;
    if (first.byteLength === 1) this.chunks.shift();
    else this.chunks[0] = first.subarray(1);
  }

  close(): void {
    this.closed = true;
  }

  /** Waits for more data. Several callers can wait for the same data. */
  private receive(): Promise<void> {
    this.pending ??= this.iterator.next().then((next) => {
      this.pending = undefined;
      if (next.done === true) throw new Error('Native client disconnected');
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      if (chunk.byteLength === 0) return;
      this.chunks.push(chunk);
      this.available += chunk.byteLength;
    });
    return this.pending;
  }
}

class CompressedDataReader implements NativeBlockReader {
  private buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  constructor(private readonly source: SocketByteReader) {}

  peekBytes(): Buffer { return this.buffered; }

  async readBytes(length: number): Promise<Buffer> {
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_STRING_BYTES) {
      throw new Error(`Invalid compressed Native read length ${length}`);
    }
    while (this.buffered.byteLength < length) await this.readFrame();
    const value = this.buffered.subarray(0, length);
    this.buffered = this.buffered.subarray(length);
    return value;
  }

  private async readFrame(): Promise<void> {
    const prefix = await this.source.readBytes(BLOCK_PREFIX_BYTES);
    const payload = await this.source.readBytes(compressedPayloadLength(prefix, MAX_STRING_BYTES));
    const decoded = decodeCompressedBlock(prefix, payload);
    this.buffered = this.buffered.byteLength === 0
      ? decoded
      : Buffer.concat([this.buffered, decoded], this.buffered.byteLength + decoded.byteLength);
  }
}
