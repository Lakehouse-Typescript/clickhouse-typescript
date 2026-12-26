import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { describeError, errorText } from '../error-classification.js';
import { ZOOKEEPER_NO_NODE, ZooKeeperClient, zookeeperErrorCode, type ZooKeeperEndpoint } from '../protocol/zookeeper.js';
import { parseNativeQueryParameter, quoteNativeQueryParameter } from '../protocol/native-query-parameters.js';
import { tokenize } from '../sql/lexer.js';
import type { RemoteClusterRegistry } from './clusters.js';

export interface DdlHost {
  readonly host: string;
  readonly port: number;
}

interface DdlEntry {
  readonly version: number;
  readonly query: string;
  readonly hosts: readonly string[];
  readonly settings?: string;
  readonly user?: string;
  readonly initiator?: string;
}

interface DdlQueueOptions {
  readonly endpoints: readonly ZooKeeperEndpoint[];
  readonly clusters: RemoteClusterRegistry;
  readonly path?: string;
  readonly replicasPath?: string;
  readonly hostName?: string;
  readonly taskMaxLifetimeSeconds?: number;
  readonly maxTasksInQueue?: number;
  readonly cleanupDelaySeconds?: number;
  readonly initiator: DdlHost;
  /** The same after a restart, so that a server knows what it left in Keeper. */
  readonly serverId?: string;
  readonly isLocal: (host: string, port: number) => Promise<boolean>;
  readonly execute: (query: string, settings: string | undefined, user: string | undefined) => Promise<void>;
  /** The table that a statement changes on all replicas when one of them runs it. */
  readonly sharedTable?: (query: string) => Promise<SharedTable | undefined>;
}

export interface SharedTable {
  /** The path of the table in Keeper. */
  readonly path: string;
  /** Waits until this replica has the changes of the others. */
  readonly catchUp: (milliseconds: number) => Promise<void>;
}

const POLL_MS = 250;
/** How long a server waits for a change that another replica has made before it says that the statement is finished. */
const CATCH_UP_MS = 5_000;

export interface DdlCatalogRow {
  readonly entry: string;
  readonly entry_version: number;
  readonly initiator_host: string | null;
  readonly initiator_port: number | null;
  readonly cluster: string;
  readonly query: string;
  readonly settings: string | undefined;
  readonly query_create_time: number;
  readonly host: string | null;
  readonly port: number | null;
  readonly status: 'Inactive' | 'Active' | 'Finished' | 'Removing' | 'Unknown';
  readonly exception_code: number | null;
  readonly exception_text: string | null;
  readonly query_finish_time: number | null;
  readonly query_duration_ms: bigint | null;
}

export function ddlHostId(host: DdlHost): string {
  const encoded = [...Buffer.from(host.host)].map((byte) => {
    const character = String.fromCharCode(byte);
    return /[A-Za-z0-9_]/.test(character) ? character : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }).join('');
  return encoded + ':' + host.port;
}

function hostFromId(id: string): DdlHost {
  const separator = id.lastIndexOf(':');
  const port = Number(id.slice(separator + 1));
  if (separator < 1 || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid DDL host ID');
  return { host: decodeURIComponent(id.slice(0, separator)), port };
}

function escapeField(value: string): string {
  return quoteNativeQueryParameter(value).slice(1, -1);
}

function unescapeField(value: string): string {
  return parseNativeQueryParameter("'" + value + "'");
}

function readEntry(data: string): DdlEntry {
  const lines = data.split('\n');
  const version = Number(/^version: (\d+)$/.exec(lines[0] ?? '')?.[1]);
  if (!Number.isInteger(version) || version < 3 || version > 8 || !lines[1]?.startsWith('query: ')) {
    throw new Error('Unsupported DDL entry');
  }
  const hostLine = lines.find((line) => line.startsWith('hosts: '));
  if (hostLine === undefined) throw new Error('DDL entry has no hosts');
  const hostTokens = tokenize(hostLine.slice('hosts: '.length));
  const hosts = hostTokens.filter((token) => token.kind === 'string').map((token) => token.text);
  if (hosts.length === 0) throw new Error('DDL entry has no hosts');
  const settings = lines.find((line) => line.startsWith('settings: '))?.slice('settings: '.length);
  const user = lines.find((line) => line.startsWith('initiator_user: '))?.slice('initiator_user: '.length);
  const initiator = lines.find((line) => line.startsWith('initiator: '))?.slice('initiator: '.length);
  return { version, query: unescapeField(lines[1].slice('query: '.length)), hosts,
    ...(initiator === undefined || initiator === '' ? {} : { initiator }),
    ...(settings === undefined ? {} : { settings }), ...(user === undefined || user === '' ? {} : { user }) };
}

function queryCluster(query: string): string {
  try {
    const tokens = tokenize(query);
    let depth = 0;
    for (let index = 0; index < tokens.length - 2; index++) {
      const token = tokens[index]!;
      if (token.kind === 'symbol' && token.text === '(') depth++;
      if (token.kind === 'symbol' && token.text === ')') depth--;
      if (depth === 0 && token.kind === 'word' && token.text.toUpperCase() === 'ON' &&
          tokens[index + 1]?.text.toUpperCase() === 'CLUSTER') return tokens[index + 2]!.text;
    }
  } catch {}
  return '';
}

function ddlError(error: unknown): string {
  const description = describeError(error);
  const message = error instanceof Error ? error.message : String(error);
  const code = /\bCode:\s*(\d+)/.exec(message)?.[1] ?? String(description.code);
  return code + '\n' + escapeField(/\bCode:\s*\d+/.test(message) ? message : errorText(description, false).trimEnd());
}

function writeEntry(query: string, hosts: readonly string[], settings: string, initiator: string) {
  const hostList = '[' + hosts.map(quoteNativeQueryParameter).join(',') + ']';
  const lines = ['version: 4', 'query: ' + escapeField(query), 'hosts: ' + hostList, 'initiator: ' + initiator];
  if (settings !== '') lines.push('settings: ' + settings);
  lines.push('tracing: 00000000-0000-0000-0000-000000000000', '0', '', '0');
  return Buffer.from(lines.join('\n') + '\n');
}

const DISTRIBUTED_STATEMENTS: ReadonlySet<string> = new Set(['CREATE', 'DROP', 'TRUNCATE', 'RENAME', 'EXCHANGE', 'ALTER', 'OPTIMIZE', 'DELETE', 'UPDATE',
  'DETACH', 'ATTACH', 'UNDROP', 'SYSTEM', 'KILL']);

function localQuery(query: string): { readonly sql: string; readonly cluster: string } {
  const tokens = tokenize(query);
  let depth = 0;
  let clusterIndex = -1;
  const removals: { start: number; end: number }[] = [];
  for (let index = 0; index < tokens.length - 1; index++) {
    const token = tokens[index]!;
    if (token.kind === 'symbol' && token.text === '(') depth++;
    if (token.kind === 'symbol' && token.text === ')') depth--;
    if (depth !== 0 || token.kind !== 'word') continue;
    if (token.text.toUpperCase() === 'ON' && tokens[index + 1]?.text.toUpperCase() === 'CLUSTER') {
      clusterIndex = index;
      break;
    }
  }
  const clusterToken = tokens[clusterIndex + 2];
  const afterCluster = tokens[clusterIndex + 3];
  if (clusterIndex < 0 || clusterToken === undefined || afterCluster === undefined ||
      !['word', 'quotedIdentifier', 'string'].includes(clusterToken.kind)) throw new Error('DDL entry has no cluster');
  removals.push({ start: tokens[clusterIndex]!.position, end: afterCluster.position });
  const create = tokens[0]?.text.toUpperCase() === 'CREATE';
  if (create && ['TABLE', 'DATABASE', 'VIEW', 'OR', 'MATERIALIZED'].includes(tokens[1]?.text.toUpperCase() ?? '')) {
    for (let index = 2; index < clusterIndex; index++) {
      if (tokens[index]?.kind === 'word' && tokens[index]?.text.toUpperCase() === 'UUID' && tokens[index + 1]?.kind === 'string') {
        removals.push({ start: tokens[index]!.position, end: tokens[index + 2]!.position });
        break;
      }
    }
  }
  if (create && tokens[1]?.text.toUpperCase() === 'MATERIALIZED') {
    for (let index = clusterIndex + 3; index + 4 < tokens.length; index++) {
      const word = tokens[index]?.text.toUpperCase();
      if (word === 'AS') break;
      if (word === 'TO' && tokens[index + 1]?.text.toUpperCase() === 'INNER' &&
          tokens[index + 2]?.text.toUpperCase() === 'UUID' && tokens[index + 3]?.kind === 'string') {
        removals.push({ start: tokens[index]!.position, end: tokens[index + 4]!.position });
        break;
      }
    }
  }
  let sql = query;
  for (const { start, end } of removals.sort((left, right) => right.start - left.start)) {
    sql = sql.slice(0, start) + ' ' + sql.slice(end);
  }
  if (!DISTRIBUTED_STATEMENTS.has(tokens[0]?.text.toUpperCase() ?? '')) throw new Error('Unsupported distributed DDL query');
  return { sql: sql.trim(), cluster: clusterToken.text };
}

export class DistributedDdlQueue {
  private readonly keeper: ZooKeeperClient;
  private readonly path: string;
  private readonly replicasPath: string;
  private readonly serverId: string;
  private readonly claims = new Set<string>();
  private readonly results = new Map<string, string>();
  private readonly entries = new Map<string, DdlEntry>();
  private readonly completed = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private polling: Promise<void> | undefined;
  private running = false;
  private closed = false;
  private executing = false;
  private lastWarning = 0;
  private initialized = false;
  private lastClaimsRefresh = 0;
  private lastCleanup = 0;

  constructor(private readonly options: DdlQueueOptions) {
    for (const [name, value, minimum] of [
      ['taskMaxLifetimeSeconds', options.taskMaxLifetimeSeconds, 0],
      ['maxTasksInQueue', options.maxTasksInQueue, 1], ['cleanupDelaySeconds', options.cleanupDelaySeconds, 1],
    ] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum)) throw new Error(`Invalid ${name}`);
    }
    this.serverId = options.serverId ?? randomUUID();
    this.keeper = new ZooKeeperClient(options.endpoints);
    this.path = options.path ?? '/clickhouse/task_queue/ddl';
    this.replicasPath = options.replicasPath ?? '/clickhouse/task_queue/replicas';
  }

  start(): void {
    if (this.closed) throw new Error('Distributed DDL queue is closed');
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.running = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
    if (this.executing) await this.polling?.catch(() => {});
    this.keeper.close();
    await this.polling?.catch(() => {});
  }

  async enqueue(query: string, hosts: readonly DdlHost[], settings: string): Promise<string> {
    this.start();
    await this.keeper.ensurePath(this.path);
    await this.keeper.ensurePath(this.replicasPath);
    const ids = hosts.map(ddlHostId);
    await Promise.all(ids.map((id) => this.keeper.ensurePath(this.replicasPath + '/' + id)));
    const path = await this.keeper.createSequential(this.path + '/query-',
      writeEntry(query, ids, settings, ddlHostId(this.options.initiator)));
    if (!await this.createStatusDirs(path)) throw new Error('Distributed DDL entry is being removed');
    return path;
  }

  private async createStatusDirs(path: string): Promise<boolean> {
    const active = await this.keeper.exists(path + '/active');
    const finished = await this.keeper.exists(path + '/finished');
    if (active !== undefined && finished !== undefined) return true;
    if (finished !== undefined) return await this.keeper.exists(path + '/active') !== undefined;
    try {
      await this.keeper.transaction(active === undefined ? [
        { kind: 'create', path: path + '/active' }, { kind: 'create', path: path + '/finished' },
      ] : [
        { kind: 'check', path: path + '/active' }, { kind: 'create', path: path + '/finished' },
      ]);
      return true;
    } catch (error) {
      const [currentActive, currentFinished] = await Promise.all([
        this.keeper.exists(path + '/active'), this.keeper.exists(path + '/finished'),
      ]);
      if (currentFinished !== undefined) return currentActive !== undefined;
      if (await this.keeper.exists(path) === undefined) return false;
      throw error;
    }
  }

  async catalog(): Promise<readonly DdlCatalogRow[]> {
    if (await this.keeper.exists(this.path) === undefined) return [];
    const names = (await this.keeper.getChildren(this.path)).filter((name) => /^query-\d{10}$/.test(name)).sort();
    const rows: DdlCatalogRow[] = [];
    for (const name of names) {
      const path = this.path + '/' + name;
      try {
        const node = await this.keeper.getData(path);
        const entry = readEntry(node.data.toString('utf8'));
        const created = node.stat.createdAt;
        const initiator = entry.initiator === undefined ? undefined : hostFromId(entry.initiator);
        const [active, finished] = await Promise.all([
          this.childrenIfExists(path + '/active'), this.childrenIfExists(path + '/finished'),
        ]);
        const common = { entry: name, entry_version: entry.version, initiator_host: initiator?.host ?? null,
          initiator_port: initiator?.port ?? null, cluster: queryCluster(entry.query), query: entry.query,
          settings: entry.settings, query_create_time: Math.floor(created / 1000) };
        const processed = new Set<string>();
        for (const id of [...finished, ...active, ...entry.hosts]) {
          if (processed.has(id)) continue;
          processed.add(id);
          const host = hostFromId(id);
          if (finished.includes(id)) {
            const statusNode = await this.keeper.getData(path + '/finished/' + id);
            const text = statusNode.data.toString('utf8');
            const separator = text.indexOf('\n');
            const code = Number(separator < 0 ? text : text.slice(0, separator));
            const finishedAt = statusNode.stat.createdAt;
            rows.push({ ...common, ...host, status: 'Finished', exception_code: code,
              exception_text: separator < 0 ? '' : unescapeField(text.slice(separator + 1)),
              query_finish_time: Math.floor(finishedAt / 1000), query_duration_ms: BigInt(Math.max(0, finishedAt - created)) });
          } else {
            rows.push({ ...common, ...host, status: active.includes(id) ? 'Active' : 'Inactive', exception_code: null,
              exception_text: null, query_finish_time: null, query_duration_ms: null });
          }
        }
      } catch (error) {
        if (await this.keeper.exists(path) !== undefined) throw error;
      }
    }
    return rows;
  }

  private async childrenIfExists(path: string): Promise<readonly string[]> {
    if (await this.keeper.exists(path) === undefined) return [];
    try { return await this.keeper.getChildren(path); }
    catch (error) {
      if (await this.keeper.exists(path) === undefined) return [];
      throw error;
    }
  }

  async activeCount(path: string): Promise<number> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.childrenIfExists(path + '/active').then((children) => children.length).catch(() => 0),
        new Promise<number>((resolve) => { timer = setTimeout(() => resolve(0), 100); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async waitForHost(
    path: string, host: DdlHost, signal: AbortSignal, onlyActive: boolean, hosts: readonly DdlHost[],
  ): Promise<boolean> {
    const finished = path + '/finished/' + ddlHostId(host);
    while (!signal.aborted) {
      if (await this.keeper.exists(finished) !== undefined) {
        const { data } = await this.keeper.getData(finished);
        const text = data.toString('utf8');
        const separator = text.indexOf('\n');
        const code = Number(separator < 0 ? text : text.slice(0, separator));
        if (code !== 0) {
          const message = separator < 0 ? text : unescapeField(text.slice(separator + 1));
          throw new Error(/\bCode:\s*\d+/.test(message) ? message : `Code: ${code}. ${message}`);
        }
        return true;
      }
      if (onlyActive) {
        const states = await Promise.all(hosts.map(async (candidate) => ({
          id: ddlHostId(candidate),
          finished: await this.keeper.exists(path + '/finished/' + ddlHostId(candidate)) !== undefined,
          active: await this.keeper.exists(this.replicasPath + '/' + ddlHostId(candidate) + '/active') !== undefined,
        })));
        if (states.find((state) => state.id === ddlHostId(host))?.finished === true) continue;
        if (states.some((state) => state.active) && states.every((state) => state.finished || !state.active)) return false;
      }
      await delay(POLL_MS, undefined, { signal });
    }
    throw new Error('Distributed DDL wait was cancelled');
  }

  private schedule(ms: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.polling = this.poll().catch((error: unknown) => {
        this.initialized = false;
        this.lastClaimsRefresh = 0;
        if (!this.running || Date.now() - this.lastWarning < 30_000) return;
        this.lastWarning = Date.now();
        process.emitWarning(error instanceof Error ? error : new Error(String(error)));
      }).finally(() => {
        this.polling = undefined;
        this.schedule(POLL_MS);
      });
    }, ms);
    this.timer.unref();
  }

  private async poll(): Promise<void> {
    if (!this.initialized) {
      if (this.options.hostName !== undefined && !await this.options.isLocal(this.options.hostName, this.options.initiator.port)) {
        throw new Error('Distributed DDL host_name is not a local address');
      }
      await this.keeper.ensurePath(this.path);
      await this.keeper.ensurePath(this.replicasPath);
      this.initialized = true;
    }
    if (Date.now() - this.lastClaimsRefresh >= 5_000) {
      const localIds = new Set<string>();
      for (const cluster of this.options.clusters.list()) {
        for (const shard of cluster.shards) {
          for (const host of shard.replicas) {
            const id = ddlHostId(host);
            if (this.options.hostName !== undefined && host.host !== this.options.hostName) continue;
            if (localIds.has(id) || !await this.options.isLocal(host.host, host.port)) continue;
            localIds.add(id);
            const path = this.replicasPath + '/' + id;
            await this.keeper.ensurePath(path);
            const active = path + '/active';
            if (await this.claim(active)) this.claims.add(id);
            else this.claims.delete(id);
          }
        }
      }
      for (const id of this.claims) if (!localIds.has(id)) this.claims.delete(id);
      this.lastClaimsRefresh = Date.now();
    }
    const entries = (await this.keeper.getChildren(this.path)).filter((name) => /^query-\d{10}$/.test(name)).sort();
    const present = new Set(entries);
    for (const name of this.entries.keys()) {
      if (!present.has(name)) {
        this.entries.delete(name);
        this.completed.delete(name);
      }
    }
    for (const name of entries) {
      if (!this.running) break;
      if (this.completed.has(name)) continue;
      const path = this.path + '/' + name;
      try {
        let entry = this.entries.get(name);
        if (entry === undefined) {
          entry = readEntry((await this.keeper.getData(path)).data.toString('utf8'));
          this.entries.set(name, entry);
        }
        const id = entry.hosts.find((host) => this.claims.has(host));
        if (id !== undefined && await this.process(path, id, entry)) this.completed.add(name);
      } catch (error) {
        if (this.running && Date.now() - this.lastWarning >= 30_000) {
          this.lastWarning = Date.now();
          process.emitWarning(error instanceof Error ? error : new Error(String(error)));
        }
      }
    }
    if (this.running) await this.cleanup(entries);
  }

  /** Creates the node that shows that this server is there. One from before a restart would end with its old session. */
  private async claim(path: string): Promise<boolean> {
    if (await this.keeper.tryCreateEphemeral(path, Buffer.from(this.serverId))) return true;
    // The owner can publish its result and release the lock before we read it.
    // Let the caller check for completion again before trying to claim the node.
    let node;
    try {
      node = await this.keeper.getData(path);
    } catch (error) {
      if (zookeeperErrorCode(error) === ZOOKEEPER_NO_NODE) return false;
      throw error;
    }
    const { data, stat } = node;
    if (data.toString() !== this.serverId) return false;
    if (stat.ephemeralOwner === this.keeper.sessionId) return true;
    await this.keeper.delete(path, stat.version);
    return this.keeper.tryCreateEphemeral(path, Buffer.from(this.serverId));
  }

  private async cleanup(entries: readonly string[]): Promise<void> {
    const now = Date.now();
    if (now - this.lastCleanup < (this.options.cleanupDelaySeconds ?? 60) * 1000) return;
    this.lastCleanup = now;
    const newest = Number(entries.at(-1)?.slice('query-'.length) ?? 0);
    const lifetime = this.options.taskMaxLifetimeSeconds ?? 7 * 24 * 60 * 60;
    const maxTasks = this.options.maxTasksInQueue ?? 1000;
    for (const name of entries) {
      if (!this.running) return;
      const path = this.path + '/' + name;
      try {
        const outsideWindow = newest - Number(name.slice('query-'.length)) > maxTasks;
        if (!outsideWindow && Math.floor(now / 1000) - Math.floor((await this.keeper.getData(path)).stat.createdAt / 1000) <= lifetime) continue;
        if (!await this.createStatusDirs(path)) continue;
        if ((await this.keeper.getChildren(path + '/active')).length !== 0) continue;
        const finished = await this.keeper.getChildren(path + '/finished');
        const shared = await this.childrenIfExists(path + '/shared');
        const nodes = await Promise.all(shared.map(async (table) =>
          [...(await this.keeper.getChildren(`${path}/shared/${table}`)).map((name) => `${path}/shared/${table}/${name}`), `${path}/shared/${table}`]));
        if (shared.length > 0) nodes.push([path + '/shared']);
        await this.keeper.transaction([
          ...nodes.flat().map((node) => ({ kind: 'delete' as const, path: node })),
          { kind: 'delete', path: path + '/active' },
          ...finished.map((id) => ({ kind: 'delete' as const, path: path + '/finished/' + id })),
          { kind: 'delete', path: path + '/finished' }, { kind: 'delete', path },
        ]);
      } catch {
        // A concurrent worker or cleanup can change an entry before the transaction.
      }
    }
  }

  /** Lets one replica of a table run a statement. All get its result, or undefined if this server stops before that. */
  private async executeOnce(path: string, table: SharedTable, execute: () => Promise<string>): Promise<string | undefined> {
    const directory = `${path}/${createHash('sha256').update(table.path).digest('hex').slice(0, 32)}`;
    const [lock, executed] = [`${directory}/lock`, `${directory}/executed`];
    for (const node of [path, directory]) await this.keeper.createPersistent(node);
    while (this.running) {
      if (await this.keeper.exists(executed) !== undefined) {
        const result = (await this.keeper.getData(executed)).data.toString('utf8');
        // A replica that is far behind must not hold up the statements after this one.
        if (result === '0\n') await table.catchUp(CATCH_UP_MS).catch(() => undefined);
        return result;
      }
      if (await this.claim(lock)) {
        if (await this.keeper.exists(executed) !== undefined) {
          await this.keeper.delete(lock);
          continue;
        }
        const result = await execute();
        // The lock is gone if the session has ended meanwhile. Another replica can then have a result already.
        await this.keeper.transaction([{ kind: 'delete', path: lock }, { kind: 'create', path: executed, data: Buffer.from(result) }]).catch(async (error: unknown) => {
          if (await this.keeper.exists(lock) !== undefined) throw error;
          if (await this.keeper.exists(executed) === undefined) await this.keeper.createPersistent(executed, Buffer.from(result));
        });
        return result;
      }
      await delay(POLL_MS / 5);
    }
    return undefined;
  }

  private async process(path: string, id: string, entry: DdlEntry): Promise<boolean> {
    const active = path + '/active/' + id;
    const finished = path + '/finished/' + id;
    if (!await this.createStatusDirs(path)) return true;
    if (await this.keeper.exists(finished) !== undefined) {
      this.results.delete(finished);
      return true;
    }
    if (!await this.claim(active)) return false;
    if (await this.keeper.exists(finished) !== undefined) {
      await this.keeper.delete(active);
      return true;
    }
    if (!this.running) return false;
    this.executing = true;
    try {
      let result = this.results.get(finished);
      if (result === undefined) {
        try {
          const { sql, cluster } = localQuery(entry.query);
          const definition = this.options.clusters.get(cluster);
          if (definition === undefined || !definition.shards.some((shard) => shard.replicas.some((host) => ddlHostId(host) === id))) {
            throw new Error('Cluster definition does not contain this host');
          }
          const execute = () => this.options.execute(sql, entry.settings, entry.user).then(() => '0\n', ddlError);
          const table = await this.options.sharedTable?.(sql);
          result = table === undefined ? await execute() : await this.executeOnce(`${path}/shared`, table, execute);
          if (result === undefined) return false;
        } catch (error) {
          result = ddlError(error);
        }
        this.results.set(finished, result);
      }
      await this.keeper.transaction([
        { kind: 'delete', path: active },
        { kind: 'create', path: finished, data: Buffer.from(result) },
      ]);
      this.results.delete(finished);
      return true;
    } finally {
      this.executing = false;
    }
  }
}
