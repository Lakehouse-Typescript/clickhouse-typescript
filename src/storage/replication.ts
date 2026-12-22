import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { ClickHouseConfiguration } from '../distributed/clusters.js';
import { ZooKeeperClient } from '../protocol/zookeeper.js';
import type { ColumnValue, PartMetadata, TableMetadata, TableTtlRule } from './types.js';
import type { MergeTreeStore, ReplicatedTableHooks, ReplicatedTtlMerge, ReplicatedTableMutation } from './merge-tree.js';
import type { SyncReplicaMode } from './background-actions.js';

interface ActiveReplica {
  readonly host: string;
  readonly port: number;
  readonly token: string;
}

interface PartSource {
  readonly host: string;
  readonly port: number;
}

interface ReplicationLogEntry {
  readonly createdAt?: number;
  readonly kind?: 'insert' | 'merge' | 'mutation' | 'metadata';
  readonly database: string;
  readonly table: string;
  readonly parts: readonly string[];
  readonly replacedParts?: readonly string[];
  readonly ttl?: ReplicatedTtlMerge;
  readonly ttlMutationId?: string;
  readonly partialMutation?: true;
  readonly source: {
    readonly replicaName: string;
    readonly host: string;
    readonly port: number;
  };
}

interface QueueAttempt {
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
  readonly metadata: TableMetadata;
  readonly token: string;
  readonly logPath: string;
  readonly pointerPath: string;
  readonly pullPointerPath: string;
  readonly queuePath: string;
  readonly mergeLockPath: string;
  readonly operationLockPath: string;
  readonly deduplicationPath: string;
  readonly deduplicationLogPath: string;
}

export interface ReplicationRuntimeOptions {
  readonly host: string;
  readonly port: number;
}

const REPLICATION_POLL_INTERVAL_MS = 500;
const REPLICATION_LOCK_RETRY_MS = 100;
const REPLICATION_LOCK_TIMEOUT_MS = 30 * 60 * 1_000;
const REPLICATION_SYNC_TIMEOUT_MS = 120_000;
const REPLICATED_DEDUPLICATION_WINDOW = 10_000;

export class ReplicatedMergeTreeRuntime implements ReplicatedTableHooks {
  private readonly keeper: ZooKeeperClient;
  private readonly registeredTables = new Map<string, RegisteredTable>();
  private readonly mergeLeases = new Map<string, string>();
  private readonly operationLeases = new Map<string, string>();
  private readonly pollingTables = new Set<string>();
  private readonly pollTasks = new Map<string, Promise<void>>();
  private readonly pollFailureCounts = new Map<string, number>();
  private readonly queueAttempts = new Map<string, QueueAttempt>();
  private readonly lastQueueUpdates = new Map<string, number>();
  private readonly queueUpdateErrors = new Map<string, string>();
  private readonly readonlySince = new Map<string, number>();
  private readonly importedTableMutations = new Map<string, Set<string>>();
  private readonly acknowledgedTableMutations = new Map<string, Set<string>>();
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
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('ReplicatedMergeTree runtime is closed');
    this.running = true;
    for (const database of await this.store.listDatabases()) {
      for (const table of await this.store.listTables(database)) {
        const metadata = await this.store.describeTable(database, table);
        if (metadata.engine === 'ReplicatedMergeTree') await this.registerTable(metadata, false, true);
      }
    }
    for (const key of this.registeredTables.keys()) this.schedulePolling(key);
  }

  async close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.closed = true;
    this.running = false;
    this.shutdown.abort();
    this.closing = this.finishClose();
    return this.closing;
  }

  private async finishClose(): Promise<void> {
    await Promise.allSettled([...this.pollTasks.values()]);
    this.registeredTables.clear();
    this.mergeLeases.clear();
    this.operationLeases.clear();
    this.pollFailureCounts.clear();
    this.queueAttempts.clear();
    this.lastQueueUpdates.clear();
    this.queueUpdateErrors.clear();
    this.readonlySince.clear();
    this.importedTableMutations.clear();
    this.acknowledgedTableMutations.clear();
    this.keeper.close();
  }

  async registerTable(metadata: TableMetadata, resetPointer = false, recoverSharedTtl = false): Promise<void> {
    if (this.closed) throw new Error('ReplicatedMergeTree runtime is closed');
    if (metadata.engine !== 'ReplicatedMergeTree' ||
        metadata.replicationPath === undefined || metadata.replicaName === undefined) {
      throw new Error('ReplicatedMergeTree table metadata requires a Keeper path and replica name');
    }
    const key = tableKey(metadata.database, metadata.name);
    if (this.registeredTables.has(key)) return;

    const root = metadata.replicationPath;
    const replicasPath = `${root}/replicas`;
    const logPath = `${root}/log`;
    const blocksPath = `${root}/blocks`;
    const deduplicationPath = `${blocksPath}/deduplication`;
    const deduplicationLogPath = `${deduplicationPath}/log`;
    const mergeLockPath = `${root}/merge_locks`;
    const operationLockPath = `${root}/operation_locks`;
    const replicaPath = `${replicasPath}/${metadata.replicaName}`;
    const pointerPath = `${replicaPath}/log_pointer`;
    const pullPointerPath = `${replicaPath}/pull_pointer`;
    const queuePath = `${replicaPath}/queue`;
    const ttlDonePath = `${replicaPath}/ttl_mutation_done`;
    const activePath = `${replicaPath}/is_active`;
    await Promise.all([
      this.keeper.ensurePath(replicasPath),
      this.keeper.ensurePath(logPath),
      this.keeper.ensurePath(blocksPath),
      this.keeper.ensurePath(deduplicationLogPath),
      this.keeper.ensurePath(mergeLockPath),
      this.keeper.ensurePath(operationLockPath),
      this.keeper.ensurePath(`${root}/ttl_mutations`),
    ]);

    const signature = Buffer.from(schemaSignature(metadata), 'utf8');
    const metadataPath = `${root}/metadata`;
    if (await this.keeper.exists(metadataPath) === undefined) {
      await this.keeper.createPersistent(metadataPath, signature);
    }
    const existingSignature = await this.keeper.getData(metadataPath);
    if (recoverSharedTtl && !matchesSchemaSignature(existingSignature.data, metadata)) {
      const rules = sharedTtlRules(existingSignature.data, metadata);
      await this.store.applyReplicatedTableTtl(metadata.database, metadata.name, rules);
      metadata = await this.store.describeTable(metadata.database, metadata.name);
    }
    if (!matchesSchemaSignature(existingSignature.data, metadata)) {
      throw new Error(`ReplicatedMergeTree schema at ${root} does not match ${metadata.database}.${metadata.name}`);
    }

    await this.keeper.ensurePath(replicaPath);
    if (await this.keeper.exists(pointerPath) === undefined) {
      await this.keeper.createPersistent(pointerPath, Buffer.from('-1', 'utf8'));
    }
    if (await this.keeper.exists(activePath) !== undefined) {
      throw new Error(`Replica ${metadata.replicaName} is already active at ${root}`);
    }
    await this.keeper.ensurePath(queuePath);
    await this.keeper.ensurePath(ttlDonePath);
    if (resetPointer) {
      for (const entry of await this.keeper.getChildren(queuePath)) await this.keeper.delete(`${queuePath}/${entry}`);
      for (const entry of await this.keeper.getChildren(ttlDonePath)) await this.keeper.delete(`${ttlDonePath}/${entry}`);
      await this.keeper.setData(pointerPath, Buffer.from('-1', 'utf8'));
      if (await this.keeper.exists(pullPointerPath) === undefined) {
        await this.keeper.createPersistent(pullPointerPath, Buffer.from('-1', 'utf8'));
      } else {
        await this.keeper.setData(pullPointerPath, Buffer.from('-1', 'utf8'));
      }
    } else {
      await this.keeper.createPersistent(pullPointerPath, Buffer.from((await this.keeper.getData(pointerPath)).data));
    }
    const token = randomUUID();
    const active: ActiveReplica = { host: this.options.host, port: this.options.port, token };
    await this.keeper.createEphemeral(activePath, Buffer.from(JSON.stringify(active), 'utf8'));
    this.registeredTables.set(key, {
      metadata,
      token,
      logPath,
      pointerPath,
      pullPointerPath,
      queuePath,
      mergeLockPath,
      operationLockPath,
      deduplicationPath,
      deduplicationLogPath,
    });
    if (this.running) this.schedulePolling(key);
  }

  async unregisterTable(database: string, table: string): Promise<void> {
    const key = tableKey(database, table);
    const registered = this.registeredTables.get(key);
    this.registeredTables.delete(key);
    this.pollingTables.delete(key);
    this.pollFailureCounts.delete(key);
    this.lastQueueUpdates.delete(key);
    this.queueUpdateErrors.delete(key);
    this.readonlySince.delete(key);
    this.importedTableMutations.delete(key);
    this.acknowledgedTableMutations.delete(key);
    for (const attempt of this.queueAttempts.keys()) {
      if (attempt.startsWith(key + '/')) this.queueAttempts.delete(attempt);
    }
    await this.pollTasks.get(key)?.catch(() => undefined);
    if (registered?.metadata.replicationPath !== undefined && registered.metadata.replicaName !== undefined) {
      const activePath = `${registered.metadata.replicationPath}/replicas/${registered.metadata.replicaName}/is_active`;
      if (await this.keeper.exists(activePath) !== undefined) await this.keeper.delete(activePath);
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
      await this.pollTable(key);
      const current = await this.store.describeTable(metadata.database, metadata.name);
      const shared = await this.keeper.getData(`${metadata.replicationPath}/metadata`);
      if (!matchesSchemaSignature(shared.data, current)) throw new Error('Replicated table metadata is waiting for the replication queue');
    } catch (error) {
      await this.releaseInsert(metadata);
      throw error;
    }
  }

  async releaseInsert(metadata: TableMetadata): Promise<void> {
    await this.releaseLease(metadata, this.operationLeases, 'operation');
  }

  async isDuplicateInsert(metadata: TableMetadata, deduplicationKey: string): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(deduplicationKey)) {
      throw new Error('Replicated insert has an invalid deduplication key');
    }
    const registered = this.registeredTable(metadata);
    if (this.operationLeases.get(tableKey(metadata.database, metadata.name)) === undefined) {
      throw new Error('Replicated INSERT is missing its Keeper operation lease');
    }
    await this.pruneInsertDeduplicationLog(registered);
    return await this.keeper.exists(`${registered.deduplicationPath}/${deduplicationKey}`) !== undefined;
  }

  async publishParts(
    metadata: TableMetadata,
    parts: readonly PartMetadata[],
    deduplicationKey: string,
  ): Promise<void> {
    if (parts.length === 0) return;
    if (!/^[0-9a-f]{64}$/.test(deduplicationKey)) {
      throw new Error('Replicated insert has an invalid deduplication key');
    }
    const registered = this.registeredTable(metadata);
    const operationLease = this.operationLeases.get(tableKey(metadata.database, metadata.name));
    if (operationLease === undefined) throw new Error('Replicated INSERT is missing its Keeper operation lease');
    const entry: ReplicationLogEntry = {
      kind: 'insert',
      database: metadata.database,
      table: metadata.name,
      parts: parts.map((part) => part.name),
      source: {
        replicaName: metadata.replicaName!,
        host: this.options.host,
        port: this.options.port,
      },
    };
    await this.publishWithLeases(registered, entry, [operationLease], deduplicationKey);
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
      const signature = await this.keeper.getData(`${metadata.replicationPath}/metadata`);
      if (matchesSchemaSignature(signature.data, metadata) && await this.allReplicasCaughtUp(registered) &&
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
    try {
      await this.releaseMerge(metadata);
    } finally {
      await this.releaseInsert(metadata);
    }
    if (!this.closed) {
      await this.store.scheduleMergeIfNeeded(metadata.database, metadata.name);
    }
  }

  async waitForReplicas(metadata: TableMetadata): Promise<void> {
    const registered = this.registeredTable(metadata);
    const key = tableKey(metadata.database, metadata.name);
    const deadline = Date.now() + REPLICATION_SYNC_TIMEOUT_MS;
    while (!this.closed) {
      await this.pollTable(key);
      if (await this.allReplicasCaughtUp(registered)) return;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ReplicatedMergeTree replicas on ${metadata.database}.${metadata.name}`);
      }
      await sleep(REPLICATION_POLL_INTERVAL_MS);
    }
    throw new Error('ReplicatedMergeTree runtime is closed');
  }

  async waitForPublishedMutation(metadata: TableMetadata, sequence: number, onlyActive: boolean): Promise<void> {
    const registered = this.registeredTable(metadata);
    const replicasPath = `${metadata.replicationPath}/replicas`;
    const replicas = await this.keeper.getChildren(replicasPath);
    while (!this.closed && this.registeredTables.get(tableKey(metadata.database, metadata.name)) === registered) {
      let pending = false;
      const inactive: string[] = [];
      for (const replica of replicas) {
        if (replica === metadata.replicaName) continue;
        const path = `${replicasPath}/${replica}`;
        if (await this.keeper.exists(`${path}/log_pointer`) !== undefined &&
            await this.readPointer(`${path}/log_pointer`) >= sequence) continue;
        if (await this.keeper.exists(`${path}/is_active`) === undefined) {
          if (!onlyActive) inactive.push(replica);
          continue;
        }
        pending = true;
      }
      if (inactive.length > 0) {
        throw new Error(`Mutation is unfinished because replicas are inactive: ${inactive.join(', ')}`);
      }
      if (!pending) return;
      await sleep(REPLICATION_POLL_INTERVAL_MS);
    }
    throw new Error('ReplicatedMergeTree runtime is closed or the table was removed');
  }

  async waitForReplicatedTableMutation(metadata: TableMetadata, id: string, onlyActive: boolean): Promise<void> {
    if (!/^mutation_\d+\.txt$/.test(id)) throw new Error('Invalid replicated mutation identifier');
    const registered = this.registeredTable(metadata);
    const key = tableKey(metadata.database, metadata.name);
    await this.acknowledgeTableMutations(registered, [id]);
    const replicasPath = `${metadata.replicationPath}/replicas`;
    const replicas = await this.keeper.getChildren(replicasPath);
    while (!this.closed && this.registeredTables.get(key) === registered) {
      if (await this.keeper.exists(`${metadata.replicationPath}/ttl_mutations/${id}`) === undefined) {
        throw new Error(`Mutation ${id} was cancelled`);
      }
      let pending = false;
      const inactive: string[] = [];
      for (const replica of replicas) {
        const path = `${replicasPath}/${replica}`;
        if (await this.keeper.exists(`${path}/ttl_mutation_done/${id}`) !== undefined) continue;
        if (await this.keeper.exists(`${path}/is_active`) === undefined) {
          if (!onlyActive) inactive.push(replica);
          continue;
        }
        pending = true;
      }
      if (inactive.length > 0) {
        throw new Error(`Mutation ${id} is unfinished because replicas are inactive: ${inactive.join(', ')}`);
      }
      if (!pending) return;
      await sleep(REPLICATION_POLL_INTERVAL_MS);
    }
    throw new Error('ReplicatedMergeTree runtime is closed or the table was removed');
  }

  resumeTable(database: string, table: string): void {
    const key = tableKey(database, table);
    if (!this.running || !this.registeredTables.has(key)) return;
    void this.pollTable(key).catch((error: unknown) => {
      if (!this.closed) process.emitWarning(error instanceof Error ? error : new Error(String(error)));
    });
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
      for (const entry of names) {
        if (mode === 'LIGHTWEIGHT') {
          const data = await this.keeper.getData(`${registered.queuePath}/${entry.name}`);
          const log = validateLogEntry(JSON.parse(data.data.toString('utf8')) as unknown);
          if (log.kind === 'merge' || log.kind === 'mutation' || log.kind === 'metadata') continue;
          if (sourceReplicas !== undefined && sourceReplicas.length > 0 &&
              !sourceReplicas.includes(log.source.replicaName) && replicas?.includes(log.source.replicaName)) continue;
        }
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
    if (registered === undefined) return [];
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
    let error = '';
    try {
      queue = await this.queueSnapshot(registered);
      pulled = await this.readPointer(registered.pullPointerPath);
      const log = await this.keeper.getChildren(registered.logPath);
      logMax = log.reduce((max, name) => Math.max(max, sequenceOf(name, 'entry-') ?? 0), 0);
      const replicasPath = `${metadata.replicationPath}/replicas`;
      const replicas = await this.keeper.getChildren(replicasPath);
      active = await Promise.all(replicas.map(async (replica): Promise<readonly [string, number]> =>
        [replica, Number(await this.keeper.exists(`${replicasPath}/${replica}/is_active`) !== undefined)]));
      this.readonlySince.delete(key);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      if (!this.readonlySince.has(key)) this.readonlySince.set(key, Date.now());
    }
    const readonly = !this.running || error !== '';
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
      readonly_start_time: readonlyAt === undefined ? null : seconds(readonlyAt), is_session_expired: 0,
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
      lost_part_count: 0n, last_queue_update_exception: this.queueUpdateErrors.get(key) ?? '',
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
        const entry = validateLogEntry(JSON.parse(node.data.toString('utf8')) as unknown);
        const attempt = this.queueAttempts.get(`${key}/${name}`);
        return { name, entry, createdAt: entry.createdAt ?? Number(node.stat.ctime.readBigInt64BE()),
          ...(attempt === undefined ? {} : { attempt: { ...attempt } }) };
      } catch (error) {
        if (await this.keeper.exists(path) === undefined) return undefined;
        throw error;
      }
    }));
    return snapshots.filter((item): item is QueueSnapshotEntry => item !== undefined);
  }

  async releaseMerge(metadata: TableMetadata): Promise<void> {
    await this.releaseLease(metadata, this.mergeLeases, 'merge');
  }

  async publishMerge(
    metadata: TableMetadata,
    replacedParts: readonly string[],
    parts: readonly PartMetadata[],
    ttl?: ReplicatedTtlMerge,
  ): Promise<void> {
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
      source: {
        replicaName: metadata.replicaName!,
        host: this.options.host,
        port: this.options.port,
      },
    };
    await this.publishWithLeases(registered, entry, [mergeLease]);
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
      throw new Error('Replicated mutation is missing its Keeper operation lease');
    }
    const entry: ReplicationLogEntry = {
      kind: 'mutation',
      database: metadata.database,
      table: metadata.name,
      parts: parts.map((part) => part.name),
      replacedParts,
      ...(ttlMutationId === undefined ? {} : { ttlMutationId }),
      ...(partial === undefined ? {} : { partialMutation: partial }),
      source: {
        replicaName: metadata.replicaName!,
        host: this.options.host,
        port: this.options.port,
      },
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

  async publishTableTtl(metadata: TableMetadata, updated: TableMetadata, mutation?: ReplicatedTableMutation): Promise<void> {
    const registered = this.registeredTable(metadata);
    const key = tableKey(metadata.database, metadata.name);
    const operationLease = this.operationLeases.get(key);
    const mergeLease = this.mergeLeases.get(key);
    if (operationLease === undefined || mergeLease === undefined) {
      throw new Error('Replicated TTL change is missing its Keeper leases');
    }
    const path = `${registered.metadata.replicationPath}/metadata`;
    const previous = await this.keeper.getData(path);
    if (!matchesSchemaSignature(previous.data, metadata)) throw new Error('Replicated table metadata changed');
    const operations = [
      { kind: 'check' as const, path: operationLease },
      { kind: 'check' as const, path: mergeLease },
      { kind: 'setData' as const, path, data: Buffer.from(schemaSignature(updated), 'utf8'), version: previous.stat.version },
    ];
    const entry: ReplicationLogEntry = {
      kind: 'metadata', database: metadata.database, table: metadata.name, parts: [], createdAt: Date.now(),
      source: { replicaName: metadata.replicaName!, host: this.options.host, port: this.options.port },
    };
    const logOperation = { kind: 'create' as const, path: `${registered.logPath}/entry-`,
      data: Buffer.from(JSON.stringify(entry), 'utf8'), mode: 'persistentSequential' as const };
    if (mutation !== undefined) {
      if (!/^mutation_\d+\.txt$/.test(mutation.id) || mutation.id !== `mutation_${mutation.cutoff}.txt`) {
        throw new Error('Invalid replicated mutation identifier');
      }
      await this.keeper.transaction([...operations, logOperation, {
        kind: 'create', path: `${registered.metadata.replicationPath}/ttl_mutations/${mutation.id}`,
        data: Buffer.from(JSON.stringify(mutation), 'utf8'),
      }]);
    } else {
      await this.keeper.transaction([...operations, logOperation]);
    }
  }

  private registeredTable(metadata: TableMetadata): RegisteredTable {
    const registered = this.registeredTables.get(tableKey(metadata.database, metadata.name));
    if (registered === undefined) {
      throw new Error(`ReplicatedMergeTree table ${metadata.database}.${metadata.name} is not registered in Keeper`);
    }
    return registered;
  }

  private async tryAcquireQueuedLease(
    registered: RegisteredTable,
    leaseRoot: string,
    operation: string,
  ): Promise<string | undefined> {
    const leasePath = await this.createQueuedLease(registered, leaseRoot, operation);
    try {
      if (await this.isLeaseQueueHead(leaseRoot, leasePath)) return leasePath;
      await this.deleteLeasePath(leasePath);
      return undefined;
    } catch (error) {
      await this.deleteLeasePath(leasePath);
      throw error;
    }
  }

  private async acquireQueuedLease(
    registered: RegisteredTable,
    leaseRoot: string,
    operation: string,
  ): Promise<string> {
    const leasePath = await this.createQueuedLease(registered, leaseRoot, operation);
    const deadline = Date.now() + REPLICATION_LOCK_TIMEOUT_MS;
    try {
      while (!this.closed) {
        if (await this.isLeaseQueueHead(leaseRoot, leasePath)) return leasePath;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for Keeper ${operation} lease on ${registered.metadata.database}.${registered.metadata.name}`);
        }
        await sleep(REPLICATION_LOCK_RETRY_MS);
      }
      throw new Error('ReplicatedMergeTree runtime is closed');
    } catch (error) {
      await this.deleteLeasePath(leasePath);
      throw error;
    }
  }

  private async createQueuedLease(
    registered: RegisteredTable,
    leaseRoot: string,
    operation: string,
  ): Promise<string> {
    const token = randomUUID();
    const owner = {
      token,
      operation,
      replica: registered.metadata.replicaName,
      host: this.options.host,
      acquiredAt: new Date().toISOString(),
    };
    try {
      return await this.keeper.createEphemeralSequential(
        `${leaseRoot}/lease-`,
        Buffer.from(JSON.stringify(owner), 'utf8'),
      );
    } catch (error) {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          for (const name of await this.keeper.getChildren(leaseRoot)) {
            if (sequenceOf(name, 'lease-') === undefined) continue;
            const node = await this.keeper.getData(`${leaseRoot}/${name}`);
            const value = JSON.parse(node.data.toString('utf8')) as { readonly token?: unknown };
            if (value.token === token) return `${leaseRoot}/${name}`;
          }
        } catch {
          // A connection interruption can hide a committed sequential create until retry.
        }
        await sleep(REPLICATION_LOCK_RETRY_MS);
      }
      throw error;
    }
  }

  private async isLeaseQueueHead(leaseRoot: string, leasePath: string): Promise<boolean> {
    const ownSequence = sequenceOf(leasePath.slice(leasePath.lastIndexOf('/') + 1), 'lease-');
    if (ownSequence === undefined) throw new Error(`Invalid Keeper lease path ${leasePath}`);
    const sequences = (await this.keeper.getChildren(leaseRoot))
      .map((name) => sequenceOf(name, 'lease-'))
      .filter((sequence): sequence is number => sequence !== undefined)
      .sort((left, right) => left - right);
    if (!sequences.includes(ownSequence)) {
      throw new Error(`Keeper lease expired while waiting for ${leasePath}`);
    }
    return sequences[0] === ownSequence;
  }

  private async releaseLease(
    metadata: TableMetadata,
    leases: Map<string, string>,
    operation: string,
  ): Promise<void> {
    const key = tableKey(metadata.database, metadata.name);
    const leasePath = leases.get(key);
    if (leasePath === undefined || this.closed) return;
    leases.delete(key);
    try {
      await this.keeper.delete(leasePath);
    } catch (error) {
      if (await this.keeper.exists(leasePath) !== undefined) {
        throw new Error(`Could not release Keeper ${operation} lease for ${metadata.database}.${metadata.name}`, { cause: error });
      }
    }
  }

  private async deleteLeasePath(leasePath: string): Promise<void> {
    try {
      await this.keeper.delete(leasePath);
    } catch (error) {
      if (await this.keeper.exists(leasePath) !== undefined) throw error;
    }
  }

  private async publishWithLeases(
    registered: RegisteredTable,
    entry: ReplicationLogEntry,
    leasePaths: readonly string[],
    deduplicationKey?: string,
  ): Promise<number> {
    const operations = [];
    for (const path of leasePaths) {
      operations.push({ kind: 'check' as const, path });
    }
    if (deduplicationKey !== undefined) {
      operations.push({
        kind: 'create' as const,
        path: `${registered.deduplicationPath}/${deduplicationKey}`,
        data: Buffer.from(deduplicationKey, 'utf8'),
      });
      operations.push({
        kind: 'create' as const,
        path: `${registered.deduplicationLogPath}/entry-`,
        data: Buffer.from(deduplicationKey, 'utf8'),
        mode: 'persistentSequential' as const,
      });
    }
    operations.push({
      kind: 'create' as const,
      path: `${registered.logPath}/entry-`,
      data: Buffer.from(JSON.stringify({ ...entry, createdAt: entry.createdAt ?? Date.now() }), 'utf8'),
      mode: 'persistentSequential' as const,
    });
    const results = await this.keeper.transaction(operations);
    const created = results.at(-1);
    const path = typeof created === 'object' && created !== null && 'path' in created ? created.path : undefined;
    const sequence = typeof path === 'string' ? sequenceOf(path.slice(path.lastIndexOf('/') + 1), 'entry-') : undefined;
    if (sequence === undefined) throw new Error('Keeper did not return the published log sequence');
    return sequence;
  }

  private async pruneInsertDeduplicationLog(registered: RegisteredTable): Promise<void> {
    const entries = (await this.keeper.getChildren(registered.deduplicationLogPath))
      .map((name) => ({ name, sequence: sequenceOf(name, 'entry-') }))
      .filter((entry): entry is { readonly name: string; readonly sequence: number } =>
        entry.sequence !== undefined,
      )
      .sort((left, right) => left.sequence - right.sequence);
    const expired = entries.slice(0, Math.max(0, entries.length - REPLICATED_DEDUPLICATION_WINDOW));
    for (const entry of expired) {
      const entryPath = `${registered.deduplicationLogPath}/${entry.name}`;
      const key = (await this.keeper.getData(entryPath)).data.toString('utf8');
      if (!/^[0-9a-f]{64}$/.test(key)) {
        throw new Error(`Invalid replicated insert deduplication record at ${entryPath}`);
      }
      await this.keeper.transaction([
        { kind: 'delete', path: `${registered.deduplicationPath}/${key}` },
        { kind: 'delete', path: entryPath },
      ]);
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
    const timer = setTimeout(() => {
      void this.pollTable(key).then(
        () => this.pollFailureCounts.delete(key),
        (error: unknown) => {
          if (this.closed) return;
          const failureCount = Math.min((this.pollFailureCounts.get(key) ?? 0) + 1, 6);
          this.pollFailureCounts.set(key, failureCount);
          process.emitWarning(error instanceof Error ? error : new Error(String(error)));
        },
      ).finally(() => {
        this.pollingTables.delete(key);
        this.schedulePolling(key);
      });
    }, Math.min(REPLICATION_POLL_INTERVAL_MS * 2 ** (this.pollFailureCounts.get(key) ?? 0), 30_000));
    timer.unref();
  }

  private async pollTable(key: string): Promise<void> {
    await this.runReplicationTask(key, () => this.pollTableOnce(key));
  }

  private async runReplicationTask<T>(key: string, operation: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('ReplicatedMergeTree runtime is closed');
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

  private async pollTableOnce(key: string): Promise<void> {
    const registered = this.registeredTables.get(key);
    if (!this.running || registered === undefined) return;
    await this.pullLogs(registered, false);
    if (this.closed) return;
    await this.processQueue(registered);
    if (this.closed) return;
    await this.syncTableMutations(registered);
    await this.store.scheduleMergeIfNeeded(registered.metadata.database, registered.metadata.name);
  }

  private async syncTtlMetadata(registered: RegisteredTable): Promise<void> {
    const { database, name, replicationPath } = registered.metadata;
    const metadata = await this.store.describeTable(database, name);
    const shared = (await this.keeper.getData(`${replicationPath}/metadata`)).data;
    if (matchesSchemaSignature(shared, metadata)) return;
    await this.store.applyReplicatedTableTtl(database, name, sharedTtlRules(shared, metadata));
  }

  private async syncTableMutations(registered: RegisteredTable): Promise<void> {
    const { database, name, replicationPath } = registered.metadata;
    const key = tableKey(database, name);
    const imported = this.importedTableMutations.get(key) ?? new Set<string>();
    const path = `${replicationPath}/ttl_mutations`;
    const localIds = this.store.tableMutationIds(database, name);
    const ids = await this.keeper.getChildren(path);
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
      if (matchesSchemaSignature(shared.data, metadata)) {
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
    return (await this.keeper.getChildren(registered.logPath)).every((name) => {
      const sequence = sequenceOf(name, 'entry-');
      return sequence === undefined || sequence <= pulled;
    });
  }

  private async readPointer(path: string): Promise<number> {
    const text = (await this.keeper.getData(path)).data.toString('utf8');
    const value = Number(text);
    if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(value) || value < -1) {
      throw new Error(`Invalid replication pointer at ${path}`);
    }
    return value;
  }

  private async queueEntries(registered: RegisteredTable): Promise<readonly { name: string; sequence: number }[]> {
    return (await this.keeper.getChildren(registered.queuePath))
      .map((name) => ({ name, sequence: sequenceOf(name, 'entry-') }))
      .filter((entry): entry is { name: string; sequence: number } => entry.sequence !== undefined)
      .sort((left, right) => left.sequence - right.sequence);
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
    if (this.store.isBackgroundActionStopped(database, name, 'PULLING REPLICATION LOG')) {
      if (requested) throw new Error('Log pulling is cancelled. (ABORTED)');
      return;
    }
    const lastPulled = await this.readPointer(registered.pullPointerPath);
    const children = (await this.keeper.getChildren(registered.logPath))
      .map((name) => ({ name, sequence: sequenceOf(name, 'entry-') }))
      .filter((entry): entry is { readonly name: string; readonly sequence: number } =>
        entry.sequence !== undefined && entry.sequence > lastPulled,
      )
      .sort((left, right) => left.sequence - right.sequence);

    for (const child of children) {
      if (this.closed) return;
      if (this.store.isBackgroundActionStopped(database, name, 'PULLING REPLICATION LOG')) {
        if (requested) throw new Error('Log pulling is cancelled. (ABORTED)');
        return;
      }
      const node = await this.keeper.getData(`${registered.logPath}/${child.name}`);
      const entry = validateLogEntry(JSON.parse(node.data.toString('utf8')) as unknown);
      const data = entry.createdAt === undefined
        ? Buffer.from(JSON.stringify({ ...entry, createdAt: Number(node.stat.ctime.readBigInt64BE()) }), 'utf8')
        : node.data;
      await this.keeper.transaction([
        { kind: 'create', path: `${registered.queuePath}/${child.name}`, data },
        { kind: 'setData', path: registered.pullPointerPath, data: Buffer.from(String(child.sequence), 'utf8') },
      ]);
    }
    this.lastQueueUpdates.set(tableKey(database, name), Date.now());
  }

  private async processQueue(registered: RegisteredTable, until?: ReadonlySet<string>): Promise<void> {
    const { database, name } = registered.metadata;
    const key = tableKey(database, name);
    const entries = await this.queueEntries(registered);
    if (entries.length === 0) return;
    const lastPulled = await this.readPointer(registered.pullPointerPath);
    const remaining = new Set(entries.map((entry) => entry.name));
    let remainingTargets = until === undefined ? 0 : entries.filter((entry) => until.has(entry.name)).length;
    let firstRemaining = 0;
    let blocked = false;
    let firstError: unknown;
    for (const child of entries) {
      if (this.closed) break;
      if (this.store.isBackgroundActionStopped(database, name, 'REPLICATION QUEUES')) break;
      if (until !== undefined && !until.has(child.name)) {
        blocked = true;
        continue;
      }
      const node = await this.keeper.getData(`${registered.queuePath}/${child.name}`);
      const entry = validateLogEntry(JSON.parse(node.data.toString('utf8')) as unknown);
      const replacement = entry.kind === 'merge' || entry.kind === 'mutation';
      if (blocked && (replacement || entry.kind === 'metadata')) continue;
      if (this.store.isBackgroundActionStopped(database, name, 'FETCHES')) {
        let needsFetch = false;
        for (const part of entry.parts) {
          if (!await this.store.hasStoredReplicatedPart(database, name, part)) needsFetch = true;
        }
        if (needsFetch) {
          const attempt = this.queueAttempt(key, child.name);
          attempt.postponed++;
          attempt.postponeReason = 'Part fetching is stopped';
          attempt.lastPostponeTime = Date.now();
          blocked = true;
          continue;
        }
      }
      const attempt = this.queueAttempt(key, child.name);
      attempt.executing = true;
      attempt.lastAttemptTime = Date.now();
      try {
        if (entry.kind === 'metadata') await this.syncTtlMetadata(registered);
        for (const part of entry.parts) await this.fetchPart(registered, entry, part, !replacement);
        if (replacement) {
          await this.store.replaceReplicatedParts(database, name, entry.parts, entry.replacedParts ?? [], entry.ttl,
            entry.ttlMutationId, entry.partialMutation);
        }
      } catch (error) {
        attempt.tries++;
        attempt.lastException = error instanceof Error ? error.message : String(error);
        attempt.lastExceptionTime = Date.now();
        blocked = true;
        firstError ??= error;
        continue;
      } finally {
        attempt.executing = false;
      }
      remaining.delete(child.name);
      if (until?.has(child.name)) remainingTargets--;
      while (firstRemaining < entries.length && !remaining.has(entries[firstRemaining]!.name)) firstRemaining++;
      const next = entries[firstRemaining];
      const processed = next === undefined ? lastPulled : next.sequence - 1;
      await this.keeper.transaction([
        { kind: 'delete', path: `${registered.queuePath}/${child.name}` },
        { kind: 'setData', path: registered.pointerPath, data: Buffer.from(String(processed), 'utf8') },
      ]);
      this.queueAttempts.delete(`${key}/${child.name}`);
      if (until !== undefined && remainingTargets === 0) break;
    }
    if (firstError !== undefined) throw firstError;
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
    for (const source of await this.partSources(registered, entry)) {
      if (this.closed) throw new Error('ReplicatedMergeTree runtime is closed');
      const baseUrl = new URL(`http://${urlHost(source.host)}:${source.port}/_internal/replication/part`);
      baseUrl.searchParams.set('database', entry.database);
      baseUrl.searchParams.set('table', entry.table);
      baseUrl.searchParams.set('part', part);
      try {
        const manifestResponse = await fetch(baseUrl, {
          headers,
          signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30_000)]),
        });
        if (!manifestResponse.ok) {
          throw new Error(`Part manifest request failed with HTTP ${manifestResponse.status}`);
        }
        const manifest = await manifestResponse.json() as { readonly files?: unknown };
        if (!Array.isArray(manifest.files) || manifest.files.some((file) =>
          typeof file !== 'object' || file === null ||
          typeof (file as { readonly name?: unknown }).name !== 'string' ||
          !Number.isSafeInteger((file as { readonly size?: unknown }).size) ||
          ((file as { readonly size: number }).size < 0)
        )) {
          throw new Error(`Invalid replicated part manifest for ${part}`);
        }
        const files = (manifest.files as { readonly name: string; readonly size: number }[]).map((file) => ({
          name: file.name,
          size: file.size,
          data: responseBody(this.fetchPartFile(baseUrl, file.name, headers)),
        }));
        await this.store.installReplicatedPart(database, table, part, files, activate);
        return;
      } catch (error) {
        if (this.closed) throw error;
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    throw new Error(`Could not fetch replicated part ${part}: ${failures.join('; ')}`);
  }

  private async allReplicasCaughtUp(registered: RegisteredTable): Promise<boolean> {
    let latestEntry = -1;
    for (const name of await this.keeper.getChildren(registered.logPath)) {
      const sequence = sequenceOf(name, 'entry-');
      if (sequence !== undefined && sequence > latestEntry) latestEntry = sequence;
    }
    const replicasPath = `${registered.metadata.replicationPath}/replicas`;
    for (const replicaName of await this.keeper.getChildren(replicasPath)) {
      const replicaPath = `${replicasPath}/${replicaName}`;
      if (await this.keeper.exists(`${replicaPath}/is_active`) === undefined) continue;
      const pointer = await this.keeper.getData(`${replicaPath}/log_pointer`);
      const processedEntry = Number(pointer.data.toString('utf8'));
      if (!Number.isSafeInteger(processedEntry) || processedEntry < -1) {
        throw new Error(`Invalid replication log pointer for replica ${replicaName}`);
      }
      if (processedEntry < latestEntry) return false;
    }
    return true;
  }

  private async partSources(
    registered: RegisteredTable,
    entry: ReplicationLogEntry,
  ): Promise<readonly PartSource[]> {
    const sources: PartSource[] = [{ host: entry.source.host, port: entry.source.port }];
    const seen = new Set(sources.map((source) => `${source.host}:${source.port}`));
    try {
      const replicasPath = `${registered.metadata.replicationPath}/replicas`;
      for (const replicaName of await this.keeper.getChildren(replicasPath)) {
        try {
          const node = await this.keeper.getData(`${replicasPath}/${replicaName}/is_active`);
          const active = JSON.parse(node.data.toString('utf8')) as Partial<ActiveReplica>;
          if (typeof active.host !== 'string' || !Number.isSafeInteger(active.port) ||
              (active.port as number) < 1 || (active.port as number) > 65_535) continue;
          const source = { host: active.host, port: active.port as number };
          const key = `${source.host}:${source.port}`;
          if (seen.has(key)) continue;
          seen.add(key);
          sources.push(source);
        } catch {
          continue;
        }
      }
    } catch {
      return sources;
    }
    return sources;
  }

  private async fetchPartFile(
    baseUrl: URL,
    fileName: string,
    headers: Readonly<Record<string, string>>,
  ): Promise<Response> {
    const url = new URL(baseUrl);
    url.searchParams.set('file', fileName);
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30 * 60 * 1_000)]),
    });
    if (!response.ok) {
      const message = await response.text();
      throw new Error(`Replicated part file request failed with HTTP ${response.status}: ${message}`);
    }
    if (response.body === null) throw new Error('Replicated part file response has no body');
    return response;
  }
}

async function* responseBody(responsePromise: Promise<Response>): AsyncIterable<Uint8Array> {
  const response = await responsePromise;
  const reader = response.body!.getReader();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      if (chunk.value !== undefined) yield chunk.value;
    }
  } finally {
    reader.releaseLock();
  }
}

function schemaSignature(metadata: TableMetadata): string {
  const {
    database: _database,
    name: _name,
    formatVersion: _formatVersion,
    replicationPath: _replicationPath,
    replicaName: _replicaName,
    ttlUnmaterializedParts: _unmaterializedParts,
    nonReplicatedDeduplicationWindowExplicit: _explicitWindow,
    mergeWithTtlTimeout: _ttlTimeout,
    materializeTtlRecalculateOnly: _recalculateOnly,
    ttlOnlyDropParts: _onlyDropParts,
    ...schema
  } = metadata;
  return JSON.stringify(canonicalJson(schema));
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => [key, canonicalJson(entry)]));
}

function matchesSchemaSignature(stored: Buffer, metadata: TableMetadata): boolean {
  const expected = schemaSignature(metadata);
  const actual = stored.toString('utf8');
  if (actual === expected) return true;
  try {
    const previous: unknown = JSON.parse(actual);
    return typeof previous === 'object' && previous !== null &&
      schemaSignature(previous as TableMetadata) === expected;
  } catch {
    return false;
  }
}

function sharedTtlRules(stored: Buffer, metadata: TableMetadata): readonly TableTtlRule[] | undefined {
  const parsed: unknown = JSON.parse(stored.toString('utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid replicated table metadata');
  }
  const shared = parsed as TableMetadata;
  const { ttlRules: _localRules, ...rest } = metadata;
  const candidate: TableMetadata = shared.ttlRules === undefined ? rest : { ...rest, ttlRules: shared.ttlRules };
  if (schemaSignature(candidate) !== schemaSignature(shared)) {
    throw new Error(`ReplicatedMergeTree schema does not match ${metadata.database}.${metadata.name}`);
  }
  return shared.ttlRules;
}

function tableKey(database: string, table: string): string {
  return `${database}.${table}`;
}

function sequenceOf(name: string, prefix: string): number | undefined {
  const match = new RegExp(`^${prefix}(\\d+)$`).exec(name);
  if (match === null) return undefined;
  const sequence = Number(match[1]);
  return Number.isSafeInteger(sequence) ? sequence : undefined;
}

function validateLogEntry(value: unknown): ReplicationLogEntry {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid Keeper replication log entry');
  const entry = value as Partial<ReplicationLogEntry>;
  if ((entry.createdAt !== undefined && (!Number.isSafeInteger(entry.createdAt) || entry.createdAt < 0)) ||
      (entry.kind !== undefined && entry.kind !== 'insert' && entry.kind !== 'merge' && entry.kind !== 'mutation' &&
        entry.kind !== 'metadata') ||
      (entry.kind === 'metadata' && (!Array.isArray(entry.parts) || entry.parts.length !== 0 || entry.replacedParts !== undefined)) ||
      (entry.ttlMutationId !== undefined && (entry.kind !== 'mutation' ||
        typeof entry.ttlMutationId !== 'string' || !/^mutation_\d+\.txt$/.test(entry.ttlMutationId))) ||
      (entry.partialMutation !== undefined && (entry.partialMutation !== true || entry.ttlMutationId === undefined)) ||
      (entry.ttl !== undefined && (entry.kind !== 'merge' || typeof entry.ttl !== 'object' || entry.ttl === null ||
        !Number.isSafeInteger(entry.ttl.time) || entry.ttl.time < 0 || !Array.isArray(entry.ttl.partitions) ||
        entry.ttl.partitions.some((partition) => typeof partition !== 'string' || partition.length === 0))) ||
      typeof entry.database !== 'string' || typeof entry.table !== 'string' ||
      !Array.isArray(entry.parts) || entry.parts.some((part) => typeof part !== 'string') ||
      ((entry.kind === 'merge' || entry.kind === 'mutation') &&
        (!Array.isArray(entry.replacedParts) || entry.replacedParts.length === 0 ||
          entry.replacedParts.some((part) => typeof part !== 'string'))) ||
      typeof entry.source !== 'object' || entry.source === null ||
      typeof entry.source.replicaName !== 'string' || entry.source.replicaName === '' ||
      typeof entry.source.host !== 'string' || entry.source.host.trim() === '' ||
      !Number.isSafeInteger(entry.source.port) || (entry.source.port as number) < 1 ||
      (entry.source.port as number) > 65_535) {
    throw new Error('Invalid Keeper replication log entry');
  }
  return entry as ReplicationLogEntry;
}

function queueType(entry: ReplicationLogEntry): string {
  return entry.kind === 'merge' ? 'MERGE_PARTS' : entry.kind === 'mutation' ? 'MUTATE_PART' :
    entry.kind === 'metadata' ? 'ALTER_METADATA' : 'GET_PART';
}

function seconds(milliseconds: number): number {
  return Math.floor(milliseconds / 1000);
}

function urlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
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
