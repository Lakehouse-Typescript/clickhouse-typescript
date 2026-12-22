import { constants, zstdDecompressSync } from 'node:zlib';
import { createServer, type Server, type Socket } from 'node:net';
import { cityHash128 } from '../storage/cityhash.js';
import type { InsertRow } from '../storage/merge-tree.js';
import { systemTimeZone, type DataType } from '../storage/types.js';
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

  await readBoundedString(reader);
  await readVarUInt(reader);
  await readVarUInt(reader);
  const requestedProtocolRevision = await readVarUInt(reader);
  const clientProtocolRevision = Number(
    requestedProtocolRevision > BigInt(SERVER_PROTOCOL_REVISION)
      ? BigInt(SERVER_PROTOCOL_REVISION)
      : requestedProtocolRevision,
  );
  const defaultDatabase = await readBoundedString(reader);
  const username = await readBoundedString(reader);
  const password = await readBoundedString(reader);
  const currentUser = username === '' ? 'default' : username;
  if (!await engine.authenticateUser(currentUser, password)) {
    await writeSocket(socket, encodeException(516, 'AUTHENTICATION_FAILED', 'Authentication failed'));
    socket.end();
    return;
  }
  await writeSocket(socket, encodeHello(clientProtocolRevision));
  if (clientProtocolRevision >= MIN_PROTOCOL_VERSION_WITH_ADDENDUM) await readBoundedString(reader);

  while (!socket.destroyed) {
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
        await writeSocket(socket, encodeException(62, 'PROTOCOL_ERROR', errorMessage(error)));
        socket.end();
        return;
      }
      continue;
    }
    if (packetType !== 1n) {
      await writeSocket(socket, encodeException(1002, 'UNKNOWN_PACKET', `Unsupported client packet ${packetType}`));
      socket.end();
      return;
    }

    let query: NativeQuery;
    try {
      query = await readQuery(reader, clientProtocolRevision);
    } catch (error) {
      await writeSocket(socket, encodeException(62, 'PROTOCOL_ERROR', errorMessage(error)));
      socket.end();
      return;
    }

    let inputSchema: { readonly columns: readonly string[]; readonly columnTypes: readonly DataType[] } | undefined;
    if (/^\s*INSERT\b/i.test(query.sql) && /\bSELECT\b/i.test(query.sql) && /\binput\s*\(/i.test(query.sql)) {
      try {
        inputSchema = await engine.prepareNativeInput(query.sql, defaultDatabase || 'default', currentUser,
          query.parameters, sessionSettings);
      } catch (error) {
        await writeSocket(socket, encodeException(62, 'DB::Exception', errorMessage(error)));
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
          defaultDatabase,
          currentUser,
          sessionSettings,
          clientProtocolRevision,
          inputSchema,
        );
      } catch (error) {
        await writeSocket(socket, encodeException(62, 'DB::Exception', errorMessage(error)));
        socket.end();
        return;
      }
      continue;
    }

    let externalTables: ExternalTableInput[];
    try {
      externalTables = await readExternalTables(reader, query.compression, clientProtocolRevision);
    } catch (error) {
      await writeSocket(socket, encodeException(62, 'PROTOCOL_ERROR', errorMessage(error)));
      socket.end();
      return;
    }

    try {
      const result = await engine.execute(query.sql, {
        defaultDatabase: defaultDatabase || 'default',
        nativeOutput: true,
        currentUser,
        externalTables,
        querySettings: query.settings,
        queryParameters: query.parameters,
        sessionSettings,
      });
      if (result.kind === 'rows') {
        await writeNativeProgress(socket, result, clientProtocolRevision);
        await writeNativeData(socket, result, query.compression, clientProtocolRevision, true);
      }
      await writeSocket(socket, encodeVarUInt(5));
    } catch (error) {
      await writeSocket(socket, encodeException(62, 'DB::Exception', errorMessage(error)));
    }
  }

  reader.close();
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
  const defaultDatabaseName = defaultDatabase || 'default';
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
    existing.rows.push(...block.rows);
  }
}

async function handleNativeInsert(
  engine: ClickHouseEngine,
  socket: Socket,
  reader: SocketByteReader,
  query: NativeQuery,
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
    defaultDatabase || 'default',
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
    rows.push(...normalizeNativeInsertRows(block, schema.columns, schema.columnTypes));
  }

  const result = inputSchema === undefined
    ? await engine.executeNativeInsert(query.sql, rows, defaultDatabase || 'default', currentUser,
      query.settings, query.parameters, sessionSettings)
    : await engine.execute(query.sql, {
      inputRows: rows, defaultDatabase: defaultDatabase || 'default', currentUser, nativeOutput: true,
      querySettings: query.settings, queryParameters: query.parameters, sessionSettings,
    });
  if (result.kind === 'rows') {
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
  const payload = compressed ? encodeCompressedFrame(block) : block;
  await writeSocket(socket, Buffer.concat([encodeVarUInt(packetType), encodeNativeString(''), payload]));
}

function encodeHello(clientProtocolRevision: number): Buffer {
  const chunks = [
    encodeVarUInt(0),
    encodeNativeString('ClickHouse'),
    encodeVarUInt(25),
    encodeVarUInt(1),
    encodeVarUInt(SERVER_PROTOCOL_REVISION),
  ];
  if (clientProtocolRevision >= MIN_REVISION_WITH_SERVER_TIME_ZONE) {
    chunks.push(encodeNativeString(SERVER_TIME_ZONE));
  }
  if (clientProtocolRevision >= MIN_REVISION_WITH_SERVER_DISPLAY_NAME) {
    chunks.push(encodeNativeString('ClickHouse'));
  }
  if (clientProtocolRevision >= MIN_REVISION_WITH_VERSION_PATCH) {
    chunks.push(encodeVarUInt(0));
  }
  return Buffer.concat(chunks);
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

function encodeException(code: number, name: string, message: string): Buffer {
  const fixedCode = Buffer.allocUnsafe(4);
  fixedCode.writeInt32LE(code);
  return Buffer.concat([
    encodeVarUInt(2),
    fixedCode,
    encodeNativeString(name),
    encodeNativeString(message),
    encodeNativeString(''),
    Buffer.from([0]),
  ]);
}

function encodeCompressedFrame(data: Buffer): Buffer {
  const compressedData = encodeLz4Block(data);
  const compressedSize = compressedData.byteLength + 9;
  if (compressedSize > 0xffff_ffff || data.byteLength > 0xffff_ffff) {
    throw new Error('Native compressed block exceeds the ClickHouse size limit');
  }
  const header = Buffer.allocUnsafe(9);
  header.writeUInt8(0x82, 0);
  header.writeUInt32LE(compressedSize, 1);
  header.writeUInt32LE(data.byteLength, 5);
  const frame = Buffer.concat([header, compressedData]);
  return Buffer.concat([cityHash128(frame), frame]);
}

function encodeLz4Block(data: Buffer): Buffer {
  const chunks: Buffer[] = [];
  const firstLength = Math.min(data.byteLength, 15);
  const token = Buffer.from([firstLength << 4]);
  chunks.push(token);
  if (data.byteLength >= 15) {
    let remaining = data.byteLength - 15;
    while (remaining >= 255) {
      chunks.push(Buffer.from([255]));
      remaining -= 255;
    }
    chunks.push(Buffer.from([remaining]));
  }
  chunks.push(data);
  return Buffer.concat(chunks);
}

function decodeLz4Block(data: Buffer, expectedSize: number): Buffer {
  const output = Buffer.allocUnsafe(expectedSize);
  let inputOffset = 0;
  let outputOffset = 0;
  while (inputOffset < data.byteLength) {
    const token = data.readUInt8(inputOffset++);
    let literalLength = token >> 4;
    if (literalLength === 15) {
      let extension: number;
      do {
        if (inputOffset >= data.byteLength) throw new Error('Invalid Native LZ4 literal length');
        extension = data.readUInt8(inputOffset++);
        literalLength += extension;
      } while (extension === 255);
    }
    if (inputOffset + literalLength > data.byteLength || outputOffset + literalLength > expectedSize) {
      throw new Error('Invalid Native LZ4 literal block');
    }
    data.copy(output, outputOffset, inputOffset, inputOffset + literalLength);
    inputOffset += literalLength;
    outputOffset += literalLength;
    if (inputOffset === data.byteLength) break;
    if (inputOffset + 2 > data.byteLength) throw new Error('Invalid Native LZ4 match offset');
    const matchOffset = data.readUInt16LE(inputOffset);
    inputOffset += 2;
    if (matchOffset === 0 || matchOffset > outputOffset) throw new Error('Invalid Native LZ4 match offset');
    let matchLength = token & 0x0f;
    if (matchLength === 15) {
      let extension: number;
      do {
        if (inputOffset >= data.byteLength) throw new Error('Invalid Native LZ4 match length');
        extension = data.readUInt8(inputOffset++);
        matchLength += extension;
      } while (extension === 255);
    }
    matchLength += 4;
    if (outputOffset + matchLength > expectedSize) throw new Error('Native LZ4 output exceeds its declared size');
    for (let index = 0; index < matchLength; index += 1) {
      output[outputOffset + index] = output[outputOffset - matchOffset + index]!;
    }
    outputOffset += matchLength;
  }
  if (outputOffset !== expectedSize) throw new Error(`Native LZ4 block decoded ${outputOffset} bytes; expected ${expectedSize}`);
  return output;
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
    socket.write(data, (error) => error == null ? resolve() : reject(error));
  });
}

class SocketByteReader implements NativeBlockReader {
  private readonly iterator: AsyncIterator<Buffer | string>;
  private buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private closed = false;

  constructor(socket: Socket) {
    this.iterator = socket[Symbol.asyncIterator]();
  }

  async readBytes(length: number): Promise<Buffer> {
    if (this.closed) throw new Error('Native connection reader is closed');
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_STRING_BYTES) {
      throw new Error(`Invalid Native read length ${length}`);
    }
    while (this.buffered.byteLength < length) {
      const next = await this.iterator.next();
      if (next.done) throw new Error('Native client disconnected');
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      this.buffered = this.buffered.byteLength === 0
        ? chunk
        : Buffer.concat([this.buffered, chunk], this.buffered.byteLength + chunk.byteLength);
    }
    const value = this.buffered.subarray(0, length);
    this.buffered = this.buffered.subarray(length);
    return value;
  }

  close(): void {
    this.closed = true;
  }
}

class CompressedDataReader implements NativeBlockReader {
  private buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  constructor(private readonly source: SocketByteReader) {}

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
    const prefix = await this.source.readBytes(25);
    const header = prefix.subarray(16);
    const compressedSize = header.readUInt32LE(1);
    const uncompressedSize = header.readUInt32LE(5);
    if (compressedSize < 9 || compressedSize > MAX_STRING_BYTES || uncompressedSize > MAX_STRING_BYTES) {
      throw new Error('Invalid Native compressed block sizes');
    }
    const payload = await this.source.readBytes(compressedSize - 9);
    const frame = Buffer.concat([header, payload]);
    if (!prefix.subarray(0, 16).equals(cityHash128(frame))) {
      throw new Error('Native compressed block checksum does not match');
    }
    const method = header.readUInt8(0);
    let decoded: Buffer;
    if (method === 0x02) decoded = payload;
    else if (method === 0x82) decoded = decodeLz4Block(payload, uncompressedSize);
    else if (method === 0x90) decoded = zstdDecompressSync(payload, {
      maxOutputLength: Math.max(1, uncompressedSize),
      params: { [constants.ZSTD_d_windowLogMax]: 26 },
    });
    else throw new Error(`Unsupported Native compression method 0x${method.toString(16)}`);
    if (decoded.byteLength !== uncompressedSize) {
      throw new Error(`Native compressed block decoded ${decoded.byteLength} bytes; expected ${uncompressedSize}`);
    }
    this.buffered = this.buffered.byteLength === 0
      ? decoded
      : Buffer.concat([this.buffered, decoded], this.buffered.byteLength + decoded.byteLength);
  }
}
