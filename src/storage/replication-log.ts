import { ClickHouseError } from '../error-definitions.js';
import type { ReplicatedTtlMerge } from './merge-tree.js';
import type { AttachedPart } from './table-partitions.js';

export interface ReplicationLogEntry {
  readonly createdAt?: number;
  /** `state` is not in the log. A replica that fell far behind gets it instead of the entries that are gone. */
  readonly kind?: 'insert' | 'merge' | 'mutation' | 'metadata' | 'state';
  readonly database: string;
  readonly table: string;
  readonly parts: readonly string[];
  readonly replacedParts?: readonly string[];
  readonly ttl?: ReplicatedTtlMerge;
  readonly ttlMutationId?: string;
  readonly partialMutation?: true;
  /** The new definition of the table, in an entry of the kind `metadata`. The parts fit to it, and the replaced parts did not. */
  readonly definition?: string;
  /** The indexes whose files in the parts are not valid any more. */
  readonly removedIndexes?: readonly string[];
  /** The replaced parts go to the directory `detached`. */
  readonly detached?: true;
  /** The detached parts that have come back. */
  readonly attached?: readonly AttachedPart[];
  readonly source: {
    readonly replicaName: string;
    readonly host: string;
    readonly port: number;
  };
}

/** The parts of a table after all log entries up to `pointer`. Those entries are not needed any more. */
export interface LogState {
  readonly pointer: number;
  readonly parts: readonly string[];
  /** The definition after the last entry that changed it. Without one it is still the first definition. */
  readonly definition?: string;
  /** The parts that were attached last. A replica that comes back can still have them as detached ones. */
  readonly attached?: readonly AttachedPart[];
}

const ATTACHED_PARTS_KEPT = 1_000;

export const EMPTY_LOG_STATE: LogState = { pointer: -1, parts: [] };

/** An error after which it is certain that the other replicas do not know the new parts. */
export class NotPublishedError extends ClickHouseError {
  constructor(cause: unknown) {
    super('KEEPER_EXCEPTION', cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'NotPublishedError';
  }
}

/** Whether an entry takes parts away. */
export function replacesParts({ kind }: ReplicationLogEntry): boolean {
  return kind === 'merge' || kind === 'mutation' || kind === 'metadata' || kind === 'state';
}

/** Whether an entry has to wait for the ones before it. An ATTACH ends what a DETACH has begun: after it no replica has the detached parts. */
export function dependsOnEarlier(entry: ReplicationLogEntry): boolean {
  return replacesParts(entry) || entry.attached !== undefined;
}

export function readLogEntry(data: Buffer): ReplicationLogEntry {
  const value: unknown = JSON.parse(data.toString('utf8'));
  if (typeof value !== 'object' || value === null) throw new Error('Invalid Keeper replication log entry');
  const entry = value as Partial<ReplicationLogEntry>;
  if ((entry.createdAt !== undefined && (!Number.isSafeInteger(entry.createdAt) || entry.createdAt < 0)) ||
      (entry.kind !== undefined && !['insert', 'merge', 'mutation', 'metadata', 'state'].includes(entry.kind)) ||
      (entry.definition !== undefined && (typeof entry.definition !== 'string' || entry.kind !== 'metadata' && entry.kind !== 'state')) ||
      (entry.replacedParts !== undefined && !isListOfNames(entry.replacedParts)) ||
      (entry.removedIndexes !== undefined && !isListOfNames(entry.removedIndexes)) ||
      (entry.attached !== undefined && !isListOfAttachedParts(entry.attached)) || (entry.detached !== undefined && entry.detached !== true) ||
      (entry.ttlMutationId !== undefined && (entry.kind !== 'mutation' ||
        typeof entry.ttlMutationId !== 'string' || !/^mutation_\d+\.txt$/.test(entry.ttlMutationId))) ||
      (entry.partialMutation !== undefined && (entry.partialMutation !== true || entry.ttlMutationId === undefined)) ||
      (entry.ttl !== undefined && (entry.kind !== 'merge' || typeof entry.ttl !== 'object' || entry.ttl === null ||
        !Number.isSafeInteger(entry.ttl.time) || entry.ttl.time < 0 || !Array.isArray(entry.ttl.partitions) ||
        entry.ttl.partitions.some((partition) => typeof partition !== 'string' || partition.length === 0))) ||
      typeof entry.database !== 'string' || typeof entry.table !== 'string' || !isListOfNames(entry.parts) ||
      ((entry.kind === 'merge' || entry.kind === 'mutation' || entry.kind === 'state') &&
        (!isListOfNames(entry.replacedParts) || entry.replacedParts.length === 0 && entry.kind !== 'state')) ||
      typeof entry.source !== 'object' || entry.source === null ||
      typeof entry.source.replicaName !== 'string' || entry.source.replicaName === '' ||
      typeof entry.source.host !== 'string' || entry.source.host.trim() === '' ||
      !Number.isSafeInteger(entry.source.port) || (entry.source.port as number) < 1 ||
      (entry.source.port as number) > 65_535) {
    throw new Error('Invalid Keeper replication log entry');
  }
  return entry as ReplicationLogEntry;
}

export function readLogState(data: Buffer): LogState {
  const state = JSON.parse(data.toString('utf8')) as Partial<LogState>;
  if (!Number.isSafeInteger(state.pointer) || state.pointer! < -1 || !isListOfNames(state.parts) ||
      state.definition !== undefined && typeof state.definition !== 'string' || state.attached !== undefined && !isListOfAttachedParts(state.attached)) {
    throw new Error('Invalid state of the Keeper replication log');
  }
  return state as LogState;
}

function isListOfNames(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((name) => typeof name === 'string');
}

function isListOfAttachedParts(value: unknown): value is readonly AttachedPart[] {
  return Array.isArray(value) && value.every((part: Partial<AttachedPart> | null) => typeof part?.name === 'string' && typeof part.uuid === 'string');
}

/** The state after more entries, in the order of the log. */
export function foldLog(state: LogState, entries: readonly ReplicationLogEntry[], pointer: number): LogState {
  const parts = new Set(state.parts);
  let { definition } = state;
  for (const entry of entries) {
    definition = entry.definition ?? definition;
    for (const part of entry.replacedParts ?? []) parts.delete(part);
    for (const part of entry.parts) parts.add(part);
  }
  const attached = [...state.attached ?? [], ...entries.flatMap((entry) => entry.attached ?? [])].slice(-ATTACHED_PARTS_KEPT);
  return { pointer, parts: [...parts], ...(definition === undefined ? {} : { definition }), ...(attached.length === 0 ? {} : { attached }) };
}

export function queueType({ kind }: ReplicationLogEntry): string {
  switch (kind) {
    case 'merge': return 'MERGE_PARTS';
    case 'mutation': return 'MUTATE_PART';
    case 'metadata': return 'ALTER_METADATA';
    case 'state': return 'REPLACE_RANGE';
    default: return 'GET_PART';
  }
}

export function sequenceOf(name: string, prefix: string): number | undefined {
  const match = new RegExp(`^${prefix}(\\d+)$`).exec(name);
  if (match === null) return undefined;
  const sequence = Number(match[1]);
  return Number.isSafeInteger(sequence) ? sequence : undefined;
}

export interface NumberedName {
  readonly name: string;
  readonly sequence: number;
}

/** Sequential nodes with a prefix, in the order in which they were created. */
export function numberedNames(names: readonly string[], prefix: string): NumberedName[] {
  return names.flatMap((name) => {
    const sequence = sequenceOf(name, prefix);
    return sequence === undefined ? [] : [{ name, sequence }];
  }).sort((left, right) => left.sequence - right.sequence);
}

export function sequentialName(prefix: string, sequence: number): string {
  return prefix + String(sequence).padStart(10, '0');
}
