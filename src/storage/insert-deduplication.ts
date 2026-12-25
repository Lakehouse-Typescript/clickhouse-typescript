import { createHash } from 'node:crypto';
import type { ColumnDefinition, ColumnValue } from './types.js';

/** So many digits of a key stand for the partition. The others stand for all rows of the insert, as in ClickHouse. */
const PARTITION_DIGITS = 16;
const REMEMBERED = /^([0-9a-f]{64})(?:_(\d+))?$/;

/** An insert into one partition. The block number tells which part got the rows. Older versions did not store it. */
export interface RememberedInsert {
  readonly key: string;
  readonly block?: number;
}

/** The inserts whose rows were removed on purpose, so that the same rows can be inserted again. */
export type ForgottenInserts = 'all' | readonly ForgottenPartition[];

export interface ForgottenPartition {
  readonly partition: string;
  /** The ranges of the block numbers, if the partition still has other parts. */
  readonly blocks?: readonly (readonly [first: number, last: number])[];
}

/** Text for a hash. JSON alone would write NaN, the infinities and NULL in the same way, and it has no bigint. */
function hashedText(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, shown: unknown) {
    const item = this[key];
    if (typeof item === 'bigint') return { bigint: String(item) };
    if (typeof item === 'number') return Number.isFinite(item) && !Object.is(item, -0) ? item : { number: Object.is(item, -0) ? '-0' : String(item) };
    if (item instanceof Uint8Array) return { bytes: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('base64') };
    return shown;
  });
}

const digest = (value: unknown): string => createHash('sha256').update(hashedText(value)).digest('hex');

const partitionDigits = (partitionName: string): string => digest(partitionName).slice(0, PARTITION_DIGITS);

interface InsertDescription {
  readonly token?: string;
  /** The columns that the insert names. Without them it has all columns. */
  readonly columns?: readonly string[];
  /** The number of the block, if an insert has several ones. They can be equal. */
  readonly block?: number;
}

/**
 * What tells an insert from others: its token, or else the columns that it names with their rows, before the defaults of other columns.
 * The name of the table does not count, because its replicas can have different ones.
 */
export class InsertDeduplication {
  private content: (() => unknown) | undefined;
  private digest: string | undefined;

  constructor(private readonly description: InsertDescription = {}, private readonly cause?: { readonly insert: InsertDeduplication; readonly view: string }) {
    if (cause !== undefined) this.content = () => ({ insert: cause.insert.hash(), view: cause.view });
    else if (description.token !== undefined) this.content = () => ({ token: description.token });
  }

  /** Tells the rows of the insert. Only the first call counts, because the rows are converted if the table changes at the same time. */
  identify(columns: readonly ColumnDefinition[], rows: readonly Readonly<Record<string, ColumnValue>>[]): void {
    this.content ??= () => {
      const definitions = new Map(columns.filter((column) => column.defaultKind !== 'ALIAS').map((column) => [column.name, column]));
      const named = (this.description.columns ?? [...definitions.keys()]).flatMap((name) => definitions.get(name) ?? []);
      const { block = 0 } = this.description;
      return {
        columns: named.map(({ name, type }) => [name, type]), rows: rows.map((row) => named.map(({ name }) => row[name])),
        ...(block === 0 ? {} : { block }),
      };
    };
  }

  /** The key of the insert for one of its partitions. */
  keyOf(partitionName: string): string {
    return partitionDigits(partitionName) + this.hash().slice(PARTITION_DIGITS);
  }

  get hasToken(): boolean {
    return this.description.token !== undefined;
  }

  /** The insert of one block, if the rows come in several ones. */
  ofBlock(block: number): InsertDeduplication {
    return this.hasToken ? this : new InsertDeduplication({ ...this.description, block });
  }

  /** The insert of a materialized view is known by the insert that caused it, because different ones can have the same result. */
  ofView(view: string): InsertDeduplication {
    return new InsertDeduplication({}, { insert: this, view });
  }

  /** The token for another server. Without one, that server compares the rows that it gets. */
  get remoteToken(): string | undefined {
    return this.cause === undefined ? this.description.token : this.hash();
  }

  private hash(): string {
    if (this.content === undefined) throw new Error('The rows of the insert are not known yet');
    return this.digest ??= digest(this.content());
  }
}

export function insertText({ key, block }: RememberedInsert): string {
  return block === undefined ? key : `${key}_${block}`;
}

export function parseInsert(text: string): RememberedInsert | undefined {
  const match = REMEMBERED.exec(text);
  if (match === null) return undefined;
  const [, key, block] = match;
  return { key: key!, ...(block === undefined ? {} : { block: Number(block) }) };
}

export interface RemovedPart {
  readonly partitionName: string;
  readonly minBlockNumber?: number;
  readonly maxBlockNumber?: number;
}

/** What to forget when a whole partition is removed, even if it has no parts any more. */
export function insertsOfPartition(partitionName: string): ForgottenPartition {
  return { partition: partitionDigits(partitionName) };
}

/** What to forget when parts are removed. `remaining` has the partitions that still have parts. */
export function insertsOfParts(removed: readonly RemovedPart[], remaining: ReadonlySet<string>): readonly ForgottenPartition[] {
  const partitions = new Map<string, (readonly [number, number])[]>();
  for (const { partitionName, minBlockNumber, maxBlockNumber } of removed) {
    const blocks = partitions.get(partitionName) ?? [];
    if (minBlockNumber !== undefined && maxBlockNumber !== undefined) blocks.push([minBlockNumber, maxBlockNumber]);
    partitions.set(partitionName, blocks);
  }
  return [...partitions].map(([partitionName, blocks]) =>
    ({ partition: partitionDigits(partitionName), ...(remaining.has(partitionName) ? { blocks } : {}) }));
}

/** Whether an insert can be a forgotten one. Its block number tells more. */
export function isInForgottenPartition(forgotten: ForgottenInserts, key: string): boolean {
  return forgotten === 'all' || forgotten.some(({ partition }) => key.startsWith(partition));
}

export function isForgotten(forgotten: ForgottenInserts, { key, block }: RememberedInsert): boolean {
  return forgotten === 'all' || forgotten.some(({ partition, blocks }) => key.startsWith(partition) &&
    (blocks === undefined || block !== undefined && blocks.some(([first, last]) => first <= block && block <= last)));
}
