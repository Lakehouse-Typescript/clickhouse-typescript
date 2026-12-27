import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createConnection } from 'node:net';
import type { ClickHouseConfiguration } from '../distributed/clusters.js';
import { ClickHouseError } from '../error-definitions.js';
import {
  ZOOKEEPER_BAD_VERSION, ZOOKEEPER_NODE_EXISTS, ZOOKEEPER_NOT_EMPTY, ZOOKEEPER_NO_NODE, ZooKeeperClient, ZooKeeperError, isConnectionError,
  zookeeperErrorCode, type ZooKeeperNodeData, type ZooKeeperTransactionOperation,
} from '../protocol/zookeeper.js';
import type { ColumnValue, PartMetadata, TableMetadata } from './types.js';
import {
  insertText, isForgotten, isInForgottenPartition, parseInsert, type ForgottenInserts, type RememberedInsert,
} from './insert-deduplication.js';
import {
  isPartOf, type MergeTreeStore, type ReplicatedChange, type ReplicatedPartFile, type ReplicatedTableHooks, type ReplicatedTtlMerge,
  type ReplicatedTableMutation,
} from './merge-tree.js';
import { definitionVersion, matchesSchema, sharedColumns, sharedDefinition, sharedTtlRules } from './shared-definition.js';
import {
  EMPTY_LOG_STATE, NotPublishedError, foldLog, numberedNames, queueType, readLogEntry, readLogState, dependsOnEarlier, replacesParts, sequenceOf,
  sequentialName, type LogState, type NumberedName, type ReplicationLogEntry,
} from './replication-log.js';
import type { SyncReplicaMode } from './background-actions.js';

interface PartSource {
  readonly host: string;
  readonly port: number;
  /** The replicas of a table can have different names for it. */
  readonly database: string;
  readonly table: string;
}

interface ActiveReplica extends PartSource {
  readonly token: string;
}

interface QueueAttempt {
  /** Since when no replica has a part of the entry. */
  lostSince?: number;
  failure?: { readonly error: unknown; readonly retryAt: number };
  executing: boolean;
  tries: number;
  lastException: string;
  lastExceptionTime: number;
  lastAttemptTime: number;
  postponed: number;
  postponeReason: string;
  lastPostponeTime: number;
}

interface QueueSnapshotEntry {
  readonly name: string;
  readonly entry: ReplicationLogEntry;
  readonly createdAt: number;
  readonly attempt?: QueueAttempt;
}

interface RegisteredTable {
  readonly key: string;
  metadata: TableMetadata;
  /** The path that all replicas of the table share. */
  readonly root: string;
  readonly replicaPath: string;
  readonly token: string;
  readonly logPath: string;
  readonly logStatePath: string;
  readonly pointerPath: string;
  readonly pullPointerPath: string;
  readonly queuePath: string;
  readonly mergeLockPath: string;
  readonly operationLockPath: string;
  readonly deduplicationPath: string;
  readonly deduplicationLogPath: string;
  insertsUntilPruning: number;
  /** Whether the nodes of this replica were found in Keeper. */
  isPrepared: boolean;
  /** Whether Keeper shows that this server runs the replica. That ends with the session. */
  isActive: boolean;
  /** Why the table cannot be changed at the moment. */
  refusal: string | undefined;
  /** The version and the pointer of the log state that was read last. */
  readonly logState: { version: number; pointer: number };
  logSize: number;
  lostParts: number;
  /** The last poll reached Keeper, and an entry of the queue failed. */
  hasFailedEntry: boolean;
  /** Queue entries that are done here, while Keeper does not know it yet. */
  readonly applied: Set<string>;
}

/** The answer of a replica that does not have a part. */
class MissingPartError extends Error {
  constructor(request: string) {
    super(`Part ${request} request failed with HTTP 404`);
  }
}

/** All replicas are there and none of them has a part. */
class LostPartError extends ClickHouseError {
  constructor(part: string) {
    super('NO_REPLICA_HAS_PART', `No active replica has part ${part} or covering part`);
  }
}

interface Lease {
  readonly root: string;
  readonly token: string;
}

interface ReplicaName {
  readonly root: string;
  readonly replica: string;
}

export interface ReplicationRuntimeOptions {
  readonly host: string;
  readonly port: number;
}

const REPLICATION_POLL_INTERVAL_MS = 500;
/** Waiting operations look again after a short time, and later as often as the poll. */
const REPLICATION_FIRST_WAIT_MS = 10;
const REPLICATION_SHORT_WAIT_MS = 50;
const REPLICATION_SHORT_WAITS = 40;
const REPLICATION_LOCK_RETRY_MS = 100;
const REPLICATION_CHANGES_MS = 50;
/** The longest time until a table that fails is tried again. */
const REPLICATION_RETRY_MS = 5_000;
/** Changes in Keeper wake those who wait for a lock. This is for a message that got lost. */
const REPLICATION_LOCK_WAIT_MS = 1_000;
/** After this time a lease is suspected to belong to a server that is gone. */
const REPLICATION_LOCK_SUSPECT_MS = 2_000;
/** So many entries of the log are read, or marked as done, with one request. */
const REPLICATION_BATCH = 50;
const REPLICATION_BATCH_MS = 100;
const REPLICATION_LOCK_TIMEOUT_MS = 30 * 60 * 1_000;
const REPLICATION_SYNC_TIMEOUT_MS = 120_000;
const REPLICATED_DEDUPLICATION_WINDOW = 10_000;
/** Only one server at a time removes what is left of a table. */
const DROP_LOCK = 'dropping';
const FILES_AHEAD = 8;
const PARTS_AHEAD = 8;
/** An inserted part that no replica had for this time is given up. */
const LOST_PART_MS = 60_000;
/** What the replicas of a table share, without the node of the replicas themselves. */
const SHARED_NODES = ['metadata', 'log', 'log_state', 'blocks', 'merge_locks', 'operation_locks', 'ttl_mutations'];
/** Old log entries are folded into the log state once there are more than this. */
const REPLICATION_LOG_LIMIT = 200;
const REPLICATION_LOG_KEPT = 100;
/** So many entries stay for replicas that are away. After that they start from the log state. */
const REPLICATION_LOG_KEPT_FOR_ALL = 1_000;
const REPLICATION_FOLD_BATCH = 200;
const REPLICATION_FOLDS_PER_POLL = 10;
/** A server starts without Keeper after this time. Its replicated tables can only be read until Keeper is back. */
const KEEPER_START_WAIT_MS = 10_000;
const REPLICATION_CREATE_TIMEOUT_MS = 30_000;
const REPLICATION_PULL_ATTEMPTS = 5;
/** The list of known inserts is long, so that it is not read every time. */
const INSERTS_BETWEEN_PRUNING = 100;

interface NodeChange {
  readonly changed: Promise<void>;
  readonly notify: () => void;
}

export class ReplicatedMergeTreeRuntime implements ReplicatedTableHooks {
  private readonly keeper: ZooKeeperClient;
  private readonly registeredTables = new Map<string, RegisteredTable>();
  private readonly mergeLeases = new Map<string, string>();
  private readonly operationLeases = new Map<string, string>();
  private readonly pollingTables = new Set<string>();
  /** Tables that wait for their next poll, with a function that starts it early. */
  private readonly waitingPolls = new Map<string, () => void>();
  private readonly changedTables = new Set<string>();
  /** Keeper nodes with somebody who waits for a change of their children. */
  private readonly watchedNodes = new Map<string, NodeChange>();
  private readonly pollTasks = new Map<string, Promise<void>>();
  private readonly pollFailureCounts = new Map<string, number>();
  private readonly reportedFailures = new Map<string, string>();
  private readonly queueAttempts = new Map<string, QueueAttempt>();
  private readonly lastQueueUpdates = new Map<string, number>();
  private readonly queueUpdateErrors = new Map<string, string>();
  private readonly readonlySince = new Map<string, number>();
  private readonly importedTableMutations = new Map<string, Set<string>>();
  private readonly acknowledgedTableMutations = new Map<string, Set<string>>();
  /** Leases that could not be given back, since Keeper was away. */
  private readonly abandonedLeases = new Set<string>();
  /** Leases of which it is not known whether they were created. */
  private readonly unknownLeases = new Set<Lease>();
  /** Dropped replicas that are still in Keeper. */
  private readonly droppedReplicas = new Set<ReplicaName>();
  private isOutageReported = false;
  private readonly shutdown = new AbortController();
  private closing: Promise<void> | undefined;
  private running = false;
  private closed = false;

  constructor(
    private readonly store: MergeTreeStore,
    private readonly configuration: ClickHouseConfiguration,
    private readonly options: ReplicationRuntimeOptions,
  ) {
    this.keeper = new ZooKeeperClient(configuration.keeperNodes);
    this.keeper.onSession((isNew) => this.sessionChanged(isNew));
  }

  async start(): Promise<void> {
    if (this.closed) throw stopped();
    this.running = true;
    for (const database of await this.store.listDatabases()) {
      for (const table of await this.store.listTables(database)) {
        const metadata = await this.store.describeTable(database, table);
        if (metadata.engine === 'ReplicatedMergeTree') this.registeredTables.set(tableKey(database, table), unpreparedTable(metadata));
      }
    }
    if (this.registeredTables.size === 0) return;
    let isReachable = true;
    try {
      await this.keeper.connect(KEEPER_START_WAIT_MS);
    } catch (error) {
      if (!isConnectionError(error)) throw error;
      isReachable = false;
      this.reportFailure(error);
    }
    for (const [key, registered] of this.registeredTables) {
      try {
        if (isReachable) await this.activate(registered);
      } catch (error) {
        if (!isTemporary(error)) throw error;
        this.reportFailure(error);
      }
      this.schedulePolling(key);
    }
  }

  private reportFailure(error: unknown): void {
    if (this.closed) return;
    if (isConnectionError(error)) {
      if (this.isOutageReported) return;
      this.isOutageReported = true;
    }
    process.emitWarning(error instanceof Error ? error : new Error(String(error)));
  }

  /**
   * Keeper is back. With a new session the nodes that show the replicas of this server end, now or when the old session times
   * out. Until then the leases of the old session count, so those that could not be given back are removed in any case.
   */
  private sessionChanged(isNew: boolean): void {
    if (this.closed) return;
    this.isOutageReported = false;
    if (isNew) {
      for (const registered of this.registeredTables.values()) registered.isActive = false;
    }
    void this.finishCleanup().catch((error: unknown) => this.reportFailure(error));
    for (const key of this.registeredTables.keys()) {
      this.pollFailureCounts.delete(key);
      this.pollSoon(key);
    }
  }

  private async finishCleanup(): Promise<void> {
    for (const path of [...this.abandonedLeases]) {
      this.abandonedLeases.delete(path);
      await this.dropLease(path);
    }
    for (const lease of [...this.unknownLeases]) {
      const path = await this.findLease(lease);
      this.unknownLeases.delete(lease);
      if (path !== undefined) await this.dropLease(path);
    }
    for (const dropped of [...this.droppedReplicas]) {
      await this.removeReplica(dropped);
      this.droppedReplicas.delete(dropped);
    }
  }

  async close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.closed = true;
    this.running = false;
    this.shutdown.abort();
    for (const { notify } of [...this.watchedNodes.values()]) notify();
    // Without a connection nothing can be finished.
    if (!this.keeper.isConnected) this.keeper.close();
    this.closing = this.finishClose();
    return this.closing;
  }

  private async finishClose(): Promise<void> {
    await Promise.allSettled([...this.pollTasks.values()]);
    this.registeredTables.clear();
    this.mergeLeases.clear();
    this.operationLeases.clear();
    this.pollFailureCounts.clear();
    this.reportedFailures.clear();
    this.waitingPolls.clear();
    this.changedTables.clear();
    this.queueAttempts.clear();
    this.lastQueueUpdates.clear();
    this.queueUpdateErrors.clear();
    this.readonlySince.clear();
    this.importedTableMutations.clear();
    this.acknowledgedTableMutations.clear();
    this.keeper.close();
  }

  /** Adds the replica of a new table, or of one that this server had before. */
  async registerTable(metadata: TableMetadata, isNew = false): Promise<void> {
    if (this.closed) throw stopped();
    const key = tableKey(metadata.database, metadata.name);
    if (this.registeredTables.has(key)) return;
    const registered = unpreparedTable(metadata);
    if (isNew) await this.createReplica(registered);
    this.registeredTables.set(key, registered);
    try {
      await this.activate(registered);
    } catch (error) {
      this.registeredTables.delete(key);
      if (isNew) await this.dropReplica(metadata);
      throw error;
    }
    if (this.running) this.schedulePolling(key);
  }

  /** Makes a table writable: finds its nodes in Keeper and shows the other replicas that this one is here. */
  private async activate(registered: RegisteredTable): Promise<void> {
    try {
      const isFirst = !registered.isPrepared;
      if (isFirst) await this.prepare(registered);
      await this.showActive(registered);
      if (isFirst) await this.dropLeasesOfReplica(registered);
      registered.isActive = true;
      registered.refusal = undefined;
    } catch (error) {
      if (!isConnectionError(error)) registered.refusal = messageOf(error);
      throw error;
    }
  }

  private async prepare(registered: RegisteredTable): Promise<void> {
    const { root, replicaPath, pointerPath, pullPointerPath } = registered;
    if (await this.keeper.exists(replicaPath) === undefined) throw missingReplica(registered);
    // Earlier versions did not create all of them.
    await Promise.all([
      registered.logPath, registered.deduplicationLogPath, registered.mergeLockPath, registered.operationLockPath, `${root}/ttl_mutations`,
      registered.queuePath, `${replicaPath}/ttl_mutation_done`, publishedPath(registered, 'insert'), publishedPath(registered, 'merge'),
    ].map((path) => this.keeper.ensurePath(path)));
    await this.keeper.createPersistent(registered.logStatePath, jsonData(EMPTY_LOG_STATE));
    await this.keeper.createPersistent(pointerPath, Buffer.from('-1', 'utf8'));
    await this.keeper.createPersistent(pullPointerPath, (await this.keeper.getData(pointerPath)).data);

    const { database, name } = registered.metadata;
    registered.metadata = await this.store.describeTable(database, name);
    const shared = (await this.keeper.getData(`${root}/metadata`)).data;
    // A newer definition comes with the log, together with the parts that fit to it.
    if (!isNewer(shared, registered.metadata) && !matchesSchema(shared, registered.metadata)) {
      const ttl = definitionVersion(shared) === 0 ? sharedTtlRules(shared, registered.metadata) : undefined;
      if (ttl === undefined) throw wrongSchema(shared, registered);
      await this.store.applyReplicatedTableTtl(database, name, ttl);
      registered.metadata = await this.store.describeTable(database, name);
    }
    registered.isPrepared = true;
  }

  private async showActive(registered: RegisteredTable): Promise<void> {
    const path = `${registered.replicaPath}/is_active`;
    const active: ActiveReplica = { ...this.ownAddress(registered), token: registered.token };
    for (;;) {
      try {
        if (await this.keeper.tryCreateEphemeral(path, jsonData(active))) return;
        const node = await this.keeper.getData(path);
        const other = JSON.parse(node.data.toString('utf8')) as Partial<ActiveReplica>;
        if (other.token === registered.token && node.stat.ephemeralOwner === this.keeper.sessionId) return;
        // A server that was killed leaves its node behind until its session ends. This server has its address now.
        if (other.token !== registered.token && (other.host !== active.host || other.port !== active.port)) {
          throw new ClickHouseError('REPLICA_IS_ALREADY_ACTIVE', `Replica ${registered.replicaPath} appears to be already active. ` +
            `If you're sure it's not, try again in a minute or remove znode ${path} manually`);
        }
        await this.keeper.delete(path, node.stat.version);
      } catch (error) {
        const code = zookeeperErrorCode(error);
        if (code !== ZOOKEEPER_NO_NODE && code !== ZOOKEEPER_BAD_VERSION) throw error;
        if (await this.keeper.exists(registered.replicaPath) === undefined) {
          registered.isPrepared = false;
          throw missingReplica(registered);
        }
      }
    }
  }

  private async createReplica(registered: RegisteredTable): Promise<void> {
    const { root, replicaPath, metadata } = registered;
    const deadline = Date.now() + REPLICATION_CREATE_TIMEOUT_MS;
    for (;;) {
      await this.createSharedNodes(root, [
        { kind: 'create', path: `${root}/metadata`, data: Buffer.from(sharedDefinition(metadata), 'utf8') },
        { kind: 'create', path: `${root}/log` },
        { kind: 'create', path: `${root}/log_state`, data: jsonData(EMPTY_LOG_STATE) },
        { kind: 'create', path: `${root}/blocks` },
      ]);
      try {
        await this.createReplicaNodes(registered, -1);
        return;
      } catch (error) {
        const code = zookeeperErrorCode(error);
        if (code === ZOOKEEPER_NODE_EXISTS) throw new ClickHouseError('REPLICA_ALREADY_EXISTS', `Replica ${replicaPath} already exists.`);
        // The last other replica was dropped in between, and the table with it.
        if (code !== ZOOKEEPER_NO_NODE || Date.now() >= deadline) throw error;
      }
    }
  }

  private async createReplicaNodes(registered: RegisteredTable, pointer: number, hasParts = false): Promise<void> {
    const { root, replicaPath, token } = registered;
    const creatorPath = `${replicaPath}/creator_info`;
    const data = Buffer.from(String(pointer), 'utf8');
    for (;;) {
      const shared = (await this.keeper.getData(`${root}/metadata`)).data;
      // The files of columns can have other names in a table that was altered. A new replica gets them with the first parts.
      const fits = hasParts ? isNewer(shared, registered.metadata) || matchesSchema(shared, registered.metadata) : matchesSchema(shared, registered.metadata, false);
      if (!fits) throw wrongSchema(shared, registered);
      try {
        await this.keeper.transaction([
          { kind: 'create', path: replicaPath },
          { kind: 'create', path: creatorPath, data: Buffer.from(token, 'utf8') },
          { kind: 'create', path: registered.pointerPath, data },
          { kind: 'create', path: registered.pullPointerPath, data },
          { kind: 'create', path: registered.queuePath },
          { kind: 'create', path: `${replicaPath}/ttl_mutation_done` },
          { kind: 'create', path: publishedPath(registered, 'insert') },
          { kind: 'create', path: publishedPath(registered, 'merge') },
        ]);
        return;
      } catch (error) {
        const exists = zookeeperErrorCode(error) === ZOOKEEPER_NODE_EXISTS;
        if (!exists && !isConnectionError(error)) throw error;
        // An attempt without an answer can have worked.
        const creator = await this.dataIfExists(creatorPath);
        if (creator?.data.toString('utf8') === token) return;
        if (exists) throw error;
      }
    }
  }

  /**
   * Creates what the replicas share, unless it is there. All of it appears at once, so that nobody finds half a table.
   * `nodes` are the ones with a content.
   */
  private async createSharedNodes(root: string, nodes: readonly ZooKeeperTransactionOperation[]): Promise<boolean> {
    const deadline = Date.now() + REPLICATION_CREATE_TIMEOUT_MS;
    const lock = `${root}/${DROP_LOCK}`;
    const create = (name: string): ZooKeeperTransactionOperation => ({ kind: 'create', path: `${root}/${name}` });
    for (;;) {
      if (await this.keeper.exists(`${root}/replicas`) !== undefined) return false;
      await this.keeper.ensurePath(root);
      try {
        await this.keeper.transaction([
          { kind: 'create', path: lock }, ...nodes, create('blocks/deduplication'), create('blocks/deduplication/log'), create('merge_locks'),
          create('operation_locks'), create('ttl_mutations'), create('replicas'), { kind: 'delete', path: lock },
        ]);
        return true;
      } catch (error) {
        const code = zookeeperErrorCode(error);
        if (code !== ZOOKEEPER_NODE_EXISTS && code !== ZOOKEEPER_NO_NODE && !isConnectionError(error) || Date.now() >= deadline) throw error;
        // Something is left of a table that was dropped, or somebody is dropping it now.
        if (code === ZOOKEEPER_NODE_EXISTS) await this.removeSharedNodes(root);
      }
    }
  }

  /** Removes a table without replicas. */
  private async removeSharedNodes(root: string): Promise<void> {
    const lock = `${root}/${DROP_LOCK}`;
    try {
      if (!await this.keeper.tryCreateEphemeral(lock)) {
        await sleep(REPLICATION_LOCK_RETRY_MS);
        return;
      }
      if (await this.keeper.exists(`${root}/replicas`) === undefined) {
        for (const name of SHARED_NODES) await this.keeper.deleteTree(`${root}/${name}`);
        await this.keeper.transaction([{ kind: 'delete', path: lock }, { kind: 'delete', path: root }]);
        return;
      }
    } catch (error) {
      const code = zookeeperErrorCode(error);
      if (code === ZOOKEEPER_NO_NODE) return;
      if (code !== ZOOKEEPER_NOT_EMPTY) throw error;
    }
    // Something else is kept under this path as well, or the table has replicas again.
    await this.keeper.deleteTree(lock);
  }

  private async removeReplica({ root, replica }: ReplicaName): Promise<void> {
    await this.keeper.deleteTree(`${root}/replicas/${replica}`);
    try {
      await this.keeper.delete(`${root}/replicas`);
    } catch (error) {
      const code = zookeeperErrorCode(error);
      if (code === ZOOKEEPER_NOT_EMPTY) return;
      if (code !== ZOOKEEPER_NO_NODE) throw error;
    }
    await this.removeSharedNodes(root);
  }

  /** Forgets the replica of a dropped table, and with the last one the whole table. */
  async dropReplica(metadata: TableMetadata): Promise<void> {
    const dropped = { root: metadata.replicationPath!, replica: metadata.replicaName! };
    try {
      await this.removeReplica(dropped);
    } catch (error) {
      if (!isConnectionError(error)) throw error;
      this.droppedReplicas.add(dropped);
      this.reportFailure(error);
    }
  }

  /** SYSTEM DROP REPLICA: forgets a replica whose server is gone for good. */
  async dropLostReplica(root: string, replica: string): Promise<void> {
    const path = `${root}/replicas/${replica}`;
    if (await this.keeper.exists(`${path}/is_active`) !== undefined) {
      throw new ClickHouseError('TABLE_WAS_NOT_DROPPED', `Can't drop replica: ${replica}, because it's active`);
    }
    if (await this.keeper.exists(path) !== undefined) await this.removeReplica({ root, replica });
  }

  async isTablePath(root: string): Promise<boolean> {
    return await this.keeper.exists(`${root}/replicas`) !== undefined;
  }

  /** SYSTEM RESTART REPLICA */
  async restartReplica(metadata: TableMetadata): Promise<void> {
    const registered = this.foundTable(metadata);
    await this.runReplicationTask(registered.key, async () => {
      registered.isPrepared = false;
      registered.isActive = false;
      try {
        await this.activate(registered);
      } catch (error) {
        // The table is there, and can be read until the reason is gone.
        if (!isTemporary(error)) throw error;
        this.reportFailure(error);
      }
    });
    this.pollSoon(registered.key);
  }

  /** SYSTEM RESTORE REPLICA: writes a table to Keeper again after Keeper has lost it. */
  async restoreReplica(metadata: TableMetadata): Promise<void> {
    const registered = this.foundTable(metadata);
    if (registered.isPrepared && registered.refusal === undefined) throw new ClickHouseError('BAD_ARGUMENTS', 'Replica must be readonly.');
    await this.runReplicationTask(registered.key, async () => {
      const { root, replicaPath } = registered;
      if (await this.keeper.exists(replicaPath) !== undefined) {
        throw new ClickHouseError('BAD_ARGUMENTS', `Replica path is present at ${replicaPath} - nothing to restore. ` +
          'If you are sure that metadata is lost and that replica path contains some garbage, then use SYSTEM DROP REPLICA query first');
      }
      const parts = await this.store.activePartNames(metadata.database, metadata.name);
      const { block, dataVersion } = this.store.nextPartNumbers(parts);
      const definition = sharedDefinition(metadata);
      const start: ReplicationLogEntry = { kind: 'metadata', database: metadata.database, table: metadata.name, parts: [],
        createdAt: Date.now(), source: this.ownSource(registered) };
      const isFirst = await this.createSharedNodes(root, [
        { kind: 'create', path: `${root}/metadata`, data: Buffer.from(definition, 'utf8') },
        { kind: 'create', path: `${root}/log` },
        // Replicas that come later take over the parts of the log state, since they did not read this entry.
        { kind: 'create', path: `${root}/log/entry-`, data: jsonData(start), mode: 'persistentSequential' },
        { kind: 'create', path: `${root}/log_state`, data: jsonData({ pointer: 0, parts, definition } satisfies LogState) },
        { kind: 'create', path: `${root}/blocks` },
        { kind: 'create', path: `${root}/blocks/next_block`, data: Buffer.from(String(block), 'utf8') },
        { kind: 'create', path: `${root}/blocks/next_data_version`, data: Buffer.from(String(dataVersion), 'utf8') },
      ]);
      if (!isFirst) await this.checkPartsAreShared(registered, parts);
      await this.createReplicaNodes(registered, isFirst ? 0 : -1, true);
      this.importedTableMutations.delete(registered.key);
      this.acknowledgedTableMutations.delete(registered.key);
      registered.applied.clear();
      registered.isPrepared = false;
      await this.activate(registered);
    });
    this.pollSoon(registered.key);
  }

  /** Another replica was restored first. This one takes over its parts, which must not lose rows. */
  private async checkPartsAreShared(registered: RegisteredTable, parts: readonly string[]): Promise<void> {
    const known = new Set(readLogState((await this.keeper.getData(registered.logStatePath)).data).parts);
    for (const { name } of numberedNames(await this.keeper.getChildren(registered.logPath), 'entry-')) {
      const entry = readLogEntry((await this.keeper.getData(`${registered.logPath}/${name}`)).data);
      for (const part of [...entry.parts, ...entry.replacedParts ?? []]) known.add(part);
    }
    const others = parts.filter((part) => !known.has(part));
    if (others.length === 0) return;
    throw new ClickHouseError('BAD_ARGUMENTS', `Only this replica has the parts ${others.slice(0, 10).join(', ')}` +
      `${others.length > 10 ? ` and ${others.length - 10} more` : ''}. Copy the rows that are missing in the other replicas, then drop the table and create it again`);
  }

  private async dataIfExists(path: string): Promise<ZooKeeperNodeData | undefined> {
    try {
      return await this.keeper.getData(path);
    } catch (error) {
      if (zookeeperErrorCode(error) === ZOOKEEPER_NO_NODE) return undefined;
      throw error;
    }
  }

  private ownSource({ metadata }: RegisteredTable): ReplicationLogEntry['source'] {
    return { replicaName: metadata.replicaName!, host: this.options.host, port: this.options.port };
  }

  private ownAddress({ metadata: { database, name: table } }: RegisteredTable): PartSource {
    return { host: this.options.host, port: this.options.port, database, table };
  }

  async unregisterTable(database: string, table: string): Promise<void> {
    const key = tableKey(database, table);
    const registered = this.registeredTables.get(key);
    if (registered === undefined) return;
    this.registeredTables.delete(key);
    this.pollingTables.delete(key);
    this.waitingPolls.delete(key);
    this.changedTables.delete(key);
    await this.pollTasks.get(key)?.catch(() => undefined);
    try {
      const active = await this.dataIfExists(`${registered.replicaPath}/is_active`);
      if (active !== undefined && (JSON.parse(active.data.toString('utf8')) as Partial<ActiveReplica>).token === registered.token) {
        await this.keeper.deleteTree(`${registered.replicaPath}/is_active`);
      }
    } catch (error) {
      // The table stays as it is.
      this.registeredTables.set(key, registered);
      this.schedulePolling(key);
      throw error;
    }
    this.pollFailureCounts.delete(key);
    this.reportedFailures.delete(key);
    this.lastQueueUpdates.delete(key);
    this.queueUpdateErrors.delete(key);
    this.readonlySince.delete(key);
    this.importedTableMutations.delete(key);
    this.acknowledgedTableMutations.delete(key);
    for (const attempt of this.queueAttempts.keys()) {
      if (attempt.startsWith(key + '/')) this.queueAttempts.delete(attempt);
    }
  }

  async allocateBlockNumber(metadata: TableMetadata, _partitionId: string): Promise<number> {
    const path = metadata.replicationPath;
    if (path === undefined) throw new Error('ReplicatedMergeTree table has no Keeper path');
    return this.keeper.incrementCounter(`${path}/blocks/next_block`);
  }

  async allocateDataVersion(metadata: TableMetadata): Promise<number> {
    const path = metadata.replicationPath;
    if (path === undefined) throw new Error('ReplicatedMergeTree table has no Keeper path');
    return this.keeper.incrementCounter(`${path}/blocks/next_data_version`, 1);
  }

  async acquireInsert(metadata: TableMetadata): Promise<void> {
    const registered = this.registeredTable(metadata);
    const key = tableKey(metadata.database, metadata.name);
    const leasePath = await this.acquireQueuedLease(registered, registered.operationLockPath, 'insert');
    this.operationLeases.set(key, leasePath);
    try {
      const hasSharedDefinition = async (): Promise<boolean> => {
        const current = await this.store.describeTable(metadata.database, metadata.name);
        return isCurrent((await this.keeper.getData(`${metadata.replicationPath}/metadata`)).data, current);
      };
      if (!await hasSharedDefinition()) {
        await this.pollTable(key);
        if (!await hasSharedDefinition()) throw new Error('Replicated table metadata is waiting for the replication queue');
      }
    } catch (error) {
      await this.releaseInsert(metadata);
      throw error;
    }
  }

  async releaseInsert(metadata: TableMetadata): Promise<void> {
    await this.releaseLease(metadata, this.operationLeases);
  }

  async knownInserts(metadata: TableMetadata, keys: readonly string[]): Promise<ReadonlySet<string>> {
    const registered = this.registeredTable(metadata);
    if (this.operationLeases.get(tableKey(metadata.database, metadata.name)) === undefined) {
      throw new NotPublishedError('Keeper session ended during the INSERT');
    }
    if (registered.insertsUntilPruning <= 0) {
      await this.pruneInsertDeduplicationLog(registered);
      registered.insertsUntilPruning = INSERTS_BETWEEN_PRUNING;
    }
    registered.insertsUntilPruning -= keys.length;
    const nodes = await Promise.all(keys.map((key) => this.keeper.exists(`${registered.deduplicationPath}/${key}`)));
    return new Set(keys.filter((_, index) => nodes[index] !== undefined));
  }

  async publishParts(metadata: TableMetadata, parts: readonly string[], inserts: readonly RememberedInsert[]): Promise<void> {
    if (parts.length === 0) return;
    const registered = this.registeredTable(metadata);
    const operationLease = this.operationLeases.get(tableKey(metadata.database, metadata.name));
    if (operationLease === undefined) throw new NotPublishedError('Keeper session ended during the INSERT');
    const entry: ReplicationLogEntry = {
      kind: 'insert', database: metadata.database, table: metadata.name, parts, source: this.ownSource(registered),
    };
    await this.publishWithLeases(registered, entry, [operationLease], inserts.flatMap((insert) => [
      { kind: 'create', path: `${registered.deduplicationPath}/${insert.key}`, data: Buffer.from(String(insert.block ?? ''), 'utf8') },
      { kind: 'create', path: `${registered.deduplicationLogPath}/entry-`, data: Buffer.from(insertText(insert), 'utf8'), mode: 'persistentSequential' },
    ]));
  }

  async acquireMerge(metadata: TableMetadata): Promise<boolean> {
    const registered = this.registeredTables.get(tableKey(metadata.database, metadata.name));
    if (registered === undefined) return false;
    if (!await this.allReplicasCaughtUp(registered)) return false;
    const key = tableKey(metadata.database, metadata.name);
    if (this.mergeLeases.has(key)) return false;
    const leasePath = await this.tryAcquireQueuedLease(registered, registered.mergeLockPath, 'merge');
    if (leasePath === undefined) return false;
    this.mergeLeases.set(key, leasePath);
    try {
      const shared = await this.keeper.getData(`${metadata.replicationPath}/metadata`);
      if (isCurrent(shared.data, metadata) && await this.allReplicasCaughtUp(registered) &&
          !await this.hasPendingTableMutations(registered)) return true;
    } catch (error) {
      await this.releaseMerge(metadata);
      throw error;
    }
    await this.releaseMerge(metadata);
    return false;
  }

  async acquireMutation(metadata: TableMetadata): Promise<void> {
    const registered = this.registeredTable(metadata);
    const key = tableKey(metadata.database, metadata.name);
    const operationLease = await this.acquireQueuedLease(registered, registered.operationLockPath, 'mutation');
    this.operationLeases.set(key, operationLease);
    let mergeLeaseAcquired = false;
    try {
      const mergeLease = await this.acquireQueuedLease(registered, registered.mergeLockPath, 'mutation');
      this.mergeLeases.set(key, mergeLease);
      mergeLeaseAcquired = true;
      await this.pollTable(key);
      if (!await this.localReplicaCaughtUp(registered)) {
        throw new Error('Replicated mutation is waiting for the local replication queue');
      }
    } catch (error) {
      try {
        if (mergeLeaseAcquired) await this.releaseMerge(metadata);
      } finally {
        await this.releaseInsert(metadata);
      }
      throw error;
    }
  }

  async releaseMutation(metadata: TableMetadata): Promise<void> {
    const released = await Promise.allSettled([this.releaseMerge(metadata), this.releaseInsert(metadata)]);
    for (const result of released) if (result.status === 'rejected') throw result.reason;
    if (!this.closed) {
      await this.store.scheduleMergeIfNeeded(metadata.database, metadata.name);
    }
  }

  async waitForReplicas(metadata: TableMetadata): Promise<void> {
    const registered = this.registeredTable(metadata);
    const key = tableKey(metadata.database, metadata.name);
    const deadline = Date.now() + REPLICATION_SYNC_TIMEOUT_MS;
    for (let attempt = 0; !this.closed; attempt += 1) {
      await this.pollTable(key);
      if (await this.allReplicasCaughtUp(registered)) return;
      if (Date.now() >= deadline) {
        throw new ClickHouseError('TIMEOUT_EXCEEDED', `Timed out waiting for ReplicatedMergeTree replicas on ${metadata.database}.${metadata.name}`);
      }
      await sleep(waitingTime(attempt));
    }
    throw stopped();
  }

  async waitForPublishedMutation(metadata: TableMetadata, sequence: number, onlyActive: boolean): Promise<void> {
    const registered = this.registeredTable(metadata);
    const replicasPath = `${metadata.replicationPath}/replicas`;
    const replicas = await this.keeper.getChildren(replicasPath);
    for (let attempt = 0; !this.closed && this.registeredTables.get(tableKey(metadata.database, metadata.name)) === registered; attempt += 1) {
      let pending = false;
      const inactive: string[] = [];
      for (const replica of replicas) {
        if (replica === metadata.replicaName) continue;
        const path = `${replicasPath}/${replica}`;
        if ((await this.pointerIfExists(`${path}/log_pointer`) ?? -1) >= sequence) continue;
        if (await this.keeper.exists(`${path}/is_active`) === undefined) {
          if (await this.keeper.exists(path) === undefined) continue;
          if (!onlyActive) inactive.push(replica);
          continue;
        }
        pending = true;
      }
      if (inactive.length > 0) {
        throw new ClickHouseError('UNFINISHED', `Mutation is unfinished because replicas are inactive: ${inactive.join(', ')}`);
      }
      if (!pending) return;
      await sleep(waitingTime(attempt));
    }
    throw stopped();
  }

  async waitForReplicatedTableMutation(metadata: TableMetadata, id: string, onlyActive: boolean): Promise<void> {
    if (!/^mutation_\d+\.txt$/.test(id)) throw new Error('Invalid replicated mutation identifier');
    const registered = this.registeredTable(metadata);
    const key = tableKey(metadata.database, metadata.name);
    await this.acknowledgeTableMutations(registered, [id]);
    const replicasPath = `${metadata.replicationPath}/replicas`;
    const replicas = await this.keeper.getChildren(replicasPath);
    for (let attempt = 0; !this.closed && this.registeredTables.get(key) === registered; attempt += 1) {
      if (await this.keeper.exists(`${metadata.replicationPath}/ttl_mutations/${id}`) === undefined) {
        throw new ClickHouseError('UNFINISHED', `Mutation ${id} was killed`);
      }
      let pending = false;
      const inactive: string[] = [];
      for (const replica of replicas) {
        const path = `${replicasPath}/${replica}`;
        if (await this.keeper.exists(`${path}/ttl_mutation_done/${id}`) !== undefined) continue;
        if (await this.keeper.exists(`${path}/is_active`) === undefined) {
          if (await this.keeper.exists(path) === undefined) continue;
          if (!onlyActive) inactive.push(replica);
          continue;
        }
        pending = true;
      }
      if (inactive.length > 0) {
        throw new ClickHouseError('UNFINISHED', `Mutation ${id} is unfinished because replicas are inactive: ${inactive.join(', ')}`);
      }
      if (!pending) return;
      await sleep(waitingTime(attempt));
    }
    throw stopped();
  }

  resumeTable(database: string, table: string): void {
    const key = tableKey(database, table);
    if (!this.running || !this.registeredTables.has(key)) return;
    void this.pollTable(key).catch((error: unknown) => this.reportFailure(error));
  }

  async syncReplica(
    metadata: TableMetadata,
    mode: SyncReplicaMode,
    sourceReplicas: readonly string[] | undefined,
    timeoutMs: number,
  ): Promise<void> {
    const registered = this.registeredTable(metadata);
    const key = tableKey(metadata.database, metadata.name);
    const targets = await this.runReplicationTask(key, async () => {
      await this.pullLogs(registered, true);
      let replicas: readonly string[] | undefined;
      if (sourceReplicas !== undefined) {
        replicas = await this.keeper.getChildren(`${metadata.replicationPath}/replicas`);
        for (const source of sourceReplicas) {
          if (!replicas.includes(source)) throw new Error(`Replica ${source} does not exist`);
        }
      }
      if (mode === 'PULL') return new Set<string>();
      const names = await this.queueEntries(registered);
      const result = new Set<string>();
      /** Entries that only have to be done if others need a definition that comes with them or after them, or attach what they detach. */
      const skipped: string[] = [];
      let needed = 0;
      for (const entry of names) {
        if (mode === 'LIGHTWEIGHT') {
          const data = await this.keeper.getData(`${registered.queuePath}/${entry.name}`);
          const log = readLogEntry(data.data);
          if (log.kind === 'merge' || log.kind === 'mutation' || log.kind === 'metadata' ||
              sourceReplicas !== undefined && sourceReplicas.length > 0 &&
              !sourceReplicas.includes(log.source.replicaName) && replicas?.includes(log.source.replicaName)) {
            skipped.push(entry.name);
            if (log.definition !== undefined) needed = skipped.length;
            continue;
          }
          if (log.attached !== undefined) needed = skipped.length;
        }
        for (const name of skipped.splice(0, needed)) result.add(name);
        needed = 0;
        result.add(entry.name);
      }
      return result;
    });
    if (mode === 'PULL' || targets.size === 0) return;
    const deadline = Date.now() + timeoutMs;
    while (!this.closed && this.registeredTables.get(key) === registered) {
      if (Date.now() >= deadline) break;
      const attempt = await beforeDeadline(this.runReplicationTask(key, async () => {
        const current = await this.queueEntries(registered);
        const pending = mode === 'STRICT' ? current.length > 0 : current.some((entry) => targets.has(entry.name));
        if (!pending) return true;
        try {
          await this.processQueue(registered, mode === 'STRICT' ? undefined : targets);
        } catch {
          // Queue entries remain in Keeper and can be retried until the deadline.
        }
        const remaining = await this.queueEntries(registered);
        return mode === 'STRICT' ? remaining.length === 0 : !remaining.some((entry) => targets.has(entry.name));
      }), deadline);
      if (!attempt.completed) break;
      if (attempt.value) return;
      const remaining = deadline - Date.now();
      if (remaining > 0) await sleep(Math.min(100, remaining));
    }
    if (this.closed || this.registeredTables.get(key) !== registered) {
      throw new Error('Replica was stopped while synchronizing');
    }
    throw new Error(`SYNC REPLICA ${metadata.database}.${metadata.name}: command timed out. See the receive_timeout setting`);
  }

  async catalogQueue(metadata: TableMetadata): Promise<readonly Readonly<Record<string, ColumnValue>>[]> {
    const registered = this.registeredTables.get(tableKey(metadata.database, metadata.name));
    if (registered === undefined || !this.keeper.isConnected || registered.refusal !== undefined) return [];
    return (await this.queueSnapshot(registered)).map((item, position) => ({
      database: metadata.database, table: metadata.name, replica_name: metadata.replicaName!,
      position, node_name: item.name, type: queueType(item.entry), create_time: seconds(item.createdAt),
      required_quorum: 0, source_replica: item.entry.source.replicaName,
      new_part_name: item.entry.parts[0] ?? '', parts_to_merge: item.entry.replacedParts ?? [],
      is_detach: 0, is_currently_executing: Number(item.attempt?.executing ?? false),
      num_tries: item.attempt?.tries ?? 0, last_exception: item.attempt?.lastException ?? '',
      last_exception_time: seconds(item.attempt?.lastExceptionTime ?? 0),
      last_attempt_time: seconds(item.attempt?.lastAttemptTime ?? 0), num_postponed: item.attempt?.postponed ?? 0,
      postpone_reason: item.attempt?.postponeReason ?? '', last_postpone_time: seconds(item.attempt?.lastPostponeTime ?? 0),
      merge_type: item.entry.kind === 'merge' ? item.entry.ttl === undefined ? 'Regular' : 'TTLDelete' : '',
    }));
  }

  async catalogReplica(metadata: TableMetadata): Promise<Readonly<Record<string, ColumnValue>> | undefined> {
    const key = tableKey(metadata.database, metadata.name);
    const registered = this.registeredTables.get(key);
    if (registered === undefined) return undefined;
    let queue: readonly QueueSnapshotEntry[] = [];
    let active: readonly (readonly [string, number])[] = [];
    let logMax = 0;
    let pulled = -1;
    let error = registered.refusal ?? '';
    try {
      if (!this.keeper.isConnected) throw new Error('There is no connection to Keeper');
      queue = await this.queueSnapshot(registered);
      pulled = await this.readPointer(registered.pullPointerPath);
      const log = await this.keeper.getChildren(registered.logPath);
      logMax = log.reduce((max, name) => Math.max(max, sequenceOf(name, 'entry-') ?? 0), 0);
      const replicasPath = `${metadata.replicationPath}/replicas`;
      const replicas = await this.keeper.getChildren(replicasPath);
      active = await Promise.all(replicas.map(async (replica): Promise<readonly [string, number]> =>
        [replica, Number(await this.keeper.exists(`${replicasPath}/${replica}/is_active`) !== undefined)]));
    } catch (cause) {
      error = messageOf(cause);
    }
    const readonly = !this.running || !registered.isPrepared || error !== '';
    if (!readonly) this.readonlySince.delete(key);
    else if (!this.readonlySince.has(key)) this.readonlySince.set(key, Date.now());
    const oldest = (kind?: 'insert' | 'merge' | 'mutation'): QueueSnapshotEntry | undefined =>
      queue.filter((item) => kind === undefined || (item.entry.kind ?? 'insert') === kind)
        .reduce<QueueSnapshotEntry | undefined>((first, item) =>
          first === undefined || item.createdAt < first.createdAt ? item : first, undefined);
    const inserts = queue.filter((item) => (item.entry.kind ?? 'insert') === 'insert');
    const merges = queue.filter((item) => item.entry.kind === 'merge');
    const mutations = queue.filter((item) => item.entry.kind === 'mutation');
    const oldestTime = oldest()?.createdAt ?? 0;
    const readonlyAt = this.readonlySince.get(key);
    return {
      database: metadata.database, table: metadata.name, uuid: '00000000-0000-0000-0000-000000000000',
      engine: metadata.engine, is_leader: Number(!readonly), can_become_leader: 1, is_readonly: Number(readonly),
      readonly_start_time: readonlyAt === undefined ? null : seconds(readonlyAt), is_session_expired: Number(!registered.isActive),
      future_parts: queue.filter((item) => item.attempt?.executing).length, parts_to_check: 0,
      zookeeper_name: 'default', zookeeper_path: metadata.replicationPath!, replica_name: metadata.replicaName!,
      replica_path: `${metadata.replicationPath}/replicas/${metadata.replicaName}`, columns_version: 0,
      queue_size: queue.length, inserts_in_queue: inserts.length, merges_in_queue: merges.length,
      part_mutations_in_queue: mutations.length, queue_oldest_time: seconds(oldestTime),
      inserts_oldest_time: seconds(oldest('insert')?.createdAt ?? 0),
      merges_oldest_time: seconds(oldest('merge')?.createdAt ?? 0),
      part_mutations_oldest_time: seconds(oldest('mutation')?.createdAt ?? 0),
      oldest_part_to_get: oldest('insert')?.entry.parts[0] ?? '',
      oldest_part_to_merge_to: oldest('merge')?.entry.parts[0] ?? '',
      oldest_part_to_mutate_to: oldest('mutation')?.entry.parts[0] ?? '',
      log_max_index: BigInt(logMax), log_pointer: BigInt(pulled + 1),
      last_queue_update: seconds(this.lastQueueUpdates.get(key) ?? 0),
      absolute_delay: BigInt(oldestTime === 0 ? 0 : Math.max(0, seconds(Date.now()) - seconds(oldestTime))),
      total_replicas: active.length, active_replicas: active.reduce((count, [, value]) => count + value, 0),
      lost_part_count: BigInt(registered.lostParts), last_queue_update_exception: this.queueUpdateErrors.get(key) ?? '',
      zookeeper_exception: error, replica_is_active: active.map(([name, value]) => [name, value]),
      readonly_duration: readonlyAt === undefined ? null : BigInt(Math.max(0, seconds(Date.now()) - seconds(readonlyAt))),
    };
  }

  private async queueSnapshot(registered: RegisteredTable): Promise<readonly QueueSnapshotEntry[]> {
    const key = tableKey(registered.metadata.database, registered.metadata.name);
    const entries = await this.queueEntries(registered);
    const snapshots = await Promise.all(entries.map(async ({ name }): Promise<QueueSnapshotEntry | undefined> => {
      const path = `${registered.queuePath}/${name}`;
      try {
        const node = await this.keeper.getData(path);
        const entry = readLogEntry(node.data);
        const attempt = this.queueAttempts.get(`${key}/${name}`);
        return { name, entry, createdAt: entry.createdAt ?? node.stat.createdAt,
          ...(attempt === undefined ? {} : { attempt: { ...attempt } }) };
      } catch (error) {
        if (await this.keeper.exists(path) === undefined) return undefined;
        throw error;
      }
    }));
    return snapshots.filter((item): item is QueueSnapshotEntry => item !== undefined);
  }

  async releaseMerge(metadata: TableMetadata): Promise<void> {
    await this.releaseLease(metadata, this.mergeLeases);
  }

  async publishMerge(
    metadata: TableMetadata,
    replacedParts: readonly string[],
    parts: readonly PartMetadata[],
    ttl?: ReplicatedTtlMerge,
  ): Promise<number> {
    const registered = this.registeredTable(metadata);
    const mergeLease = this.mergeLeases.get(tableKey(metadata.database, metadata.name));
    if (mergeLease === undefined) throw new Error('Replicated merge is missing its Keeper merge lease');
    const entry: ReplicationLogEntry = {
      kind: 'merge',
      database: metadata.database,
      table: metadata.name,
      parts: parts.map((part) => part.name),
      replacedParts,
      ...(ttl === undefined ? {} : { ttl }),
      source: this.ownSource(registered),
    };
    return this.publishWithLeases(registered, entry, [mergeLease]);
  }

  async publishMutation(
    metadata: TableMetadata,
    replacedParts: readonly string[],
    parts: readonly PartMetadata[],
    ttlMutationId?: string,
    partial?: true,
  ): Promise<number | void> {
    if (replacedParts.length === 0) return;
    const registered = this.registeredTable(metadata);
    const key = tableKey(metadata.database, metadata.name);
    const operationLease = this.operationLeases.get(key);
    const mergeLease = this.mergeLeases.get(key);
    if (operationLease === undefined || mergeLease === undefined) {
      throw new NotPublishedError('Keeper session ended during the mutation or merge');
    }
    const entry: ReplicationLogEntry = {
      kind: 'mutation',
      database: metadata.database,
      table: metadata.name,
      parts: parts.map((part) => part.name),
      replacedParts,
      ...(ttlMutationId === undefined ? {} : { ttlMutationId }),
      ...(partial === undefined ? {} : { partialMutation: partial }),
      source: this.ownSource(registered),
    };
    const mutationPath = ttlMutationId === undefined ? [] : [`${metadata.replicationPath}/ttl_mutations/${ttlMutationId}`];
    return this.publishWithLeases(registered, entry, [operationLease, mergeLease, ...mutationPath]);
  }

  async cancelTableMutation(metadata: TableMetadata, id: string): Promise<void> {
    if (!/^mutation_\d+\.txt$/.test(id)) throw new Error('Invalid replicated mutation identifier');
    this.registeredTable(metadata);
    const path = `${metadata.replicationPath}/ttl_mutations/${id}`;
    try {
      await this.keeper.delete(path);
    } catch (error) {
      if (await this.keeper.exists(path) !== undefined) throw error;
    }
  }

  async enqueueTableMutation(metadata: TableMetadata, mutation: ReplicatedTableMutation): Promise<void> {
    const registered = this.registeredTable(metadata);
    const key = tableKey(metadata.database, metadata.name);
    const operationLease = this.operationLeases.get(key);
    const mergeLease = this.mergeLeases.get(key);
    if (operationLease === undefined || mergeLease === undefined ||
        !/^mutation_\d+\.txt$/.test(mutation.id) || mutation.id !== `mutation_${mutation.cutoff}.txt`) {
      throw new Error('Replicated mutation is missing its Keeper leases or identifier');
    }
    await this.keeper.transaction([
      { kind: 'check', path: operationLease },
      { kind: 'check', path: mergeLease },
      { kind: 'create', path: `${metadata.replicationPath}/ttl_mutations/${mutation.id}`,
        data: Buffer.from(JSON.stringify(mutation), 'utf8') },
    ]);
  }

  async publishChange(
    metadata: TableMetadata, { next, replacedParts, parts, removedIndexes, detached, attached, forgotten }: ReplicatedChange,
  ): Promise<number | undefined> {
    const registered = this.registeredTable(metadata);
    const leases = [this.operationLeases.get(registered.key), this.mergeLeases.get(registered.key)].filter((lease) => lease !== undefined);
    if (leases.length < 2) throw new NotPublishedError('Keeper session ended during the change of the table');
    const operations: ZooKeeperTransactionOperation[] = [];
    let definition: string | undefined;
    try {
      if (next !== undefined) {
        const path = `${registered.root}/metadata`;
        const previous = await this.keeper.getData(path);
        if (!isCurrent(previous.data, metadata)) throw new Error('Replicated table metadata changed');
        definition = sharedDefinition(next);
        operations.push({ kind: 'setData', path, data: Buffer.from(definition, 'utf8'), version: previous.stat.version });
      }
      if (forgotten !== undefined) operations.push(...await this.forgetInserts(registered, forgotten));
    } catch (error) {
      throw new NotPublishedError(error);
    }
    if (definition === undefined && replacedParts.length + parts.length === 0) {
      if (operations.length > 0) await this.keeper.transaction([...leases.map((path) => ({ kind: 'check' as const, path })), ...operations]);
      return undefined;
    }
    const entry: ReplicationLogEntry = {
      kind: definition !== undefined ? 'metadata' : replacedParts.length > 0 ? 'mutation' : 'insert',
      database: metadata.database, table: metadata.name, parts, ...(replacedParts.length === 0 ? {} : { replacedParts }),
      ...(definition === undefined ? {} : { definition }), ...(removedIndexes === undefined ? {} : { removedIndexes }),
      ...(detached === undefined ? {} : { detached }), ...(attached === undefined ? {} : { attached }), source: this.ownSource(registered),
    };
    try {
      return await this.publishWithLeases(registered, entry, leases, operations);
    } catch (error) {
      // Keeper has refused all of it.
      throw error instanceof ZooKeeperError && !isConnectionError(error) ? new NotPublishedError(error) : error;
    }
  }

  /** What removes the nodes of forgotten inserts. A transaction has a limit, so the ones beyond it go first. */
  private async forgetInserts({ deduplicationPath }: RegisteredTable, forgotten: ForgottenInserts): Promise<readonly ZooKeeperTransactionOperation[]> {
    const keys = (await this.keeper.getChildren(deduplicationPath)).filter((name) => name !== 'log' && isInForgottenPartition(forgotten, name));
    const operations: ZooKeeperTransactionOperation[] = [];
    await Promise.all(keys.map(async (key) => {
      const path = `${deduplicationPath}/${key}`;
      if (isForgotten(forgotten, { key }) || isForgotten(forgotten, { key, ...insertBlock(await this.dataIfExists(path)) })) operations.push({ kind: 'delete', path });
    }));
    while (operations.length > REPLICATED_DEDUPLICATION_WINDOW) await this.keeper.transaction(operations.splice(0, REPLICATED_DEDUPLICATION_WINDOW));
    return operations;
  }

  private foundTable(metadata: TableMetadata): RegisteredTable {
    const registered = this.registeredTables.get(tableKey(metadata.database, metadata.name));
    if (registered === undefined) {
      if (this.closed) throw stopped();
      throw new ClickHouseError('TABLE_IS_READ_ONLY', `Table is in readonly mode (replica path: ${metadata.replicationPath}/replicas/${metadata.replicaName})`);
    }
    return registered;
  }

  /** A table that can be changed. */
  private registeredTable(metadata: TableMetadata): RegisteredTable {
    const registered = this.foundTable(metadata);
    if (registered.refusal === undefined && registered.isPrepared) return registered;
    throw new ClickHouseError('TABLE_IS_READ_ONLY', registered.refusal?.startsWith('Table is in readonly mode')
      ? registered.refusal : `Table is in readonly mode (replica path: ${registered.replicaPath})`);
  }

  private async tryAcquireQueuedLease(
    registered: RegisteredTable,
    leaseRoot: string,
    operation: string,
  ): Promise<string | undefined> {
    const leasePath = await this.createQueuedLease(registered, leaseRoot, operation);
    let isHeld = false;
    try {
      isHeld = (await this.leasePosition(leaseRoot, leasePath)).position === 'first';
      return isHeld ? leasePath : undefined;
    } finally {
      if (!isHeld) await this.dropLease(leasePath);
    }
  }

  private async acquireQueuedLease(
    registered: RegisteredTable,
    leaseRoot: string,
    operation: string,
  ): Promise<string> {
    const deadline = Date.now() + REPLICATION_LOCK_TIMEOUT_MS;
    while (!this.closed) {
      const leasePath = await this.createQueuedLease(registered, leaseRoot, operation);
      let isHeld = false;
      let holder: string | undefined;
      let heldSince = 0;
      try {
        while (!this.closed) {
          const { changed } = this.nodeChange(leaseRoot);
          const { position, first } = await this.leasePosition(leaseRoot, leasePath, true);
          isHeld = position === 'first';
          if (isHeld) return leasePath;
          // It ended with the session of this server, which has to line up again.
          if (position === 'lost') break;
          if (first !== holder) {
            holder = first;
            heldSince = Date.now();
          } else if (Date.now() - heldSince >= REPLICATION_LOCK_SUSPECT_MS) {
            heldSince = Date.now();
            await this.dropLeaseOfDeadServer(registered, `${leaseRoot}/${first}`);
          }
          if (Date.now() >= deadline) {
            throw new ClickHouseError('TIMEOUT_EXCEEDED', `Timed out waiting for Keeper ${operation} lease on ${registered.metadata.database}.${registered.metadata.name}`);
          }
          await changedOrLater(changed, REPLICATION_LOCK_WAIT_MS);
        }
      } finally {
        if (!isHeld) await this.dropLease(leasePath);
      }
    }
    throw stopped();
  }

  private async createQueuedLease(
    registered: RegisteredTable,
    leaseRoot: string,
    operation: string,
  ): Promise<string> {
    const lease: Lease = { root: leaseRoot, token: randomUUID() };
    const owner = {
      token: lease.token,
      operation,
      replica: registered.metadata.replicaName,
      host: this.options.host,
      acquiredAt: new Date().toISOString(),
    };
    for (;;) {
      try {
        return await this.keeper.createEphemeralSequential(`${leaseRoot}/lease-`, jsonData(owner));
      } catch (error) {
        if (!isConnectionError(error)) throw error;
        // An attempt without an answer can have worked.
        this.unknownLeases.add(lease);
        const path = await this.findLease(lease);
        this.unknownLeases.delete(lease);
        if (path !== undefined) return path;
      }
    }
  }

  /** A server that was killed keeps its leases until its session ends. The one that takes its place does not wait for that. */
  private async dropLeasesOfReplica({ metadata, operationLockPath, mergeLockPath }: RegisteredTable): Promise<void> {
    for (const root of [operationLockPath, mergeLockPath]) {
      for (const { name } of numberedNames(await this.keeper.getChildren(root), 'lease-')) {
        const path = `${root}/${name}`;
        const node = await this.dataIfExists(path);
        if (node === undefined || node.stat.ephemeralOwner === this.keeper.sessionId) continue;
        const owner = JSON.parse(node.data.toString('utf8')) as { readonly replica?: unknown };
        if (owner.replica === metadata.replicaName) await this.keeper.deleteTree(path);
      }
    }
  }

  /**
   * Keeper keeps the lease of a server that was killed until its session times out. If nothing listens at the address of the
   * server any more, the others do not wait for that. Everything that a lease protects is written only if the lease is still there.
   */
  private async dropLeaseOfDeadServer({ root }: RegisteredTable, leasePath: string): Promise<void> {
    const lease = await this.dataIfExists(leasePath);
    if (lease === undefined || lease.stat.ephemeralOwner === this.keeper.sessionId) return;
    const { replica } = JSON.parse(lease.data.toString('utf8')) as { readonly replica?: string };
    const node = replica === undefined ? undefined : await this.dataIfExists(`${root}/replicas/${replica}/is_active`);
    if (node === undefined || node.stat.ephemeralOwner !== lease.stat.ephemeralOwner) return;
    const { host, port } = JSON.parse(node.data.toString('utf8')) as ActiveReplica;
    if (await refusesConnections(host, port)) await this.keeper.deleteTree(leasePath);
  }

  private async findLease({ root, token }: Lease): Promise<string | undefined> {
    for (const { name } of numberedNames(await this.keeper.getChildren(root), 'lease-')) {
      const path = `${root}/${name}`;
      const node = await this.dataIfExists(path);
      if (node !== undefined && (JSON.parse(node.data.toString('utf8')) as { readonly token?: unknown }).token === token) return path;
    }
    return undefined;
  }

  /** Tells of the next change of the children of a Keeper node, once they are read with `watchedChildren`. */
  private nodeChange(path: string): NodeChange {
    let change = this.watchedNodes.get(path);
    if (change === undefined) {
      let resolve!: () => void;
      const changed = new Promise<void>((done) => { resolve = done; });
      const created: NodeChange = {
        changed,
        notify: () => {
          if (this.watchedNodes.get(path) === created) this.watchedNodes.delete(path);
          resolve();
        },
      };
      change = created;
      this.watchedNodes.set(path, change);
    }
    return change;
  }

  private watchedChildren(path: string): Promise<readonly string[]> {
    return this.keeper.getChildren(path, this.nodeChange(path).notify);
  }

  /** Reads the children of a Keeper node and polls the table as soon as they change. */
  private async childrenOfTable(key: string, path: string): Promise<readonly string[]> {
    const isNew = !this.watchedNodes.has(path);
    const { changed } = this.nodeChange(path);
    if (isNew) void changed.then(() => this.pollSoon(key));
    return this.watchedChildren(path);
  }

  private async leasePosition(
    leaseRoot: string, leasePath: string, watch = false,
  ): Promise<{ readonly position: 'first' | 'waiting' | 'lost'; readonly first?: string }> {
    const names = numberedNames(await (watch ? this.watchedChildren(leaseRoot) : this.keeper.getChildren(leaseRoot)), 'lease-');
    const index = names.findIndex(({ name }) => `${leaseRoot}/${name}` === leasePath);
    return { position: index < 0 ? 'lost' : index === 0 ? 'first' : 'waiting', ...names[0] === undefined ? {} : { first: names[0].name } };
  }

  private async releaseLease(metadata: TableMetadata, leases: Map<string, string>): Promise<void> {
    const key = tableKey(metadata.database, metadata.name);
    const leasePath = leases.get(key);
    if (leasePath === undefined || this.closed) return;
    leases.delete(key);
    await this.dropLease(leasePath);
  }

  /** Gives a lease back. Without Keeper that has to wait, and must not hold up what is done already. */
  private async dropLease(leasePath: string): Promise<void> {
    try {
      if (this.keeper.isConnected) return await this.keeper.delete(leasePath);
    } catch (error) {
      if (zookeeperErrorCode(error) === ZOOKEEPER_NO_NODE || this.closed) return;
      if (!isConnectionError(error)) throw error;
    }
    this.abandonedLeases.add(leasePath);
  }

  private async publishWithLeases(
    registered: RegisteredTable,
    entry: ReplicationLogEntry,
    leasePaths: readonly string[],
    others: readonly ZooKeeperTransactionOperation[] = [],
  ): Promise<number> {
    const operations: ZooKeeperTransactionOperation[] = [...leasePaths.map((path) => ({ kind: 'check' as const, path })), ...others];
    // The leases allow one insert and one merge or mutation at a time. So these nodes tell which one was published last.
    const markerPath = publishedPath(registered, entry.kind === 'insert' ? 'insert' : 'merge');
    const marker = Buffer.from(randomUUID(), 'utf8');
    operations.push({ kind: 'setData', path: markerPath, data: marker });
    const data = jsonData({ ...entry, createdAt: entry.createdAt ?? Date.now() });
    operations.push({ kind: 'create', path: `${registered.logPath}/entry-`, data, mode: 'persistentSequential' });
    try {
      const path = (await this.keeper.transaction(operations)).at(-1)?.path;
      const sequence = path === undefined ? undefined : sequenceOf(path.slice(path.lastIndexOf('/') + 1), 'entry-');
      if (sequence === undefined) throw new Error('Keeper did not return the published log sequence');
      return sequence;
    } catch (error) {
      if (error instanceof ZooKeeperError && error.path !== undefined && leasePaths.includes(error.path)) throw new NotPublishedError(error);
      if (!isConnectionError(error)) throw error;
      // Without the leases an attempt that is still on its way fails. So what the marker shows after that is final.
      await Promise.all(leasePaths.filter((path) => path.startsWith(`${registered.operationLockPath}/`) || path.startsWith(`${registered.mergeLockPath}/`))
        .map((path) => this.keeper.deleteTree(path)));
      if (!(await this.keeper.getData(markerPath)).data.equals(marker)) throw new NotPublishedError(error);
      const entries = numberedNames(await this.keeper.getChildren(registered.logPath), 'entry-');
      const nodes = await Promise.all(entries.map(({ name }) => this.dataIfExists(`${registered.logPath}/${name}`)));
      // An entry that is gone was read by everybody. Those who wait for it can wait for the last one.
      return (entries.find((_, index) => nodes[index]?.data.equals(data)) ?? entries.at(-1))?.sequence ?? 0;
    }
  }

  private async pruneInsertDeduplicationLog(registered: RegisteredTable): Promise<void> {
    const entries = numberedNames(await this.keeper.getChildren(registered.deduplicationLogPath), 'entry-');
    for (const { name } of entries.slice(0, Math.max(0, entries.length - REPLICATED_DEDUPLICATION_WINDOW))) {
      const entryPath = `${registered.deduplicationLogPath}/${name}`;
      const node = await this.dataIfExists(entryPath);
      if (node === undefined) continue;
      const insert = parseInsert(node.data.toString('utf8'));
      if (insert === undefined) throw new Error(`Invalid replicated insert deduplication record at ${entryPath}`);
      const { key, block } = insert;
      try {
        // The same rows can have been inserted again after their partition was dropped.
        if (insertBlock(await this.dataIfExists(`${registered.deduplicationPath}/${key}`)).block !== block) {
          await this.keeper.deleteTree(entryPath);
          continue;
        }
        await this.keeper.transaction([
          { kind: 'delete', path: `${registered.deduplicationPath}/${key}` },
          { kind: 'delete', path: entryPath },
        ]);
      } catch (error) {
        // The next insert goes on with it.
        if (isConnectionError(error)) return;
        if (zookeeperErrorCode(error) !== ZOOKEEPER_NO_NODE) throw error;
        await this.keeper.deleteTree(entryPath);
      }
    }
  }

  async authorizeTransfer(
    database: string,
    table: string,
    replicationPath: string,
    replicaName: string,
    token: string,
  ): Promise<boolean> {
    if (token === '') return false;
    if (this.store.isBackgroundActionStopped(database, table, 'REPLICATED SENDS')) return false;
    const metadata = await this.store.describeTable(database, table);
    if (metadata.engine !== 'ReplicatedMergeTree' || metadata.replicationPath !== replicationPath) return false;
    try {
      const node = await this.keeper.getData(`${replicationPath}/replicas/${replicaName}/is_active`);
      const active = JSON.parse(node.data.toString('utf8')) as Partial<ActiveReplica>;
      if (typeof active.token !== 'string') return false;
      const expected = Buffer.from(active.token, 'utf8');
      const actual = Buffer.from(token, 'utf8');
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    } catch {
      return false;
    }
  }

  private schedulePolling(key: string): void {
    if (!this.running || this.closed || !this.registeredTables.has(key) || this.pollingTables.has(key)) return;
    this.pollingTables.add(key);
    const start = (): void => {
      this.waitingPolls.delete(key);
      this.changedTables.delete(key);
      void this.pollTable(key, true).then(
        () => {
          this.pollFailureCounts.delete(key);
          this.reportedFailures.delete(key);
        },
        (error: unknown) => {
          if (this.closed) return;
          const failureCount = Math.min((this.pollFailureCounts.get(key) ?? 0) + 1, 6);
          this.pollFailureCounts.set(key, failureCount);
          // The same failure is reported once, and can be seen in system.replication_queue.
          if (this.reportedFailures.get(key) !== messageOf(error)) this.reportFailure(error);
          this.reportedFailures.set(key, messageOf(error));
        },
      ).finally(() => {
        this.pollingTables.delete(key);
        this.schedulePolling(key);
      });
    };
    const failures = this.pollFailureCounts.get(key) ?? 0;
    const scheduledAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startAfter = (milliseconds: number): void => {
      clearTimeout(timer);
      timer = setTimeout(start, milliseconds);
      timer.unref();
    };
    // One poll handles the changes of a short time together.
    const startEarly = (): void => {
      this.waitingPolls.delete(key);
      startAfter(Math.max(0, REPLICATION_CHANGES_MS - (Date.now() - scheduledAt)));
    };
    if (this.canPollSoon(key) && this.changedTables.has(key)) startEarly();
    else {
      startAfter(retryDelay(failures));
      this.waitingPolls.set(key, startEarly);
    }
  }

  tableMutationFinished(database: string, table: string): void {
    this.pollSoon(tableKey(database, table));
  }

  /** Keeper has something new for a table. */
  private pollSoon(key: string): void {
    if (this.closed || !this.registeredTables.has(key)) return;
    this.changedTables.add(key);
    if (this.canPollSoon(key)) this.waitingPolls.get(key)?.();
  }

  /** After a failure the table waits for its turn, unless only an entry of its queue has failed: the others do not depend on that one. */
  private canPollSoon(key: string): boolean {
    return (this.pollFailureCounts.get(key) ?? 0) === 0 || this.registeredTables.get(key)?.hasFailedEntry === true;
  }

  /** With `onlyDue`, entries of the queue that failed a short time ago are not tried again. */
  private async pollTable(key: string, onlyDue = false): Promise<void> {
    await this.runReplicationTask(key, () => this.pollTableOnce(key, onlyDue));
  }

  private async runReplicationTask<T>(key: string, operation: () => Promise<T>): Promise<T> {
    if (this.closed) throw stopped();
    const previous = this.pollTasks.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    const tail = current.then(() => undefined, () => undefined);
    this.pollTasks.set(key, tail);
    try {
      return await current;
    } finally {
      if (this.pollTasks.get(key) === tail) this.pollTasks.delete(key);
    }
  }

  private async pollTableOnce(key: string, onlyDue: boolean): Promise<void> {
    const registered = this.registeredTables.get(key);
    if (!this.running || registered === undefined) return;
    registered.hasFailedEntry = false;
    if (!registered.isActive) await this.activate(registered);
    await this.pullLogs(registered, false);
    if (this.closed) return;
    await this.processQueue(registered, undefined, onlyDue);
    if (this.closed) return;
    await this.syncTableMutations(registered);
    await this.shortenLog(registered);
    await this.store.scheduleMergeIfNeeded(registered.metadata.database, registered.metadata.name);
  }

  /** For entries of servers that shared nothing but the TTL. */
  private async syncTtlMetadata(registered: RegisteredTable): Promise<void> {
    const { database, name, replicationPath } = registered.metadata;
    const metadata = await this.store.describeTable(database, name);
    const shared = (await this.keeper.getData(`${replicationPath}/metadata`)).data;
    // Otherwise the whole definition follows in another entry.
    if (definitionVersion(shared) > 0 || matchesSchema(shared, metadata)) return;
    const ttl = sharedTtlRules(shared, metadata);
    if (ttl === undefined) throw wrongSchema(shared, registered);
    await this.store.applyReplicatedTableTtl(database, name, ttl);
  }

  private async syncTableMutations(registered: RegisteredTable): Promise<void> {
    const { database, name, replicationPath } = registered.metadata;
    const key = tableKey(database, name);
    const imported = this.importedTableMutations.get(key) ?? new Set<string>();
    const path = `${replicationPath}/ttl_mutations`;
    const localIds = this.store.tableMutationIds(database, name);
    const ids = await this.childrenOfTable(key, path);
    for (const id of localIds) {
      if (ids.includes(id)) continue;
      await this.store.removeTableMutation(database, name, id, false);
      imported.delete(id);
      this.acknowledgedTableMutations.get(key)?.delete(id);
    }
    const pending = ids.filter((id) => !imported.has(id));
    if (pending.length > 0) {
      const metadata = await this.store.describeTable(database, name);
      const shared = await this.keeper.getData(`${replicationPath}/metadata`);
      if (isCurrent(shared.data, metadata)) {
        const mutations: unknown[] = [];
        for (const id of pending) {
          if (!/^mutation_\d+\.txt$/.test(id)) throw new Error('Invalid replicated mutation identifier');
          const value: unknown = JSON.parse((await this.keeper.getData(`${path}/${id}`)).data.toString('utf8'));
          if (typeof value !== 'object' || value === null || (value as { id?: unknown }).id !== id) {
            throw new Error('Invalid replicated mutation');
          }
          mutations.push(value);
        }
        await this.store.importReplicatedTableMutations(database, name, mutations);
        for (const id of pending) imported.add(id);
        this.importedTableMutations.set(key, imported);
      }
    }
    await this.acknowledgeTableMutations(registered, ids);
  }

  private async acknowledgeTableMutations(registered: RegisteredTable, sharedIds: readonly string[]): Promise<void> {
    const { database, name, replicationPath, replicaName } = registered.metadata;
    const key = tableKey(database, name);
    let acknowledged = this.acknowledgedTableMutations.get(key);
    if (acknowledged === undefined) {
      acknowledged = new Set<string>();
      this.acknowledgedTableMutations.set(key, acknowledged);
    }
    for (const id of this.store.completedTableMutationIds(database, name)) {
      if (!sharedIds.includes(id) || acknowledged.has(id)) continue;
      await this.keeper.createPersistent(`${replicationPath}/replicas/${replicaName}/ttl_mutation_done/${id}`);
      acknowledged.add(id);
    }
  }

  private async hasPendingTableMutations(registered: RegisteredTable): Promise<boolean> {
    const { database, name, replicationPath } = registered.metadata;
    for (const id of await this.keeper.getChildren(`${replicationPath}/ttl_mutations`)) {
      if (!/^mutation_\d+\.txt$/.test(id)) throw new Error('Invalid replicated mutation identifier');
      if (!await this.store.hasCompletedTableMutation(database, name, id)) return true;
    }
    return false;
  }

  private async localReplicaCaughtUp(registered: RegisteredTable): Promise<boolean> {
    if ((await this.queueEntries(registered)).length > 0) return false;
    const pulled = await this.readPointer(registered.pullPointerPath);
    return numberedNames(await this.keeper.getChildren(registered.logPath), 'entry-').every(({ sequence }) => sequence <= pulled);
  }

  private async pointerIfExists(path: string): Promise<number | undefined> {
    try {
      return await this.readPointer(path);
    } catch (error) {
      if (zookeeperErrorCode(error) === ZOOKEEPER_NO_NODE) return undefined;
      throw error;
    }
  }

  private async readPointer(path: string): Promise<number> {
    const text = (await this.keeper.getData(path)).data.toString('utf8');
    const value = Number(text);
    if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(value) || value < -1) {
      throw new Error(`Invalid replication pointer at ${path}`);
    }
    return value;
  }

  private async queueEntries(registered: RegisteredTable): Promise<readonly NumberedName[]> {
    return numberedNames(await this.keeper.getChildren(registered.queuePath), 'entry-');
  }

  private async pullLogs(registered: RegisteredTable, requested: boolean): Promise<void> {
    const key = tableKey(registered.metadata.database, registered.metadata.name);
    try {
      await this.pullLogsOnce(registered, requested);
      this.queueUpdateErrors.delete(key);
    } catch (error) {
      this.queueUpdateErrors.set(key, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async pullLogsOnce(registered: RegisteredTable, requested: boolean): Promise<void> {
    const { database, name } = registered.metadata;
    const isStopped = (): boolean => {
      if (this.closed) return true;
      if (!this.store.isBackgroundActionStopped(database, name, 'PULLING REPLICATION LOG')) return false;
      if (requested) throw new Error('Log pulling is cancelled. (ABORTED)');
      return true;
    };
    for (let attempt = 1; !isStopped(); attempt += 1) {
      try {
        const [lastPulled, names, version] = await Promise.all([
          this.readPointer(registered.pullPointerPath), this.childrenOfTable(registered.key, registered.logPath), this.logStateVersion(registered),
        ]);
        const log = numberedNames(names, 'entry-');
        // Parts from before a change of the definition do not fit to it. So a new replica begins with the parts after the last change.
        if (registered.logState.pointer > lastPulled || lastPulled === -1 && log.length > 0 &&
            definitionVersion((await this.keeper.getData(`${registered.root}/metadata`)).data) > 0) {
          await this.startFromLogState(registered);
          continue;
        }
        registered.logSize = log.length;
        const children = log.filter(({ sequence }) => sequence > lastPulled);
        for (let first = 0; first < children.length; first += REPLICATION_BATCH) {
          if (isStopped()) return;
          const batch = children.slice(first, first + REPLICATION_BATCH);
          const created = await Promise.all(batch.map(async (child) => {
            const node = await this.keeper.getData(`${registered.logPath}/${child.name}`);
            const entry = readLogEntry(node.data);
            const data = entry.createdAt === undefined ? jsonData({ ...entry, createdAt: node.stat.createdAt }) : node.data;
            return { kind: 'create' as const, path: `${registered.queuePath}/${child.name}`, data };
          }));
          await this.keeper.transaction([
            // Another replica can fold entries into the log state before they are read here.
            { kind: 'check', path: registered.logStatePath, version }, ...created,
            { kind: 'setData', path: registered.pullPointerPath, data: Buffer.from(String(batch.at(-1)!.sequence), 'utf8') },
          ]);
        }
        this.lastQueueUpdates.set(registered.key, Date.now());
        return;
      } catch (error) {
        const code = zookeeperErrorCode(error);
        if (code !== ZOOKEEPER_BAD_VERSION && code !== ZOOKEEPER_NO_NODE) throw error;
        if (attempt < REPLICATION_PULL_ATTEMPTS) continue;
        // The other replicas keep on shortening the log. The next poll goes on here.
        if (code === ZOOKEEPER_BAD_VERSION && !requested) return;
        throw error;
      }
    }
  }

  /** The version of the log state. Its pointer is read again only after a change. */
  private async logStateVersion(registered: RegisteredTable): Promise<number> {
    const { logState, logStatePath } = registered;
    const version = (await this.keeper.exists(logStatePath))?.version;
    if (version === undefined) throw new ZooKeeperError(ZOOKEEPER_NO_NODE, logStatePath);
    if (version !== logState.version) {
      const node = await this.keeper.getData(logStatePath);
      logState.pointer = readLogState(node.data).pointer;
      logState.version = node.stat.version;
    }
    return logState.version;
  }

  /** This replica misses log entries that are gone. So it takes the parts of the log state in place of its own. */
  private async startFromLogState(registered: RegisteredTable): Promise<void> {
    const { metadata: { database, name }, logPath, queuePath } = registered;
    // Read before the log, which already has everything that this server published by now.
    const local = await this.store.activePartNames(database, name);
    const node = await this.keeper.getData(registered.logStatePath);
    let state = readLogState(node.data);
    const names = numberedNames(await this.keeper.getChildren(logPath), 'entry-').filter(({ sequence }) => sequence > state.pointer);
    const entries = await Promise.all(names.map(async (child) => readLogEntry((await this.keeper.getData(`${logPath}/${child.name}`)).data)));
    const folded = entries.findLastIndex((entry) => entry.definition !== undefined) + 1;
    if (folded > 0) state = foldLog(state, entries.slice(0, folded), names[folded - 1]!.sequence);
    const known = new Set([...state.parts, ...entries.slice(folded).flatMap((entry) => entry.parts)]);
    const entry: ReplicationLogEntry = {
      kind: 'state', database, table: name, parts: state.parts, replacedParts: local.filter((part) => !known.has(part)),
      ...(state.definition === undefined ? {} : { definition: state.definition }), ...(state.attached === undefined ? {} : { attached: state.attached }),
      createdAt: Date.now(), source: this.ownSource(registered),
    };
    const queue = (await this.keeper.getChildren(queuePath)).map((child) => ({ kind: 'delete' as const, path: `${queuePath}/${child}` }));
    if (state.pointer < 0) throw new Error('The replication log has no entry with the definition of the table');
    for (; queue.length > REPLICATION_FOLD_BATCH;) await this.keeper.transaction(queue.splice(0, REPLICATION_FOLD_BATCH));
    await this.keeper.transaction([
      { kind: 'check', path: registered.logStatePath, version: node.stat.version }, ...queue,
      { kind: 'create', path: `${queuePath}/${sequentialName('entry-', state.pointer)}`, data: jsonData(entry) },
      { kind: 'setData', path: registered.pullPointerPath, data: Buffer.from(String(state.pointer), 'utf8') },
    ]);
    registered.applied.clear();
  }

  /** Folds old entries of the log into its state, so that neither the log nor the time to read it grows for ever. */
  private async shortenLog(registered: RegisteredTable): Promise<void> {
    const { logPath, logStatePath, root } = registered;
    for (let fold = 0; fold < REPLICATION_FOLDS_PER_POLL && registered.logSize > REPLICATION_LOG_LIMIT && !this.closed; fold += 1) {
      const log = numberedNames(await this.keeper.getChildren(logPath), 'entry-');
      registered.logSize = log.length;
      const pointers = await Promise.all((await this.keeper.getChildren(`${root}/replicas`)).map(async (replica) =>
        await this.pointerIfExists(`${root}/replicas/${replica}/pull_pointer`) ?? -1));
      const pulledByAll = Math.min(...pointers);
      const old = log.slice(0, -REPLICATION_LOG_KEPT)
        .filter(({ sequence }, index) => sequence <= pulledByAll || index < log.length - REPLICATION_LOG_KEPT_FOR_ALL)
        .slice(0, REPLICATION_FOLD_BATCH);
      if (old.length === 0) return;
      try {
        const node = await this.keeper.getData(logStatePath);
        const entries = await Promise.all(old.map(async ({ name }) => readLogEntry((await this.keeper.getData(`${logPath}/${name}`)).data)));
        await this.keeper.transaction([
          { kind: 'setData', path: logStatePath, version: node.stat.version,
            data: jsonData(foldLog(readLogState(node.data), entries, old.at(-1)!.sequence)) },
          ...old.map(({ name }) => ({ kind: 'delete' as const, path: `${logPath}/${name}` })),
        ]);
        registered.logSize -= old.length;
      } catch (error) {
        // Another replica was faster.
        const code = zookeeperErrorCode(error);
        if (code === ZOOKEEPER_BAD_VERSION || code === ZOOKEEPER_NO_NODE) return;
        throw error;
      }
    }
  }

  private async processQueue(registered: RegisteredTable, until?: ReadonlySet<string>, onlyDue = false): Promise<void> {
    while (await this.processQueueOnce(registered, until, onlyDue) === 'again');
  }

  /** Tells to begin again when parts are gone, and the log shows what took their place. */
  private async processQueueOnce(
    registered: RegisteredTable, until: ReadonlySet<string> | undefined, onlyDue: boolean,
  ): Promise<'done' | 'again'> {
    const { applied, key, metadata: { database, name } } = registered;
    const entries = await this.queueEntries(registered);
    if (entries.length === 0) return 'done';
    const lastPulled = await this.readPointer(registered.pullPointerPath);
    const remaining = new Set(entries.map((entry) => entry.name));
    let remainingTargets = until === undefined ? 0 : entries.filter((entry) => until.has(entry.name)).length;
    let firstRemaining = 0;
    let blocked = false;
    let firstError: unknown;
    const nodes = new Map<string, Promise<ReplicationLogEntry>>();
    const readEntry = (index: number): Promise<ReplicationLogEntry> => {
      if (!nodes.has(entries[index]!.name)) {
        for (const { name: next } of entries.slice(index, index + REPLICATION_BATCH)) {
          if (until !== undefined && !until.has(next)) continue;
          const node = this.keeper.getData(`${registered.queuePath}/${next}`).then(({ data }) => readLogEntry(data));
          // The error is reported when it is the turn of the entry.
          node.catch(() => undefined);
          nodes.set(next, node);
        }
      }
      return nodes.get(entries[index]!.name)!;
    };
    let replacements: Awaited<ReturnType<ReplicatedMergeTreeRuntime['replacedParts']>> | undefined;
    const replacedLater = async (part: string, index: number): Promise<number | undefined> => {
      replacements ??= await this.replacedParts(registered, entries);
      const later = replacements.replacedAt.get(part);
      return later !== undefined && later > index ? later : undefined;
    };
    /** Such a part has to be here before its DETACH. An older one has other rows, and nobody would know its copy. */
    const isDetachedLater = async (part: string): Promise<boolean> => {
      replacements ??= await this.replacedParts(registered, entries);
      return replacements.detached.has(part);
    };
    // A replica that has much to catch up with fetches only what is still in use at the end.
    const skipsReplaced = until === undefined && entries.length > REPLICATION_BATCH;
    const isStopped = (action: 'REPLICATION QUEUES' | 'FETCHES'): boolean => this.store.isBackgroundActionStopped(database, name, action);

    /** Fetches that began before it was the turn of their entry, with their errors. */
    const fetches = new Map<string, Promise<unknown>>();
    const planned: { readonly entry: ReplicationLogEntry; readonly part: string }[] = [];
    let nextPlanned = 0;
    const fetchAhead = async (index: number): Promise<void> => {
      if (until !== undefined || isStopped('FETCHES')) return;
      if (nextPlanned < index) nextPlanned = index;
      while (fetches.size < PARTS_AHEAD) {
        const next = planned.shift();
        if (next !== undefined) {
          fetches.set(next.part, isDetachedLater(next.part).then((detached) => this.fetchPart(registered, next.entry, next.part, false, detached))
            .then(() => undefined, (error: unknown) => error));
          continue;
        }
        if (nextPlanned >= entries.length) return;
        const at = nextPlanned;
        nextPlanned += 1;
        if (applied.has(entries[at]!.name)) continue;
        const entry = await readEntry(at);
        for (const part of entry.parts) {
          if (!skipsReplaced || await isDetachedLater(part) || await replacedLater(part, at) === undefined) planned.push({ entry, part });
        }
      }
    };
    const fetchInTurn = async (entry: ReplicationLogEntry, index: number, part: string): Promise<void> => {
      await fetchAhead(index);
      const error = await fetches.get(part);
      fetches.delete(part);
      if (error !== undefined) throw error;
      await this.fetchPart(registered, entry, part, !replacesParts(entry), await isDetachedLater(part));
    };

    let finished: string[] = [];
    let finishedSince = 0;
    /** Entries with a part that no replica has any more. They are done together with the entry that replaces the part. */
    const waiting = new Map<number, number[]>();
    /** The parts that stay until such a later entry is done. */
    const keptUntil = new Map<number, Set<string>>();
    const markFinished = (index: number): void => {
      const entry = entries[index]!.name;
      nodes.delete(entry);
      remaining.delete(entry);
      if (until?.has(entry)) remainingTargets--;
      if (finished.length === 0) finishedSince = Date.now();
      finished.push(entry);
      applied.add(entry);
      for (const earlier of waiting.get(index) ?? []) markFinished(earlier);
      waiting.delete(index);
    };
    // Entries are done for the store before they are removed here: a crash in between repeats them without effect.
    const removeFinished = async (): Promise<void> => {
      if (finished.length === 0) return;
      while (firstRemaining < entries.length && !remaining.has(entries[firstRemaining]!.name)) firstRemaining++;
      const next = entries[firstRemaining];
      const processed = next === undefined ? lastPulled : next.sequence - 1;
      while (finished.length > 0) {
        const names = finished.splice(0, REPLICATION_FOLD_BATCH);
        await this.keeper.transaction([
          ...names.map((entry) => ({ kind: 'delete' as const, path: `${registered.queuePath}/${entry}` })),
          ...finished.length > 0 ? [] :
            [{ kind: 'setData' as const, path: registered.pointerPath, data: Buffer.from(String(processed), 'utf8') }],
        ]);
        for (const entry of names) {
          this.queueAttempts.delete(`${key}/${entry}`);
          applied.delete(entry);
        }
      }
    };
    let isLogRead = until !== undefined;
    /** Whether the log has entries that are not in the queue yet. They can tell what became of a part. */
    const hasNewEntries = async (): Promise<boolean> => {
      if (isLogRead) return false;
      isLogRead = true;
      await removeFinished();
      await this.pullLogs(registered, false);
      return await this.readPointer(registered.pullPointerPath) > lastPulled;
    };

    try {
      for (const [index, child] of entries.entries()) {
        if (this.closed || isStopped('REPLICATION QUEUES')) break;
        if (applied.has(child.name)) {
          // Keeper did not answer when it was removed.
          markFinished(index);
          continue;
        }
        if (until !== undefined && !until.has(child.name)) {
          blocked = true;
          continue;
        }
        const entry = await readEntry(index);
        const replacement = replacesParts(entry);
        // What follows a change of the definition can need it.
        const isBarrier = entry.definition !== undefined;
        if (blocked && isBarrier) break;
        if (blocked && dependsOnEarlier(entry)) continue;
        const attempt = this.queueAttempt(key, child.name);
        if (onlyDue && attempt.failure !== undefined && Date.now() < attempt.failure.retryAt) {
          blocked = true;
          firstError ??= attempt.failure.error;
          if (isBarrier) break;
          continue;
        }
        if (isStopped('FETCHES')) {
          let needsFetch = false;
          for (const part of entry.parts) {
            if (!await this.store.hasStoredReplicatedPart(database, name, part)) needsFetch = true;
          }
          if (needsFetch) {
            attempt.postponed++;
            attempt.postponeReason = 'Part fetching is stopped';
            attempt.lastPostponeTime = Date.now();
            blocked = true;
            if (isBarrier) break;
            continue;
          }
        }
        attempt.executing = true;
        attempt.lastAttemptTime = Date.now();
        let doneWith = index;
        try {
          if (!isBarrier && (entry.kind === 'metadata' || entry.kind === 'state')) await this.syncTtlMetadata(registered);
          const converts = isBarrier && await this.store.convertsColumns(database, name, entry.definition!);
          const parts: string[] = [];
          const missing = new Map<string, number>();
          for (const part of entry.parts) {
            let later = skipsReplaced && !converts && !await isDetachedLater(part) ? await replacedLater(part, index) : undefined;
            if (later === undefined) {
              try {
                await fetchInTurn(entry, index, part);
                parts.push(part);
                continue;
              } catch (error) {
                if (this.closed) throw error;
                later = await replacedLater(part, index);
                if (later === undefined) {
                  if (!(error instanceof LostPartError)) throw error;
                  if (await hasNewEntries()) return 'again';
                  if (!this.isLostForever(registered, entry, attempt, part)) throw error;
                  continue;
                }
                // A replica that is away can have it. After some time the DETACH leaves no copy here, but there.
                if (await isDetachedLater(part) && !(error instanceof LostPartError) && !hasWaited(attempt)) throw error;
              }
            }
            missing.set(part, later);
            doneWith = Math.max(doneWith, later);
            await this.store.discardReplicatedPart(database, name, part);
          }
          if (replacement) {
            const replaced = new Set([...entry.replacedParts ?? [], ...keptUntil.get(index) ?? []]);
            // Rows whose new part is missing stay visible until the part after that is there.
            for (const [part, later] of missing) {
              const kept = keptUntil.get(later) ?? new Set();
              keptUntil.set(later, kept);
              for (const source of converts ? [] : replaced) {
                if (!isPartOf(source, part)) continue;
                kept.add(source);
                replaced.delete(source);
              }
            }
            // Values of the old type cannot be read any more.
            if (converts) for (const kept of keptUntil.values()) for (const part of kept) replaced.add(part);
            if (entry.detached === true) await this.store.detachReplicatedParts(database, name, entry.replacedParts ?? []);
            if (isBarrier) {
              await this.store.applyReplicatedDefinition(database, name, entry.definition!, parts, [...replaced], entry.kind === 'state' ? undefined : entry.removedIndexes ?? []);
              registered.metadata = await this.store.describeTable(database, name);
            } else {
              await this.store.replaceReplicatedParts(database, name, parts, [...replaced], entry.ttl, entry.ttlMutationId, entry.partialMutation);
            }
          }
          if (entry.attached !== undefined) await this.store.forgetAttachedParts(database, name, entry.attached);
        } catch (error) {
          attempt.failure = { error, retryAt: Date.now() + retryDelay(attempt.tries) };
          attempt.tries++;
          attempt.lastException = messageOf(error);
          attempt.lastExceptionTime = Date.now();
          blocked = true;
          firstError ??= error;
          if (isBarrier) break;
          continue;
        } finally {
          attempt.executing = false;
        }
        if (doneWith > index) {
          const earlier = waiting.get(doneWith) ?? [];
          earlier.push(index);
          waiting.set(doneWith, earlier);
          continue;
        }
        markFinished(index);
        if (finished.length >= REPLICATION_BATCH || Date.now() - finishedSince >= REPLICATION_BATCH_MS) await removeFinished();
        if (until !== undefined && remainingTargets === 0) break;
      }
      await removeFinished();
    } finally {
      await Promise.all(fetches.values());
    }
    if (firstError !== undefined) {
      registered.hasFailedEntry = true;
      throw firstError;
    }
    // The wanted entries depend on others.
    if (until !== undefined && waiting.size > 0 && remainingTargets > 0) await this.processQueue(registered);
    return 'done';
  }

  /** The positions of the queue entries that take parts away, and the parts that are in `detached` after all entries. */
  private async replacedParts(
    registered: RegisteredTable, entries: readonly NumberedName[],
  ): Promise<{ readonly replacedAt: ReadonlyMap<string, number>; readonly detached: ReadonlySet<string> }> {
    const replacedAt = new Map<string, number>();
    const detached = new Set<string>();
    for (let first = 0; first < entries.length; first += REPLICATION_LOG_KEPT_FOR_ALL) {
      const nodes = await Promise.all(entries.slice(first, first + REPLICATION_LOG_KEPT_FOR_ALL)
        .map((entry) => this.dataIfExists(`${registered.queuePath}/${entry.name}`)));
      nodes.forEach((node, index) => {
        if (node === undefined) return;
        const entry = readLogEntry(node.data);
        for (const part of entry.replacedParts ?? []) {
          replacedAt.set(part, first + index);
          if (entry.detached === true) detached.add(part);
        }
        for (const { name } of entry.attached ?? []) detached.delete(name);
      });
    }
    return { replacedAt, detached };
  }

  /** Without this, one insert whose server is gone for good would stop all merges and updates. */
  private isLostForever(registered: RegisteredTable, entry: ReplicationLogEntry, attempt: QueueAttempt, part: string): boolean {
    if ((entry.kind ?? 'insert') !== 'insert') return false;
    if (!hasWaited(attempt)) return false;
    registered.lostParts += 1;
    process.emitWarning(`Part ${part} of ${entry.database}.${entry.table} is lost forever: no replica has it`);
    return true;
  }

  private queueAttempt(key: string, name: string): QueueAttempt {
    const id = `${key}/${name}`;
    let attempt = this.queueAttempts.get(id);
    if (attempt === undefined) {
      attempt = { executing: false, tries: 0, lastException: '', lastExceptionTime: 0, lastAttemptTime: 0,
        postponed: 0, postponeReason: '', lastPostponeTime: 0 };
      this.queueAttempts.set(id, attempt);
    }
    return attempt;
  }

  private async fetchPart(
    registered: RegisteredTable,
    entry: ReplicationLogEntry,
    part: string,
    activate: boolean,
    detached: boolean,
  ): Promise<void> {
    const { database, name: table } = registered.metadata;
    if (await this.store.hasActivePart(database, table, part)) return;
    if (await this.store.hasStoredReplicatedPart(database, table, part)) {
      await this.store.installReplicatedPart(database, table, part, [], activate);
      return;
    }
    if (this.store.isBackgroundActionStopped(database, table, 'FETCHES')) {
      throw new Error('Part fetching is cancelled. (ABORTED)');
    }
    const headers = {
      'x-clickhouse-replication-path': registered.metadata.replicationPath!,
      'x-clickhouse-replication-replica': registered.metadata.replicaName!,
      'x-clickhouse-replication-token': registered.token,
    };
    const failures: string[] = [];
    const { sources, isComplete } = await this.partSources(registered, entry);
    let isGone = isComplete;
    for (const source of sources) {
      if (this.closed) throw stopped();
      const baseUrl = new URL(`http://${urlHost(source.host)}:${source.port}/_internal/replication/part`);
      baseUrl.searchParams.set('database', source.database);
      baseUrl.searchParams.set('table', source.table);
      baseUrl.searchParams.set('part', part);
      if (detached) baseUrl.searchParams.set('detached', '1');
      try {
        const manifestResponse = await fetch(baseUrl, {
          headers,
          signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30_000)]),
        });
        if (!manifestResponse.ok) {
          void manifestResponse.body?.cancel().catch(() => undefined);
          if (manifestResponse.status === 404) throw new MissingPartError('manifest');
          throw new Error(`Part manifest request failed with HTTP ${manifestResponse.status}`);
        }
        const manifest = await manifestResponse.json() as { readonly files?: unknown; readonly definition?: unknown };
        if (!Array.isArray(manifest.files) || manifest.files.some((file) =>
          typeof file !== 'object' || file === null ||
          typeof (file as { readonly name?: unknown }).name !== 'string' ||
          !Number.isSafeInteger((file as { readonly size?: unknown }).size) ||
          ((file as { readonly size: number }).size < 0)
        )) {
          throw new Error(`Invalid replicated part manifest for ${part}`);
        }
        const stop = new AbortController();
        try {
          await this.store.installReplicatedPart(database, table, part, this.partFiles(baseUrl, manifest.files, headers, stop.signal), activate,
            typeof manifest.definition === 'number' ? manifest.definition : 0);
        } finally {
          stop.abort();
        }
        return;
      } catch (error) {
        if (this.closed) throw error;
        failures.push(messageOf(error));
        isGone &&= error instanceof MissingPartError;
      }
    }
    if (isGone) throw new LostPartError(part);
    throw new ClickHouseError('NO_REPLICA_HAS_PART',
      `Could not fetch replicated part ${part}: ${failures.length === 0 ? 'there is no other active replica' : failures.join('; ')}`);
  }

  private async allReplicasCaughtUp(registered: RegisteredTable): Promise<boolean> {
    const latestEntry = numberedNames(await this.keeper.getChildren(registered.logPath), 'entry-').at(-1)?.sequence ?? -1;
    const replicasPath = `${registered.root}/replicas`;
    for (const replica of await this.keeper.getChildren(replicasPath)) {
      if (await this.keeper.exists(`${replicasPath}/${replica}/is_active`) === undefined) continue;
      const processed = await this.pointerIfExists(`${replicasPath}/${replica}/log_pointer`);
      if (processed !== undefined && processed < latestEntry) return false;
    }
    return true;
  }

  /** The servers that can have a part. The list is complete if every replica is there. */
  private async partSources(
    registered: RegisteredTable,
    entry: ReplicationLogEntry,
  ): Promise<{ readonly sources: readonly PartSource[]; readonly isComplete: boolean }> {
    const sources = new Map<string, PartSource>();
    const keyOf = ({ host, port, database, table }: PartSource): string => JSON.stringify([host, port, database, table]);
    // This replica does not have the part, or it would not look for it.
    const own = keyOf(this.ownAddress(registered));
    const add = (source: PartSource): void => {
      if (keyOf(source) !== own) sources.set(keyOf(source), source);
    };
    const replicasPath = `${registered.root}/replicas`;
    const names = await this.keeper.getChildren(replicasPath);
    const nodes = await Promise.all(names.map((name) => this.dataIfExists(`${replicasPath}/${name}/is_active`)));
    const active = new Map(nodes.flatMap((node, index) => {
      if (node === undefined) return [];
      const { host, port, database = entry.database, table = entry.table } = JSON.parse(node.data.toString('utf8')) as Partial<ActiveReplica>;
      return typeof host === 'string' && Number.isSafeInteger(port) && port! >= 1 && port! <= 65_535
        ? [[names[index]!, { host, port: port!, database, table }]] : [];
    }));
    const { replicaName, host, port } = entry.source;
    const creator = active.get(replicaName);
    if (creator !== undefined) add(creator);
    else if (names.includes(replicaName)) add({ host, port, database: entry.database, table: entry.table });
    for (const source of active.values()) add(source);
    return { sources: [...sources.values()], isComplete: !nodes.includes(undefined) };
  }

  /** The files of a part. Some of them are requested ahead, since a table can have very many. */
  private partFiles(
    baseUrl: URL, files: readonly Omit<ReplicatedPartFile, 'data'>[], headers: Readonly<Record<string, string>>, stopped: AbortSignal,
  ): ReplicatedPartFile[] {
    const responses: Promise<Response>[] = [];
    const response = (index: number): Promise<Response> => {
      while (responses.length < Math.min(files.length, index + FILES_AHEAD)) {
        const next = this.fetchPartFile(baseUrl, files[responses.length]!.name, headers, stopped);
        // The error is reported when it is the turn of the file.
        next.catch(() => undefined);
        responses.push(next);
      }
      return responses[index]!;
    };
    return files.map(({ name, size }, index) => ({ name, size, data: responseBody(() => response(index)) }));
  }

  private async fetchPartFile(
    baseUrl: URL,
    fileName: string,
    headers: Readonly<Record<string, string>>,
    stopped: AbortSignal,
  ): Promise<Response> {
    const url = new URL(baseUrl);
    url.searchParams.set('file', fileName);
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.any([this.shutdown.signal, stopped, AbortSignal.timeout(30 * 60 * 1_000)]),
    });
    if (!response.ok) {
      const message = await response.text();
      // The part was deleted after its files were listed.
      if (response.status === 404) throw new MissingPartError('file');
      throw new Error(`Replicated part file request failed with HTTP ${response.status}: ${message}`);
    }
    if (response.body === null) throw new Error('Replicated part file response has no body');
    return response;
  }
}

async function* responseBody(request: () => Promise<Response>): AsyncIterable<Uint8Array> {
  const response = await request();
  const reader = response.body!.getReader();
  let complete = false;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        complete = true;
        return;
      }
      yield chunk.value;
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Whether a shared definition replaces the one of a replica. */
function isNewer(shared: Buffer, metadata: TableMetadata): boolean {
  return definitionVersion(shared) > (metadata.definitionVersion ?? 0);
}

/** Whether a replica has the shared definition, and has made all changes that led to it. */
function isCurrent(shared: Buffer, metadata: TableMetadata): boolean {
  return definitionVersion(shared) === (metadata.definitionVersion ?? 0) && matchesSchema(shared, metadata);
}

/** The block number that the node of an insert has. Older versions wrote the key instead. */
function insertBlock(node: ZooKeeperNodeData | undefined): { readonly block?: number } {
  const text = node?.data.toString('utf8') ?? '';
  return /^\d{1,15}$/.test(text) ? { block: Number(text) } : {};
}

function tableKey(database: string, table: string): string {
  return `${database}.${table}`;
}

function unpreparedTable(metadata: TableMetadata): RegisteredTable {
  const { database, name, replicationPath: root, replicaName } = metadata;
  if (metadata.engine !== 'ReplicatedMergeTree' || root === undefined || replicaName === undefined) {
    throw new Error('ReplicatedMergeTree table metadata requires a Keeper path and replica name');
  }
  const replicaPath = `${root}/replicas/${replicaName}`;
  return {
    key: tableKey(database, name), metadata, root, replicaPath, token: randomUUID(), logPath: `${root}/log`, logStatePath: `${root}/log_state`,
    pointerPath: `${replicaPath}/log_pointer`, pullPointerPath: `${replicaPath}/pull_pointer`, queuePath: `${replicaPath}/queue`,
    mergeLockPath: `${root}/merge_locks`, operationLockPath: `${root}/operation_locks`,
    deduplicationPath: `${root}/blocks/deduplication`, deduplicationLogPath: `${root}/blocks/deduplication/log`,
    insertsUntilPruning: 0, isPrepared: false, isActive: false, refusal: undefined, logState: { version: -1, pointer: -1 }, logSize: 0,
    lostParts: 0, hasFailedEntry: false, applied: new Set(),
  };
}

function publishedPath({ replicaPath }: RegisteredTable, kind: 'insert' | 'merge'): string {
  return `${replicaPath}/published_${kind}`;
}

function stopped(): ClickHouseError {
  return new ClickHouseError('ABORTED', 'Table was removed or the server is stopping');
}

/** Whether the host is there while nothing listens at the port. */
function refusesConnections(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port, timeout: REPLICATION_LOCK_WAIT_MS });
    const finish = (isRefused: boolean): void => {
      socket.destroy();
      resolve(isRefused);
    };
    socket.once('connect', () => finish(false));
    socket.once('timeout', () => finish(false));
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED'));
  });
}

function missingReplica({ replicaPath }: RegisteredTable): ClickHouseError {
  return new ClickHouseError('TABLE_IS_READ_ONLY',
    `Table is in readonly mode since table metadata was not found in zookeeper: replica_path=${replicaPath}`);
}

function wrongSchema(shared: Buffer, { root, metadata }: RegisteredTable): ClickHouseError {
  const own = Buffer.from(sharedDefinition(metadata), 'utf8');
  const hasSameColumns = JSON.stringify(sharedColumns(shared)) === JSON.stringify(sharedColumns(own));
  return new ClickHouseError(hasSameColumns ? 'METADATA_MISMATCH' : 'INCOMPATIBLE_COLUMNS',
    `ReplicatedMergeTree schema at ${root} does not match ${metadata.database}.${metadata.name}`);
}

/** Whether an attempt to use a table can work later. */
function isTemporary(error: unknown): boolean {
  return isConnectionError(error) ||
    error instanceof ClickHouseError && ['REPLICA_IS_ALREADY_ACTIVE', 'TABLE_IS_READ_ONLY'].includes(error.errorName);
}

function jsonData(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function seconds(milliseconds: number): number {
  return Math.floor(milliseconds / 1000);
}

function urlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** Whether a part has been missing for so long that the table goes on without it. */
function hasWaited(attempt: QueueAttempt): boolean {
  attempt.lostSince ??= Date.now();
  return Date.now() - attempt.lostSince >= LOST_PART_MS;
}

function retryDelay(failures: number): number {
  return Math.min(REPLICATION_POLL_INTERVAL_MS * 2 ** failures, REPLICATION_RETRY_MS);
}

function waitingTime(attempt: number): number {
  if (attempt >= REPLICATION_SHORT_WAITS) return REPLICATION_POLL_INTERVAL_MS;
  return Math.min(REPLICATION_FIRST_WAIT_MS * 2 ** Math.min(attempt, 10), REPLICATION_SHORT_WAIT_MS);
}

async function changedOrLater(changed: Promise<void>, milliseconds: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([changed, new Promise<void>((resolve) => { timer = setTimeout(resolve, milliseconds); })]);
  clearTimeout(timer);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function beforeDeadline<T>(
  operation: Promise<T>, deadline: number,
): Promise<{ readonly completed: true; readonly value: T } | { readonly completed: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation.then((value) => ({ completed: true as const, value })),
      new Promise<{ readonly completed: false }>((resolve) => {
        const schedule = () => {
          const remaining = deadline - Date.now();
          if (remaining <= 0) resolve({ completed: false });
          else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
        };
        schedule();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
