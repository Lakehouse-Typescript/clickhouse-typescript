import { randomUUID } from 'node:crypto';
import { connect as connectTcp, isIP, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { hostname } from 'node:os';
import {
  decodeNativeBlock,
  encodeNativeBlock,
  encodeNativeString,
  encodeVarUInt,
  readNativeString,
  readVarUInt,
  type DecodedNativeBlock,
  type NativeBlockReader,
} from './native.js';
import type { RemoteReplica } from '../distributed/clusters.js';
import { errorNameOfCode } from '../error-classification.js';
import { ClickHouseError } from '../error-definitions.js';
import type { DataType } from '../storage/types.js';
import { quoteNativeQueryParameter } from './native-query-parameters.js';

const CLIENT_PROTOCOL_REVISION = 54_459;
const MIN_PROTOCOL_VERSION_WITH_ADDENDUM = 54_458;
const MIN_PROTOCOL_VERSION_WITH_PARAMETERS = 54_459;
const MIN_REVISION_WITH_CLIENT_INFO = 54_032;
const MIN_REVISION_WITH_SERVER_TIME_ZONE = 54_058;
const MIN_REVISION_WITH_QUOTA_KEY_IN_CLIENT_INFO = 54_060;
const MIN_REVISION_WITH_SERVER_DISPLAY_NAME = 54_372;
const MIN_REVISION_WITH_VERSION_PATCH = 54_401;
const MIN_REVISION_WITH_CLIENT_WRITE_INFO = 54_420;
const MIN_REVISION_WITH_SETTINGS_SERIALIZED_AS_STRINGS = 54_429;
const MIN_REVISION_WITH_INTERSERVER_SECRET = 54_441;
const MIN_PROTOCOL_VERSION_WITH_DISTRIBUTED_DEPTH = 54_448;
const MIN_PROTOCOL_VERSION_WITH_OPENTELEMETRY = 54_442;
const MIN_REVISION_WITH_NATIVE_BLOCK_INFO = 51_903;
const MAX_NATIVE_MESSAGE_BYTES = 256 * 1024 * 1024;

export interface NativeRemoteResult {
  readonly columns: readonly string[];
  readonly columnTypes: readonly DataType[];
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly columnValues?: readonly (readonly unknown[])[];
  readonly totals?: Readonly<Record<string, unknown>>;
  readonly totalValues?: readonly unknown[];
  readonly extremes?: { readonly min: Readonly<Record<string, unknown>>; readonly max: Readonly<Record<string, unknown>> };
  readonly extremeValues?: { readonly min: readonly unknown[]; readonly max: readonly unknown[] };
}

export async function queryNativeRemote(
  replica: RemoteReplica,
  sql: string,
  querySettings: readonly { readonly name: string; readonly value: string; readonly important?: boolean }[] = [],
  queryParameters: Readonly<Record<string, string>> = {},
  defaultDatabase = '',
): Promise<NativeRemoteResult> {
  const socket = await connectReplica(replica);
  const reader = new NativeSocketReader(socket);
  try {
    const revision = await handshake(socket, reader, replica, defaultDatabase);
    const query = encodeQueryPacket(sql, revision, randomUUID(), replica.user, querySettings, queryParameters);
    await writeSocket(socket, query);
    await writeSocket(socket, encodeEmptyDataPacket(revision));
    const columns: string[] = [];
    const columnTypes: DataType[] = [];
    const rows: Readonly<Record<string, unknown>>[] = [];
    const columnValues: (readonly unknown[])[] = [];
    let totals: Readonly<Record<string, unknown>> | undefined;
    let totalValues: readonly unknown[] | undefined;
    let extremes: NativeRemoteResult['extremes'];
    let extremeValues: NativeRemoteResult['extremeValues'];
    let sawData = false;
    for (;;) {
      const packet = Number(await readVarUInt(reader));
      if (packet === 5) break;
      if (packet === 1 || packet === 7 || packet === 8) {
        await readNativeString(reader);
        const block = await decodeNativeBlock(reader, revision);
        if (packet === 7) {
          if (block.rows.length > 1 || sawData && (
            block.columns.length !== columns.length ||
            block.columns.some((name, index) => name !== columns[index]) ||
            block.columnTypes.some((type, index) => type !== columnTypes[index])
          )) throw new Error('Remote Native query returned an inconsistent totals block');
          totals = block.rows[0];
          totalValues = block.columnValues?.[0];
        }
        if (packet === 8) {
          if (block.rows.length !== 2 || sawData && (
            block.columns.length !== columns.length ||
            block.columns.some((name, index) => name !== columns[index]) ||
            block.columnTypes.some((type, index) => type !== columnTypes[index])
          )) throw new Error('Remote Native query returned an inconsistent extremes block');
          extremes = { min: block.rows[0]!, max: block.rows[1]! };
          if (block.columnValues !== undefined) extremeValues = { min: block.columnValues[0]!, max: block.columnValues[1]! };
        }
        if (packet === 1 && (block.columns.length > 0 || block.rows.length > 0)) {
          if (!sawData) {
            columns.push(...block.columns);
            columnTypes.push(...block.columnTypes);
            sawData = true;
          } else if (
            block.columns.length !== columns.length ||
            block.columns.some((name, index) => name !== columns[index]) ||
            block.columnTypes.some((type, index) => type !== columnTypes[index])
          ) {
            throw new Error('Remote Native query returned inconsistent block schemas');
          }
          rows.push(...block.rows);
          if (block.columnValues !== undefined) columnValues.push(...block.columnValues);
        }
        continue;
      }
      if (packet === 2) throw await readNativeException(reader);
      if (packet === 3) {
        await skipProgress(reader, revision);
        continue;
      }
      if (packet === 6) {
        await skipProfileInfo(reader);
        continue;
      }
      if (await skipAuxiliaryPacket(packet, reader, revision)) continue;
      throw new Error(`Unsupported packet ${packet} from remote Native server ${replica.host}`);
    }
    return {
      columns, columnTypes, rows,
      ...(new Set(columns).size === columns.length ? {} : { columnValues }),
      ...(totals === undefined ? {} : { totals }),
      ...(totalValues === undefined ? {} : { totalValues }),
      ...(extremes === undefined ? {} : { extremes }),
      ...(extremeValues === undefined ? {} : { extremeValues }),
    };
  } finally {
    reader.close();
    socket.destroy();
  }
}

export async function nativeInsertSchemaRemote(
  replica: RemoteReplica,
  sql: string,
): Promise<{ readonly columns: readonly string[]; readonly columnTypes: readonly DataType[] }> {
  const socket = await connectReplica(replica);
  const reader = new NativeSocketReader(socket);
  try {
    const revision = await handshake(socket, reader, replica, '');
    await writeSocket(socket, encodeQueryPacket(sql, revision, randomUUID(), replica.user));
    await writeSocket(socket, encodeEmptyDataPacket(revision));
    const header = await receiveNativeInsertHeader(reader, replica, revision);
    await writeSocket(socket, encodeEmptyDataPacket(revision));
    await receiveNativeInsertCompletion(reader, replica, revision);
    return { columns: header.columns, columnTypes: header.columnTypes };
  } finally {
    reader.close();
    socket.destroy();
  }
}

export async function insertNativeRemote(
  replica: RemoteReplica,
  sql: string,
  columns: readonly string[],
  columnTypes: readonly DataType[],
  rows: readonly Readonly<Record<string, unknown>>[],
  querySettings: readonly { readonly name: string; readonly value: string; readonly important?: boolean }[] = [],
): Promise<void> {
  const socket = await connectReplica(replica);
  const reader = new NativeSocketReader(socket);
  try {
    const revision = await handshake(socket, reader, replica, '');
    await writeSocket(socket, encodeQueryPacket(sql, revision, randomUUID(), replica.user, querySettings));
    await writeSocket(socket, encodeEmptyDataPacket(revision));
    const insertHeader = await receiveNativeInsertHeader(reader, replica, revision);
    if (
      insertHeader.columns.length !== columns.length ||
      insertHeader.columns.some((column, index) => column !== columns[index]) ||
      insertHeader.columnTypes.length !== columnTypes.length ||
      insertHeader.columnTypes.some((type, index) => type !== columnTypes[index])
    ) {
      throw new Error(`Remote Native INSERT schema for ${replica.host} does not match the supplied block`);
    }

    await writeSocket(socket, Buffer.concat([
      encodeVarUInt(2),
      encodeNativeString(''),
      encodeNativeBlock({ columns, columnTypes, rows, kind: 'rows' }, {
        blockInfo: revision >= MIN_REVISION_WITH_NATIVE_BLOCK_INFO,
        protocolRevision: revision,
      }),
    ]));
    await writeSocket(socket, encodeEmptyDataPacket(revision));
    await receiveNativeInsertCompletion(reader, replica, revision);
  } finally {
    reader.close();
    socket.destroy();
  }
}

async function receiveNativeInsertHeader(
  reader: NativeSocketReader,
  replica: RemoteReplica,
  revision: number,
): Promise<DecodedNativeBlock> {
  for (;;) {
    const packet = Number(await readVarUInt(reader));
    if (packet === 2) throw await readNativeException(reader);
    if (packet === 5) throw new Error(`Remote Native server ${replica.host} ended before sending the INSERT schema`);
    if (packet === 3) {
      await skipProgress(reader, revision);
      continue;
    }
    if (packet === 6) {
      await skipProfileInfo(reader);
      continue;
    }
    if (await skipAuxiliaryPacket(packet, reader, revision)) continue;
    if (packet === 1) {
      await readNativeString(reader);
      return decodeNativeBlock(reader, revision);
    }
    throw new Error(`Unsupported packet ${packet} while preparing remote Native INSERT on ${replica.host}`);
  }
}

async function receiveNativeInsertCompletion(
  reader: NativeSocketReader,
  replica: RemoteReplica,
  revision: number,
): Promise<void> {
  for (;;) {
    const packet = Number(await readVarUInt(reader));
    if (packet === 5) return;
    if (packet === 2) throw await readNativeException(reader);
    if (packet === 1 || packet === 7 || packet === 8) {
      await readNativeString(reader);
      await decodeNativeBlock(reader, revision);
      continue;
    }
    if (packet === 3) {
      await skipProgress(reader, revision);
      continue;
    }
    if (packet === 6) {
      await skipProfileInfo(reader);
      continue;
    }
    if (await skipAuxiliaryPacket(packet, reader, revision)) continue;
    throw new Error(`Unsupported packet ${packet} from remote Native server ${replica.host}`);
  }
}

async function skipAuxiliaryPacket(packet: number, reader: NativeSocketReader, revision: number): Promise<boolean> {
  if (packet === 11) {
    await readNativeString(reader);
    await readNativeString(reader);
    return true;
  }
  if (packet === 10 || packet === 14) {
    await readNativeString(reader);
    await decodeNativeBlock(reader, revision);
    return true;
  }
  return false;
}

async function connectReplica(replica: RemoteReplica): Promise<Socket> {
  const socket = replica.secure
    ? connectTls({
        host: replica.host,
        port: replica.port,
        ...(isIP(replica.host) === 0 ? { servername: replica.host } : {}),
      })
    : connectTcp({ host: replica.host, port: replica.port });
  socket.setNoDelay(true);
  socket.setTimeout(30_000);
  try {
    await new Promise<void>((resolve, reject) => {
      const eventName = replica.secure ? 'secureConnect' : 'connect';
      const onConnect = () => {
        socket.off('error', onError);
        socket.off('timeout', onTimeout);
        resolve();
      };
      const onError = (error: Error) => {
        socket.off(eventName, onConnect);
        socket.off('timeout', onTimeout);
        reject(error);
      };
      const onTimeout = () => onError(new Error(`Timed out connecting to ${replica.host}:${replica.port}`));
      socket.once(eventName, onConnect);
      socket.once('error', onError);
      socket.once('timeout', onTimeout);
    });
    socket.setTimeout(0);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function handshake(
  socket: Socket,
  reader: NativeSocketReader,
  replica: RemoteReplica,
  database: string,
): Promise<number> {
  const hello = Buffer.concat([
    encodeVarUInt(0),
    encodeNativeString('clickhouse-typescript'),
    encodeVarUInt(25),
    encodeVarUInt(1),
    encodeVarUInt(CLIENT_PROTOCOL_REVISION),
    encodeNativeString(database),
    encodeNativeString(replica.user),
    encodeNativeString(replica.password),
  ]);
  await writeSocket(socket, hello);
  const packet = Number(await readVarUInt(reader));
  if (packet === 2) throw await readNativeException(reader);
  if (packet !== 0) throw new Error(`Expected remote Native Hello packet, received ${packet}`);
  await readNativeString(reader);
  await readVarUInt(reader);
  await readVarUInt(reader);
  const serverRevision = Number(await readVarUInt(reader));
  const revision = Math.min(CLIENT_PROTOCOL_REVISION, serverRevision);
  if (revision >= MIN_REVISION_WITH_SERVER_TIME_ZONE) await readNativeString(reader);
  if (revision >= MIN_REVISION_WITH_SERVER_DISPLAY_NAME) await readNativeString(reader);
  if (revision >= MIN_REVISION_WITH_VERSION_PATCH) await readVarUInt(reader);
  if (revision < MIN_REVISION_WITH_SETTINGS_SERIALIZED_AS_STRINGS) {
    throw new Error(`Remote Native server ${replica.host} does not support string query settings`);
  }
  if (revision >= MIN_PROTOCOL_VERSION_WITH_ADDENDUM) await writeSocket(socket, encodeNativeString(''));
  return revision;
}

function encodeQueryPacket(
  sql: string,
  revision: number,
  queryId: string,
  user: string,
  querySettings: readonly { readonly name: string; readonly value: string; readonly important?: boolean }[] = [],
  queryParameters: Readonly<Record<string, string>> = {},
): Buffer {
  const chunks = [encodeVarUInt(1), encodeNativeString(queryId)];
  if (revision >= MIN_REVISION_WITH_CLIENT_INFO) {
    chunks.push(
      Buffer.from([1]),
      encodeNativeString(user),
      encodeNativeString(queryId),
      encodeNativeString(''),
    );
    if (revision >= 54_449) chunks.push(Buffer.alloc(8));
    chunks.push(
      Buffer.from([1]),
      encodeNativeString(process.env.USER ?? 'clickhouse-typescript'),
      encodeNativeString(hostname()),
      encodeNativeString('clickhouse-typescript'),
      encodeVarUInt(25),
      encodeVarUInt(1),
      encodeVarUInt(revision),
    );
    if (revision >= MIN_REVISION_WITH_QUOTA_KEY_IN_CLIENT_INFO) chunks.push(encodeNativeString(''));
    if (revision >= MIN_PROTOCOL_VERSION_WITH_DISTRIBUTED_DEPTH) chunks.push(encodeVarUInt(0));
    if (revision >= MIN_REVISION_WITH_VERSION_PATCH) chunks.push(encodeVarUInt(0));
    if (revision >= MIN_PROTOCOL_VERSION_WITH_OPENTELEMETRY) chunks.push(Buffer.from([0]));
    if (revision >= 54_453) chunks.push(encodeVarUInt(0), encodeVarUInt(0), encodeVarUInt(0));
  }
  for (const setting of querySettings) {
    chunks.push(
      encodeNativeString(setting.name),
      encodeVarUInt(setting.important === true ? 1 : 0),
      encodeNativeString(setting.value),
    );
  }
  chunks.push(encodeNativeString(''));
  if (revision >= MIN_REVISION_WITH_INTERSERVER_SECRET) chunks.push(encodeNativeString(''));
  chunks.push(encodeVarUInt(2), encodeVarUInt(0), encodeNativeString(sql));
  const parameters = Object.entries(queryParameters);
  if (revision < MIN_PROTOCOL_VERSION_WITH_PARAMETERS && parameters.length > 0) {
    throw new Error('Remote Native server does not support query parameters');
  }
  if (revision >= MIN_PROTOCOL_VERSION_WITH_PARAMETERS) {
    for (const [name, value] of parameters) {
      if (name === '') throw new Error('Native query parameter names cannot be empty');
      chunks.push(encodeNativeString(name), encodeVarUInt(2), encodeNativeString(quoteNativeQueryParameter(value)));
    }
    chunks.push(encodeNativeString(''));
  }
  return Buffer.concat(chunks);
}

function encodeEmptyDataPacket(revision: number): Buffer {
  return Buffer.concat([
    encodeVarUInt(2),
    encodeNativeString(''),
    encodeNativeBlock({ columns: [], rows: [], kind: 'rows' }, {
      blockInfo: revision >= MIN_REVISION_WITH_NATIVE_BLOCK_INFO,
    }),
  ]);
}

/** The error of a remote server with its own code, so that it stays the same error for the client of this server. */
async function readNativeException(reader: NativeSocketReader): Promise<ClickHouseError> {
  const code = (await reader.readBytes(4)).readInt32LE(0);
  const name = await readNativeString(reader);
  const message = await readNativeString(reader);
  await readNativeString(reader);
  const nested = (await reader.readBytes(1)).readUInt8(0);
  const cause = nested === 0 ? '' : `\nCaused by ${await readNativeExceptionBody(reader)}`;
  const errorName = errorNameOfCode(code);
  const text = message.replace(/^DB::Exception: /, '') + cause;
  return errorName === undefined ? new ClickHouseError('UNKNOWN_EXCEPTION', `${name} (${code}): ${text}`) : new ClickHouseError(errorName, text);
}

async function readNativeExceptionBody(reader: NativeSocketReader): Promise<string> {
  const code = (await reader.readBytes(4)).readInt32LE(0);
  const name = await readNativeString(reader);
  const message = await readNativeString(reader);
  const stack = await readNativeString(reader);
  const nested = (await reader.readBytes(1)).readUInt8(0);
  const details = stack === '' ? message : `${message}\n${stack}`;
  return nested === 0
    ? `${name} (${code}): ${details}`
    : `${name} (${code}): ${details}; ${await readNativeExceptionBody(reader)}`;
}

async function skipProgress(reader: NativeSocketReader, revision: number): Promise<void> {
  await readVarUInt(reader);
  await readVarUInt(reader);
  await readVarUInt(reader);
  if (revision >= 54_463) await readVarUInt(reader);
  if (revision >= MIN_REVISION_WITH_CLIENT_WRITE_INFO) {
    await readVarUInt(reader);
    await readVarUInt(reader);
  }
  if (revision >= 54_460) await readVarUInt(reader);
}

async function skipProfileInfo(reader: NativeSocketReader): Promise<void> {
  await readVarUInt(reader);
  await readVarUInt(reader);
  await readVarUInt(reader);
  await reader.readBytes(1);
  await readVarUInt(reader);
  await reader.readBytes(1);
}

async function writeSocket(socket: Socket, data: Buffer): Promise<void> {
  if (socket.destroyed) throw new Error('Remote Native connection is closed');
  await new Promise<void>((resolve, reject) => {
    socket.write(data, (error) => error == null ? resolve() : reject(error));
  });
}

class NativeSocketReader implements NativeBlockReader {
  private readonly iterator: AsyncIterator<Buffer | string>;
  private buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private closed = false;

  constructor(socket: Socket) {
    this.iterator = socket[Symbol.asyncIterator]();
  }

  peekBytes(): Buffer { return this.buffered; }

  async readBytes(length: number): Promise<Buffer> {
    if (this.closed) throw new Error('Remote Native connection reader is closed');
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_NATIVE_MESSAGE_BYTES) {
      throw new Error(`Invalid remote Native read length ${length}`);
    }
    while (this.buffered.byteLength < length) {
      const next = await this.iterator.next();
      if (next.done) throw new Error('Remote Native server disconnected');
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
