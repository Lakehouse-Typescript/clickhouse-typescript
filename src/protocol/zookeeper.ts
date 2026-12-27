import { createConnection, type Socket } from 'node:net';
import { ClickHouseError } from '../error-definitions.js';

export interface ZooKeeperEndpoint {
  readonly host: string;
  readonly port: number;
}

export interface ZooKeeperClientOptions {
  readonly sessionTimeoutMs?: number;
  /** How long an operation waits for a connection. */
  readonly connectTimeoutMs?: number;
  readonly username?: string;
  readonly password?: string;
}

export interface ZooKeeperStat {
  readonly createdTransaction: bigint;
  readonly modifiedTransaction: bigint;
  /** Unix time in milliseconds. */
  readonly createdAt: number;
  readonly modifiedAt: number;
  readonly version: number;
  readonly childrenVersion: number;
  readonly aclVersion: number;
  /** The session of an ephemeral node, otherwise 0. */
  readonly ephemeralOwner: bigint;
  readonly dataLength: number;
  readonly childrenCount: number;
}

export interface ZooKeeperNodeData {
  readonly data: Buffer;
  readonly stat: ZooKeeperStat;
}

export type ZooKeeperTransactionOperation =
  | { readonly kind: 'create'; readonly path: string; readonly data?: Buffer; readonly mode?: 'persistent' | 'ephemeral' | 'persistentSequential' | 'ephemeralSequential' }
  | { readonly kind: 'setData'; readonly path: string; readonly data: Buffer; readonly version?: number }
  | { readonly kind: 'check'; readonly path: string; readonly version?: number }
  | { readonly kind: 'delete'; readonly path: string; readonly version?: number };

/** The result of one operation of a transaction: the path of a created node, or the state of a changed one. */
export interface ZooKeeperTransactionResult {
  readonly path?: string;
  readonly stat?: ZooKeeperStat;
}

const ERROR_NAMES = {
  [-1]: 'System error', [-2]: 'Run time inconsistency', [-3]: 'Data inconsistency', [-4]: 'Connection loss',
  [-5]: 'Marshalling error', [-6]: 'Unimplemented', [-7]: 'Operation timeout', [-8]: 'Bad arguments',
  [-100]: 'API error', [-101]: 'No node', [-102]: 'Not authenticated', [-103]: 'Bad version',
  [-108]: 'Ephemeral nodes may not have children', [-110]: 'Node exists', [-111]: 'Not empty',
  [-112]: 'Session expired', [-113]: 'Invalid callback', [-114]: 'Invalid ACL', [-115]: 'Authentication failed',
  [-116]: 'ZooKeeper is closing', [-118]: 'Session moved to another server, so operation is ignored',
} as Readonly<Record<number, string>>;

export const ZOOKEEPER_CONNECTION_LOSS = -4;
export const ZOOKEEPER_NO_NODE = -101;
export const ZOOKEEPER_BAD_VERSION = -103;
export const ZOOKEEPER_NODE_EXISTS = -110;
export const ZOOKEEPER_NOT_EMPTY = -111;
export const ZOOKEEPER_SESSION_EXPIRED = -112;
const RUNTIME_INCONSISTENCY = -2;
const OPERATION_TIMEOUT = -7;
const AUTHENTICATION_FAILED = -115;

export class ZooKeeperError extends ClickHouseError {
  constructor(
    /** The number that ZooKeeper uses. `code` is the one of ClickHouse for all errors of Keeper. */
    readonly keeperCode: number,
    readonly path?: string,
    message = `Coordination error: ${ERROR_NAMES[keeperCode] ?? `error ${keeperCode}`}${path === undefined ? '' : `, path ${path}`}`,
  ) {
    super('KEEPER_EXCEPTION', message);
    this.name = 'ZooKeeperError';
  }
}

/** Whether an operation got no answer, so that it is not known if it took place. */
function hasLostAnswer(error: unknown): boolean {
  const code = zookeeperErrorCode(error);
  return code === ZOOKEEPER_CONNECTION_LOSS || code === ZOOKEEPER_SESSION_EXPIRED;
}

/** Whether an operation failed since there is no connection. */
export function isConnectionError(error: unknown): boolean {
  return hasLostAnswer(error) || zookeeperErrorCode(error) === OPERATION_TIMEOUT;
}

const OPERATION = {
  create: 1, delete: 2, exists: 3, getData: 4, setData: 5, getChildren: 8, ping: 11, check: 13, multi: 14, auth: 100, close: -11,
} as const;
const NOTIFICATION_ID = -1;
const PING_ID = -2;
const AUTHENTICATION_ID = -4;
const CREATE_FLAGS = { persistent: 0, ephemeral: 1, persistentSequential: 2, ephemeralSequential: 3 } as const;
const PASSWORD_BYTES = 16;
const MAX_FRAME_BYTES = 64 * 2 ** 20;
const FIRST_RETRY_MS = 50;
const LAST_RETRY_MS = 1_000;
const MAX_CONNECT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 2_000;
const DELETE_BATCH = 100;
/** A read that lost its connection is repeated so many times. */
const READ_ATTEMPTS = 4;

class FrameWriter {
  private readonly parts: Buffer[] = [];

  int(value: number): this {
    const part = Buffer.allocUnsafe(4);
    part.writeInt32BE(value);
    this.parts.push(part);
    return this;
  }

  long(value: bigint): this {
    const part = Buffer.allocUnsafe(8);
    part.writeBigInt64BE(value);
    this.parts.push(part);
    return this;
  }

  bool(value: boolean): this {
    this.parts.push(Buffer.of(value ? 1 : 0));
    return this;
  }

  buffer(value: Buffer): this {
    this.int(value.length);
    this.parts.push(value);
    return this;
  }

  string(value: string): this {
    return this.buffer(Buffer.from(value, 'utf8'));
  }

  frame(request?: { id: number; type: number }): Buffer {
    const header = Buffer.allocUnsafe(request === undefined ? 4 : 12);
    const length = this.parts.reduce((sum, part) => sum + part.length, header.length);
    header.writeInt32BE(length - 4);
    if (request !== undefined) {
      header.writeInt32BE(request.id, 4);
      header.writeInt32BE(request.type, 8);
    }
    return Buffer.concat([header, ...this.parts], length);
  }
}

class FrameReader {
  private position = 0;

  constructor(private readonly data: Buffer) {}

  get isAtEnd(): boolean {
    return this.position >= this.data.length;
  }

  int(): number {
    const value = this.data.readInt32BE(this.position);
    this.position += 4;
    return value;
  }

  long(): bigint {
    const value = this.data.readBigInt64BE(this.position);
    this.position += 8;
    return value;
  }

  bool(): boolean {
    const value = this.data.readUInt8(this.position);
    this.position += 1;
    return value !== 0;
  }

  buffer(): Buffer {
    const length = this.int();
    if (length <= 0) return Buffer.alloc(0);
    if (this.position + length > this.data.length) throw new Error('ZooKeeper sent an incomplete answer');
    const value = Buffer.from(this.data.subarray(this.position, this.position + length));
    this.position += length;
    return value;
  }

  string(): string {
    return this.buffer().toString('utf8');
  }

  strings(): string[] {
    const count = Math.max(0, this.int());
    return Array.from({ length: count }, () => this.string());
  }

  stat(): ZooKeeperStat {
    const [createdTransaction, modifiedTransaction, createdAt, modifiedAt] = [this.long(), this.long(), this.long(), this.long()];
    const [version, childrenVersion, aclVersion] = [this.int(), this.int(), this.int()];
    const ephemeralOwner = this.long();
    const [dataLength, childrenCount] = [this.int(), this.int()];
    // The last change of the children is not used.
    this.long();
    return {
      createdTransaction, modifiedTransaction, createdAt: Number(createdAt), modifiedAt: Number(modifiedAt), version, childrenVersion,
      aclVersion, ephemeralOwner, dataLength, childrenCount,
    };
  }
}

function writeCreate(writer: FrameWriter, path: string, data: Buffer, flags: number): FrameWriter {
  // Everybody may do everything, as ClickHouse has it without credentials.
  return writer.string(path).buffer(data).int(1).int(31).string('world').string('anyone').int(flags);
}

function writeOperation(writer: FrameWriter, operation: ZooKeeperTransactionOperation): void {
  switch (operation.kind) {
    case 'create':
      writeCreate(writer, operation.path, operation.data ?? Buffer.alloc(0), CREATE_FLAGS[operation.mode ?? 'persistent']);
      break;
    case 'setData': writer.string(operation.path).buffer(operation.data).int(operation.version ?? -1); break;
    case 'check':
    case 'delete': writer.string(operation.path).int(operation.version ?? -1); break;
  }
}

function readTransaction(reader: FrameReader, operations: readonly ZooKeeperTransactionOperation[]): ZooKeeperTransactionResult[] {
  const results: ZooKeeperTransactionResult[] = [];
  let failure: ZooKeeperError | undefined;
  while (!reader.isAtEnd) {
    const type = reader.int();
    if (reader.bool()) break;
    reader.int();
    if (type === -1) {
      // The operations around the one that failed only say that they were not done.
      const code = reader.int();
      if (code !== 0 && (failure === undefined || failure.keeperCode === RUNTIME_INCONSISTENCY)) {
        failure = new ZooKeeperError(code, operations[results.length]?.path);
      }
      results.push({});
    } else if (type === OPERATION.create) results.push({ path: reader.string() });
    else if (type === OPERATION.setData) results.push({ stat: reader.stat() });
    else results.push({});
  }
  if (failure !== undefined) throw failure;
  return results;
}

interface Session {
  readonly id: bigint;
  readonly password: Buffer;
}

interface PendingRequest {
  readonly id: number;
  readonly path: string | undefined;
  readonly resolve: (reader: FrameReader) => void;
  readonly reject: (error: Error) => void;
}

interface Connection {
  readonly socket: Socket;
  readonly pending: PendingRequest[];
  isReady: boolean;
  lastReceived: number;
  lastSent: number;
  timeoutMs: number;
}

const NO_SESSION: Session = { id: 0n, password: Buffer.alloc(PASSWORD_BYTES) };

/**
 * A client for ZooKeeper and ClickHouse Keeper. It connects again by itself. When its session has expired it begins a new
 * one, and tells `onSession`: ephemeral nodes of the old session are gone.
 */
export class ZooKeeperClient {
  private readonly endpoints: readonly ZooKeeperEndpoint[];
  private readonly sessionTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly credentials: Buffer | undefined;
  private connection: Connection | undefined;
  private session = NO_SESSION;
  private hadSession = false;
  private isExpired = false;
  private lastTransaction = 0n;
  private nextId = 1;
  private nextEndpoint = 0;
  private failures = 0;
  private closed = false;
  private isFatal: Error | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private readonly connectWaiters = new Set<(error?: Error) => void>();
  private readonly childWatchers = new Map<string, Set<() => void>>();
  private readonly sessionListeners = new Set<(isNew: boolean) => void>();

  constructor(endpoints: readonly ZooKeeperEndpoint[], options: ZooKeeperClientOptions = {}) {
    if (endpoints.length === 0) throw new Error('At least one ZooKeeper endpoint is required');
    for (const endpoint of endpoints) {
      if (endpoint.host.trim() === '' || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65_535) {
        throw new Error('ZooKeeper endpoint host and port are invalid');
      }
    }
    this.endpoints = endpoints;
    this.sessionTimeoutMs = options.sessionTimeoutMs ?? 30_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 30_000;
    this.credentials = options.username === undefined || options.password === undefined ? undefined :
      Buffer.from(`${options.username}:${options.password}`, 'utf8');
  }

  /** Calls `listener` whenever the client is connected again, with true if it needed a new session. */
  onSession(listener: (isNew: boolean) => void): void {
    this.sessionListeners.add(listener);
  }

  get isConnected(): boolean {
    return !this.closed && this.connection?.isReady === true;
  }

  /** The owner of the ephemeral nodes that this client creates. */
  get sessionId(): bigint {
    return this.session.id;
  }

  async connect(timeoutMs = this.connectTimeoutMs): Promise<void> {
    if (this.closed) throw new ClickHouseError('ABORTED', 'ZooKeeper client is closed');
    if (this.isFatal !== undefined) throw this.isFatal;
    if (this.connection?.isReady) return;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error): void => {
        clearTimeout(timer);
        this.connectWaiters.delete(finish);
        if (error === undefined) resolve();
        else reject(error);
      };
      const nodes = this.endpoints.map(({ host, port }) => `${host}:${port}`).join(', ');
      const timer = setTimeout(() => finish(new ZooKeeperError(OPERATION_TIMEOUT, undefined,
        `All connection tries failed while connecting to ZooKeeper. nodes: ${nodes}`)), timeoutMs);
      this.connectWaiters.add(finish);
      if (this.connection === undefined && this.reconnectTimer === undefined) this.open();
    });
  }

  /** Calls `close()` at the end of a `using` scope. */
  [Symbol.dispose](): void {
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.childWatchers.clear();
    this.sessionListeners.clear();
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeat);
    const error = new ClickHouseError('ABORTED', 'ZooKeeper client is closed');
    for (const finish of [...this.connectWaiters]) finish(error);
    const { connection } = this;
    if (connection === undefined) return;
    if (!connection.isReady) {
      connection.socket.destroy();
      return;
    }
    for (const request of connection.pending.splice(0)) request.reject(error);
    // The server ends the session and with it the ephemeral nodes. Then it closes the connection.
    const timer = setTimeout(() => connection.socket.destroy(), CLOSE_TIMEOUT_MS);
    connection.socket.once('close', () => clearTimeout(timer));
    connection.socket.write(new FrameWriter().int(this.nextId).int(OPERATION.close).frame());
  }

  async ensurePath(path: string): Promise<void> {
    this.validatePath(path);
    if (await this.exists(path) !== undefined) return;
    const names = path.slice(1).split('/');
    for (let count = 1; count <= names.length; count += 1) await this.createPersistent('/' + names.slice(0, count).join('/'));
  }

  async createPersistent(path: string, data: Buffer = Buffer.alloc(0)): Promise<string> {
    for (;;) {
      try {
        return await this.create(path, data, 'persistent');
      } catch (error) {
        if (zookeeperErrorCode(error) === ZOOKEEPER_NODE_EXISTS) return path;
        if (!hasLostAnswer(error)) throw error;
      }
    }
  }

  createSequential(pathPrefix: string, data: Buffer = Buffer.alloc(0)): Promise<string> {
    return this.create(pathPrefix, data, 'persistentSequential');
  }

  createEphemeralSequential(pathPrefix: string, data: Buffer = Buffer.alloc(0)): Promise<string> {
    return this.create(pathPrefix, data, 'ephemeralSequential');
  }

  /** Reserves `count` numbers and returns the first one. */
  async incrementCounter(path: string, initialValue = 0, count = 1): Promise<number> {
    this.validatePath(path);
    if (!Number.isSafeInteger(initialValue) || initialValue < 0) {
      throw new Error('ZooKeeper counter initial value must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('ZooKeeper counter step must be a positive safe integer');
    while (true) {
      let node: ZooKeeperNodeData;
      try {
        node = await this.getData(path);
      } catch (error) {
        if (zookeeperErrorCode(error) !== ZOOKEEPER_NO_NODE) throw error;
        await this.createPersistent(path, Buffer.from(String(initialValue), 'utf8'));
        continue;
      }
      const valueText = node.data.toString('utf8');
      if (!/^\d+$/.test(valueText)) throw new Error(`ZooKeeper counter at ${path} has invalid data`);
      const value = Number(valueText);
      const nextValue = value + count;
      if (!Number.isSafeInteger(value) || !Number.isSafeInteger(nextValue)) {
        throw new Error(`ZooKeeper counter at ${path} exceeded the safe integer range`);
      }
      try {
        await this.setData(path, Buffer.from(String(nextValue), 'utf8'), node.stat.version);
        return value;
      } catch (error) {
        // Without an answer the numbers may be taken. Then others are reserved.
        const code = zookeeperErrorCode(error);
        if (code !== ZOOKEEPER_BAD_VERSION && !hasLostAnswer(error)) throw error;
      }
    }
  }

  createEphemeral(path: string, data: Buffer = Buffer.alloc(0)): Promise<string> {
    return this.create(path, data, 'ephemeral');
  }

  async tryCreateEphemeral(path: string, data: Buffer = Buffer.alloc(0)): Promise<boolean> {
    try {
      await this.create(path, data, 'ephemeral');
      return true;
    } catch (error) {
      if (zookeeperErrorCode(error) === ZOOKEEPER_NODE_EXISTS) return false;
      throw error;
    }
  }

  async exists(path: string): Promise<ZooKeeperStat | undefined> {
    this.validatePath(path);
    try {
      return await this.read(OPERATION.exists, path, new FrameWriter().string(path).bool(false), (reader) => reader.stat());
    } catch (error) {
      if (zookeeperErrorCode(error) === ZOOKEEPER_NO_NODE) return undefined;
      throw error;
    }
  }

  async getData(path: string): Promise<ZooKeeperNodeData> {
    this.validatePath(path);
    return this.read(OPERATION.getData, path, new FrameWriter().string(path).bool(false),
      (reader) => ({ data: reader.buffer(), stat: reader.stat() }));
  }

  async setData(path: string, data: Buffer, version = -1): Promise<ZooKeeperStat> {
    this.validatePath(path);
    return this.request(OPERATION.setData, path, new FrameWriter().string(path).buffer(data).int(version), (reader) => reader.stat());
  }

  /** `watcher` is called once: when the children change, the node is deleted or the connection is lost. */
  async getChildren(path: string, watcher?: () => void): Promise<readonly string[]> {
    this.validatePath(path);
    return this.read(OPERATION.getChildren, path, new FrameWriter().string(path).bool(watcher !== undefined), (reader) => {
      const children = reader.strings();
      // Register on a successful reply before processing any following notification in the same packet.
      if (watcher !== undefined) {
        let watchers = this.childWatchers.get(path);
        if (watchers === undefined) this.childWatchers.set(path, watchers = new Set());
        watchers.add(watcher);
      }
      return children;
    });
  }

  async delete(path: string, version = -1): Promise<void> {
    this.validatePath(path);
    await this.request(OPERATION.delete, path, new FrameWriter().string(path).int(version), () => undefined);
  }

  /** Deletes a node with everything below it. */
  async deleteTree(path: string): Promise<void> {
    for (;;) {
      try {
        const children = (await this.getChildren(path)).map((name) => `${path}/${name}`);
        for (let first = 0; first < children.length; first += DELETE_BATCH) await this.deleteNodes(children.slice(first, first + DELETE_BATCH));
        await this.delete(path);
        return;
      } catch (error) {
        const code = zookeeperErrorCode(error);
        if (code === ZOOKEEPER_NO_NODE) return;
        // A new child can appear in between.
        if (code !== ZOOKEEPER_NOT_EMPTY && !hasLostAnswer(error)) throw error;
      }
    }
  }

  private async deleteNodes(paths: readonly string[]): Promise<void> {
    try {
      await this.transaction(paths.map((path) => ({ kind: 'delete', path })));
    } catch (error) {
      const code = zookeeperErrorCode(error);
      if (code !== ZOOKEEPER_NO_NODE && code !== ZOOKEEPER_NOT_EMPTY) throw error;
      await Promise.all(paths.map((path) => this.deleteTree(path)));
    }
  }

  async transaction(operations: readonly ZooKeeperTransactionOperation[]): Promise<readonly ZooKeeperTransactionResult[]> {
    for (const operation of operations) {
      this.validatePath(operation.path);
      if (operation.kind === 'setData' && !Buffer.isBuffer(operation.data)) {
        throw new Error(`ZooKeeper transaction setData requires a Buffer for ${operation.path}`);
      }
      if ('version' in operation && operation.version !== undefined &&
          (!Number.isSafeInteger(operation.version) || operation.version < -1)) {
        throw new Error(`ZooKeeper transaction version is invalid for ${operation.path}`);
      }
    }
    if (operations.length === 0) return [];
    const writer = new FrameWriter();
    for (const operation of operations) {
      writer.int(OPERATION[operation.kind]).bool(false).int(-1);
      writeOperation(writer, operation);
    }
    writer.int(-1).bool(true).int(-1);
    return this.request(OPERATION.multi, undefined, writer, (reader) => readTransaction(reader, operations));
  }

  private create(path: string, data: Buffer, mode: keyof typeof CREATE_FLAGS): Promise<string> {
    this.validatePath(path);
    return this.request(OPERATION.create, path, writeCreate(new FrameWriter(), path, data, CREATE_FLAGS[mode]), (reader) => reader.string());
  }

  private async read<T>(type: number, path: string, payload: FrameWriter, parse: (reader: FrameReader) => T): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.request(type, path, payload, parse);
      } catch (error) {
        if (!hasLostAnswer(error) || attempt >= READ_ATTEMPTS) throw error;
      }
    }
  }

  private async request<T>(type: number, path: string | undefined, payload: FrameWriter, parse: (reader: FrameReader) => T): Promise<T> {
    await this.connect();
    if (this.closed) throw new ClickHouseError('ABORTED', 'ZooKeeper client is closed');
    const { connection } = this;
    if (connection === undefined || !connection.isReady) throw new ZooKeeperError(ZOOKEEPER_CONNECTION_LOSS, path);
    const id = this.nextId;
    this.nextId = id === 0x7fff_ffff ? 1 : id + 1;
    const frame = payload.frame({ id, type });
    return new Promise<T>((resolve, reject) => {
      connection.pending.push({
        id, path, reject,
        resolve(reader) {
          try { resolve(parse(reader)); }
          catch (error) { reject(error); }
        },
      });
      connection.lastSent = Date.now();
      connection.socket.write(frame);
    });
  }

  private open(): void {
    this.reconnectTimer = undefined;
    if (this.closed) return;
    const endpoint = this.endpoints[this.nextEndpoint % this.endpoints.length]!;
    this.nextEndpoint += 1;
    const socket = createConnection({ host: endpoint.host, port: endpoint.port });
    socket.setNoDelay(true);
    const connection: Connection = {
      socket, pending: [], isReady: false, lastReceived: Date.now(), lastSent: Date.now(), timeoutMs: this.sessionTimeoutMs,
    };
    this.connection = connection;
    const connectTimer = setTimeout(() => socket.destroy(),
      Math.min(MAX_CONNECT_MS, Math.max(1_000, Math.floor(this.sessionTimeoutMs / this.endpoints.length))));
    let chunks: Buffer[] = [];
    let size = 0;
    let needed = 4;
    socket.once('connect', () => {
      socket.write(new FrameWriter().int(0).long(this.lastTransaction).int(this.sessionTimeoutMs)
        .long(this.session.id).buffer(this.session.password).frame());
    });
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      connection.lastReceived = Date.now();
      if (size < needed) return;
      let data = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
      try {
        needed = 4;
        while (data.length >= 4) {
          const length = data.readInt32BE(0);
          if (length < 0 || length > MAX_FRAME_BYTES) throw new Error(`Invalid ZooKeeper frame of ${length} bytes`);
          if (data.length < length + 4) {
            needed = length + 4;
            break;
          }
          const reader = new FrameReader(data.subarray(4, length + 4));
          data = data.subarray(length + 4);
          if (connection.isReady) this.receive(connection, reader);
          else {
            clearTimeout(connectTimer);
            this.beginSession(connection, reader);
          }
        }
      } catch {
        // The connection is unusable after an answer that makes no sense.
        socket.destroy();
      }
      chunks = data.length === 0 ? [] : [data];
      size = data.length;
    });
    // 'close' follows.
    socket.on('error', () => undefined);
    socket.once('close', () => {
      clearTimeout(connectTimer);
      this.lose(connection);
    });
  }

  private beginSession(connection: Connection, reader: FrameReader): void {
    reader.int();
    const timeoutMs = reader.int();
    const id = reader.long();
    const password = reader.buffer();
    if (timeoutMs <= 0) {
      // The server does not know the session any more.
      this.session = NO_SESSION;
      this.lastTransaction = 0n;
      this.isExpired = true;
      this.failures = 0;
      connection.socket.destroy();
      return;
    }
    this.session = { id, password };
    connection.timeoutMs = timeoutMs;
    connection.isReady = true;
    this.failures = 0;
    if (this.credentials !== undefined) {
      connection.socket.write(new FrameWriter().int(AUTHENTICATION_ID).int(OPERATION.auth).int(0).string('digest').buffer(this.credentials).frame());
    }
    clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => this.beat(connection), Math.max(100, Math.floor(timeoutMs / 6)));
    this.heartbeat.unref();
    const isAgain = this.hadSession;
    const isNew = this.isExpired;
    this.hadSession = true;
    this.isExpired = false;
    for (const finish of [...this.connectWaiters]) finish();
    if (isAgain) for (const listener of this.sessionListeners) listener(isNew);
  }

  /** Keeps the session alive, and finds a server that does not answer any more. */
  private beat(connection: Connection): void {
    if (this.connection !== connection) return;
    const now = Date.now();
    if (now - connection.lastReceived > connection.timeoutMs * 2 / 3) connection.socket.destroy();
    else if (now - connection.lastSent >= connection.timeoutMs / 4 || now - connection.lastReceived >= connection.timeoutMs / 4) {
      connection.lastSent = now;
      connection.socket.write(new FrameWriter().int(PING_ID).int(OPERATION.ping).frame());
    }
  }

  private receive(connection: Connection, reader: FrameReader): void {
    const id = reader.int();
    const transaction = reader.long();
    const code = reader.int();
    if (transaction > 0n) this.lastTransaction = transaction;
    if (id === PING_ID) return;
    if (id === AUTHENTICATION_ID) {
      if (code !== 0) this.fail(connection, new ZooKeeperError(AUTHENTICATION_FAILED));
      return;
    }
    if (id === NOTIFICATION_ID) {
      reader.int();
      reader.int();
      this.notify(reader.string());
      return;
    }
    if (this.closed) return;
    const request = connection.pending.shift();
    if (request === undefined || request.id !== id) {
      if (request !== undefined) connection.pending.unshift(request);
      throw new Error('ZooKeeper answered out of order');
    }
    if (code === 0) request.resolve(reader);
    else request.reject(new ZooKeeperError(code, request.path));
  }

  private notify(path: string): void {
    const watchers = this.childWatchers.get(path);
    if (watchers === undefined) return;
    this.childWatchers.delete(path);
    for (const watcher of watchers) watcher();
  }

  /** Credentials that are refused will be refused again. */
  private fail(connection: Connection, error: Error): void {
    this.isFatal = error;
    connection.socket.destroy();
  }

  private lose(connection: Connection): void {
    if (this.connection !== connection) return;
    this.connection = undefined;
    clearInterval(this.heartbeat);
    const code = this.isExpired ? ZOOKEEPER_SESSION_EXPIRED : ZOOKEEPER_CONNECTION_LOSS;
    for (const request of connection.pending.splice(0)) request.reject(this.isFatal ?? new ZooKeeperError(code, request.path));
    if (this.closed) return;
    if (this.isFatal !== undefined) {
      for (const finish of [...this.connectWaiters]) finish(this.isFatal);
      return;
    }
    const delay = this.failures === 0 ? 0 : Math.min(FIRST_RETRY_MS * 2 ** (this.failures - 1), LAST_RETRY_MS) * (0.5 + Math.random() / 2);
    this.failures += 1;
    this.reconnectTimer = setTimeout(() => this.open(), delay);
    // Changes in the meantime are not reported. So everybody who waits for one looks again.
    for (const path of [...this.childWatchers.keys()]) this.notify(path);
  }

  private validatePath(path: string): void {
    if (path === '/' || !path.startsWith('/') || path.endsWith('/') || path.includes('//') || path.includes('\u0000')) {
      throw new Error(`Invalid ZooKeeper path ${path}`);
    }
  }
}

export function zookeeperErrorCode(error: unknown): number | undefined {
  return error instanceof ZooKeeperError ? error.keeperCode : undefined;
}
