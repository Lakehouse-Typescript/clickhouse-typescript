import * as zookeeper from 'node-zookeeper-client';
import type { Client, Event, Stat } from 'node-zookeeper-client';

export interface ZooKeeperEndpoint {
  readonly host: string;
  readonly port: number;
}

export interface ZooKeeperClientOptions {
  readonly sessionTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly username?: string;
  readonly password?: string;
}

export interface ZooKeeperNodeData {
  readonly data: Buffer;
  readonly stat: Stat;
}

export type ZooKeeperTransactionOperation =
  | { readonly kind: 'create'; readonly path: string; readonly data?: Buffer; readonly mode?: 'persistent' | 'ephemeral' | 'persistentSequential' | 'ephemeralSequential' }
  | { readonly kind: 'setData'; readonly path: string; readonly data: Buffer; readonly version?: number }
  | { readonly kind: 'check'; readonly path: string; readonly version?: number }
  | { readonly kind: 'delete'; readonly path: string; readonly version?: number };

export class ZooKeeperClient {
  private readonly client: Client;
  private readonly connectTimeoutMs: number;
  private connected: Promise<void> | undefined;
  private closed = false;
  private connectionStarted = false;
  private cancelConnection: (() => void) | undefined;

  constructor(endpoints: readonly ZooKeeperEndpoint[], options: ZooKeeperClientOptions = {}) {
    if (endpoints.length === 0) throw new Error('At least one ZooKeeper endpoint is required');
    for (const endpoint of endpoints) {
      if (endpoint.host.trim() === '' || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65_535) {
        throw new Error('ZooKeeper endpoint host and port are invalid');
      }
    }
    const connectionString = endpoints.map((endpoint) => `${endpoint.host}:${endpoint.port}`).join(',');
    this.client = zookeeper.createClient(connectionString, {
      sessionTimeout: options.sessionTimeoutMs ?? 30_000,
      spinDelay: 500,
      retries: 3,
    });
    this.connectTimeoutMs = options.connectTimeoutMs ?? 30_000;
    if (options.username !== undefined && options.password !== undefined) {
      this.client.addAuthInfo('digest', Buffer.from(`${options.username}:${options.password}`, 'utf8'));
    }
    this.client.once('expired', () => {
      this.connected = undefined;
    });
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('ZooKeeper client is closed');
    if (this.connected !== undefined) return this.connected;
    this.connected = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => finish(new Error('Timed out connecting to ZooKeeper')), this.connectTimeoutMs);
      const onConnected = () => finish();
      const onFailure = (state: string) => finish(new Error(`ZooKeeper connection entered ${state}`));
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.cancelConnection = undefined;
        clearTimeout(timeout);
        this.client.off('connected', onConnected);
        this.client.off('authenticationFailed', onAuthenticationFailed);
        this.client.off('expired', onExpired);
        if (error === undefined) resolve();
        else reject(error);
      };
      const onAuthenticationFailed = () => onFailure('authenticationFailed');
      const onExpired = () => onFailure('expired');
      this.client.once('connected', onConnected);
      this.client.once('authenticationFailed', onAuthenticationFailed);
      this.client.once('expired', onExpired);
      this.cancelConnection = () => finish(new Error('ZooKeeper client is closed'));
      this.connectionStarted = true;
      this.client.connect();
    }).catch((error: unknown) => {
      this.connected = undefined;
      throw error;
    });
    return this.connected;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const connecting = this.cancelConnection !== undefined;
    this.cancelConnection?.();
    if (this.connectionStarted) {
      // The client creates its socket on the next tick.
      if (connecting) setImmediate(() => this.client.close());
      else this.client.close();
    }
    this.connected = undefined;
  }

  async ensurePath(path: string): Promise<void> {
    this.validatePath(path);
    await this.connect();
    await this.call((callback) => this.client.mkdirp(path, callback));
  }

  async createPersistent(path: string, data = Buffer.alloc(0)): Promise<string> {
    this.validatePath(path);
    await this.connect();
    try {
      return await this.call((callback) =>
        this.client.create(path, data, zookeeper.CreateMode.PERSISTENT, callback));
    } catch (error) {
      if (zookeeperErrorCode(error) === zookeeper.Exception.NODE_EXISTS) return path;
      throw error;
    }
  }

  async createSequential(pathPrefix: string, data = Buffer.alloc(0)): Promise<string> {
    this.validatePath(pathPrefix);
    await this.connect();
    return this.call((callback) =>
      this.client.create(pathPrefix, data, zookeeper.CreateMode.PERSISTENT_SEQUENTIAL, callback));
  }

  async createEphemeralSequential(pathPrefix: string, data = Buffer.alloc(0)): Promise<string> {
    this.validatePath(pathPrefix);
    await this.connect();
    return this.call((callback) =>
      this.client.create(pathPrefix, data, zookeeper.CreateMode.EPHEMERAL_SEQUENTIAL, callback));
  }

  async incrementCounter(path: string, initialValue = 0): Promise<number> {
    this.validatePath(path);
    if (!Number.isSafeInteger(initialValue) || initialValue < 0) {
      throw new Error('ZooKeeper counter initial value must be a non-negative safe integer');
    }
    await this.createPersistent(path, Buffer.from(String(initialValue), 'utf8'));
    while (true) {
      const node = await this.getData(path);
      const valueText = node.data.toString('utf8');
      if (!/^\d+$/.test(valueText)) throw new Error(`ZooKeeper counter at ${path} has invalid data`);
      const value = Number(valueText);
      const nextValue = value + 1;
      if (!Number.isSafeInteger(value) || !Number.isSafeInteger(nextValue)) {
        throw new Error(`ZooKeeper counter at ${path} exceeded the safe integer range`);
      }
      try {
        await this.setData(path, Buffer.from(String(nextValue), 'utf8'), node.stat.version);
        return value;
      } catch (error) {
        if (zookeeperErrorCode(error) !== zookeeper.Exception.BAD_VERSION) throw error;
      }
    }
  }

  async createEphemeral(path: string, data = Buffer.alloc(0)): Promise<string> {
    this.validatePath(path);
    await this.connect();
    return this.call((callback) =>
      this.client.create(path, data, zookeeper.CreateMode.EPHEMERAL, callback));
  }

  async tryCreateEphemeral(path: string, data = Buffer.alloc(0)): Promise<boolean> {
    this.validatePath(path);
    await this.connect();
    try {
      await this.call((callback) =>
        this.client.create(path, data, zookeeper.CreateMode.EPHEMERAL, callback));
      return true;
    } catch (error) {
      if (zookeeperErrorCode(error) === zookeeper.Exception.NODE_EXISTS) return false;
      throw error;
    }
  }

  async exists(path: string): Promise<Stat | undefined> {
    this.validatePath(path);
    await this.connect();
    return this.call<Stat | undefined>((callback) => {
      this.client.exists(path, (error, stat) => callback(error, stat ?? undefined));
    });
  }

  async getData(path: string): Promise<ZooKeeperNodeData> {
    this.validatePath(path);
    await this.connect();
    return this.call((callback) => {
      this.client.getData(path, (error, data, stat) =>
        callback(error, error === null ? { data, stat } : undefined as never));
    });
  }

  async setData(path: string, data: Buffer, version = -1): Promise<Stat> {
    this.validatePath(path);
    await this.connect();
    return this.call((callback) => {
      this.client.setData(path, data, version, (error, stat) => callback(error, stat));
    });
  }

  async getChildren(path: string, watcher?: (event: Event) => void): Promise<readonly string[]> {
    this.validatePath(path);
    await this.connect();
    if (watcher === undefined) {
      return this.call((callback) => {
        this.client.getChildren(path, (error, children) => callback(error, children));
      });
    }
    return this.call((callback) => {
      this.client.getChildren(path, watcher, (error, children) => callback(error, children));
    });
  }

  async delete(path: string, version = -1): Promise<void> {
    this.validatePath(path);
    await this.connect();
    await this.call<void>((callback) => {
      this.client.remove(path, version, (error) => callback(error, undefined));
    });
  }

  async transaction(operations: readonly ZooKeeperTransactionOperation[]): Promise<readonly unknown[]> {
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
    await this.connect();

    const transaction = this.client.transaction();
    for (const operation of operations) {
      switch (operation.kind) {
        case 'create': {
          const mode = operation.mode === 'ephemeral'
            ? zookeeper.CreateMode.EPHEMERAL
            : operation.mode === 'persistentSequential'
              ? zookeeper.CreateMode.PERSISTENT_SEQUENTIAL
              : operation.mode === 'ephemeralSequential'
                ? zookeeper.CreateMode.EPHEMERAL_SEQUENTIAL
                : zookeeper.CreateMode.PERSISTENT;
          transaction.create(operation.path, operation.data ?? Buffer.alloc(0), mode);
          break;
        }
        case 'setData':
          transaction.setData(operation.path, operation.data, operation.version ?? -1);
          preserveZeroTransactionVersion(transaction, operation.path, operation.version);
          break;
        case 'check':
          transaction.check(operation.path, operation.version ?? -1);
          preserveZeroTransactionVersion(transaction, operation.path, operation.version);
          break;
        case 'delete':
          transaction.remove(operation.path, operation.version ?? -1);
          preserveZeroTransactionVersion(transaction, operation.path, operation.version);
          break;
      }
    }
    return this.call<readonly unknown[]>((callback) => {
      transaction.commit((error, results) =>
        callback(error, Array.isArray(results) ? results : []));
    });
  }

  private call<T>(
    start: (callback: (error: Error | zookeeper.Exception | null, value: T) => void) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      start((error, value) => error === null ? resolve(value) : reject(error));
    });
  }

  private validatePath(path: string): void {
    if (path === '/' || !path.startsWith('/') || path.endsWith('/') || path.includes('//') || path.includes('\u0000')) {
      throw new Error(`Invalid ZooKeeper path ${path}`);
    }
  }
}

function preserveZeroTransactionVersion(transaction: object, path: string, version: number | undefined): void {
  if (version !== 0) return;
  // The client converts version 0 to -1 when building a multi operation.
  const operations = (transaction as { readonly ops?: unknown }).ops;
  const operation: unknown = Array.isArray(operations) ? operations.at(-1) : undefined;
  if (typeof operation !== 'object' || operation === null || !('path' in operation) ||
      operation.path !== path || !('version' in operation) || typeof operation.version !== 'number') {
    throw new Error('ZooKeeper client could not preserve transaction version 0');
  }
  operation.version = 0;
}

function zookeeperErrorCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('getCode' in error) || typeof error.getCode !== 'function') {
    return undefined;
  }
  const code: unknown = error.getCode();
  return typeof code === 'number' ? code : undefined;
}
