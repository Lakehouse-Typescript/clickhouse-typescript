import { randomUUID } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { copyFile, link, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ClickHouseError } from '../error-definitions.js';
import { sipHash128 } from './siphash.js';
import { isStored, storageNameOf, type StoredPart } from './table-alteration.js';
import type { TableName } from './table-moves.js';
import type { ColumnDefinition, ColumnValue, DataType, PartitionValue, PartMetadata, TableMetadata } from './types.js';

export type PartSelection =
  | { readonly part: string }
  /** Without a value all partitions are meant. */
  | { readonly value?: PartitionValue; readonly byId?: boolean };

export interface ActivePart {
  readonly metadata: PartMetadata;
  /** The file with the rows that a lightweight DELETE has removed. */
  readonly deleteMask?: string;
}

/** What a command did to a part, as the setting `alter_partition_verbose_result` shows it. */
export interface PartChange {
  readonly partitionName: string;
  readonly part: string;
  readonly oldPart?: string;
  readonly backup?: { readonly name: string; readonly path: string; readonly partPath: string };
}

export interface PartitionHost {
  readonly root: string;
  tablePath(table: TableName): string;
  describe(table: TableName): Promise<TableMetadata>;
  /** Runs an operation while nothing else changes the tables. `changed` are the ones whose parts it exchanges, if not all. */
  lock<T>(tables: readonly TableName[], operation: () => Promise<T>, changed?: readonly TableName[]): Promise<T>;
  activeParts(metadata: TableMetadata): Promise<readonly ActivePart[]>;
  /** The identifier of a partition in the metadata of its parts. */
  partitionId(metadata: TableMetadata, value: PartitionValue): string;
  /** The name of a partition, which ClickHouse calls its ID. */
  partitionName(metadata: TableMetadata, value: PartitionValue): string;
  partitionNameOf(part: string): string | undefined;
  blockNumbers(table: TableName, count: number): Promise<readonly number[]>;
  /** Takes parts out of a table and puts others in, all at once. */
  exchangeParts(
    table: TableName, removed: ReadonlySet<string>, added: readonly { readonly name: string; readonly deleteMask?: string }[], options?: Detachment & Clearance,
  ): Promise<void>;
  /** Writes a part again whose columns had other types. Without rows there is no part. */
  convertPart(part: StoredPart, target: TableMetadata, block: number, convert: ConvertValue): Promise<string | undefined>;
  /** Writes the rows of a part of one table as a part of another table. Without rows there is no part. */
  copyPart(source: TableMetadata, part: PartMetadata, target: TableMetadata, block: number): Promise<string | undefined>;
  removeParts(table: TableName, parts: readonly string[]): Promise<void>;
  bytesOnDisk(table: TableName, parts: ReadonlySet<string>): Promise<number>;
  writeJson(path: string, value: unknown): Promise<void>;
}

/** What an exchange of parts means for the directories `detached` of the replicas. */
export interface Detachment {
  /** The removed parts go there. */
  readonly detached?: true;
  /** The parts that came from there. */
  readonly attached?: readonly AttachedPart[];
}

/** An exchange that removes whole partitions. The same rows can be inserted there again. */
interface Clearance {
  readonly cleared?: 'all' | { readonly partitionName: string };
}

/** The name can also be the one of a part that somebody has copied there from another table. */
export interface AttachedPart {
  readonly name: string;
  readonly uuid: string;
}

/** Converts a stored value to the new type of its column. */
export type ConvertValue = (column: ColumnDefinition, from: DataType, value: ColumnValue, row: Readonly<Record<string, ColumnValue>>) => ColumnValue;

interface DetachedPartInfo {
  /** The types of the files, because the table can get another definition before the part comes back. */
  readonly columns: readonly (readonly [storageName: string, type: string])[];
  readonly deleteMask?: string;
}

const DETACHED = 'detached';
/** What a detached copy has in addition to the files of the part. */
export const DETACHED_INFO = 'detached.json';
const ATTACHING = '.attaching_';
const DETACHING = '.detaching_';
const BACKUPS = '.shadow';

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function directories(path: string): Promise<readonly string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

/** Makes a second directory with the files of a part. Column files never change, so both directories can share them. */
async function linkPart(source: string, target: string): Promise<void> {
  const temporary = join(dirname(target), `.tmp-${randomUUID()}`);
  const copy = async (from: string, to: string, shared: boolean): Promise<void> => {
    await mkdir(to, { recursive: true });
    for (const entry of await readdir(from, { withFileTypes: true })) {
      const file = join(from, entry.name);
      // Index files are written in place.
      if (entry.isDirectory()) await copy(file, join(to, entry.name), entry.name !== 'indexes');
      else if (!shared || entry.name.endsWith('.json')) await copyFile(file, join(to, entry.name), constants.COPYFILE_FICLONE);
      else await link(file, join(to, entry.name)).catch(() => copyFile(file, join(to, entry.name), constants.COPYFILE_FICLONE));
    }
  };
  try {
    await copy(source, temporary, true);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

/** Renews the entry of a file in the checksums of a part. */
async function updateChecksum(partPath: string, name: string, data: Buffer): Promise<void> {
  const path = join(partPath, 'checksums.txt');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  const lines = text.split('\n');
  const index = lines.indexOf(name);
  if (index < 0) return;
  const hash = sipHash128(data);
  lines[index + 1] = `\tsize: ${data.byteLength}`;
  lines[index + 2] = `\thash: ${hash.readBigUInt64LE(0)} ${hash.readBigUInt64LE(8)}`;
  await writeFile(path, lines.join('\n'));
}

function unexpectedName(name: string): ClickHouseError {
  return new ClickHouseError('BAD_DATA_PART_NAME', `Unexpected part name: ${name} for format version: 1.`);
}

const fileTypes = (columns: readonly ColumnDefinition[]) => columns.filter(isStored).map((column) => [storageNameOf(column), column.type] as const);

const changeOf = (part: PartMetadata): PartChange => ({ partitionName: part.partitionName ?? 'all', part: part.name });

/** The definition of a table with the types that the files of a detached part have, if they are not the current ones. */
function formerDefinition(metadata: TableMetadata, info: DetachedPartInfo): TableMetadata | undefined {
  const types = new Map(info.columns as readonly (readonly [string, DataType])[]);
  const former = metadata.columns.map((column) => ({ ...column, type: isStored(column) ? types.get(storageNameOf(column)) ?? column.type : column.type }));
  return former.every((column, index) => column.type === metadata.columns[index]!.type) ? undefined : { ...metadata, columns: former };
}

/** The commands of ALTER TABLE that move, copy or remove whole parts. */
export class TablePartitions {
  constructor(private readonly host: PartitionHost) {}

  /** Fails if a command names a partition or a part that cannot exist. */
  async check(table: TableName, selection: PartSelection): Promise<void> {
    if ('part' in selection) {
      if (this.host.partitionNameOf(selection.part) === undefined) throw unexpectedName(selection.part);
    } else if (selection.value !== undefined && selection.byId !== true) this.host.partitionId(await this.host.describe(table), selection.value);
  }

  /** The size of the parts on the disk. */
  async bytes(table: TableName, selection: PartSelection): Promise<number> {
    const names = new Set((await this.select(await this.host.describe(table), selection)).map((part) => part.metadata.name));
    return names.size === 0 ? 0 : this.host.bytesOnDisk(table, names);
  }

  async isEmpty(table: TableName, selection: PartSelection): Promise<boolean> {
    return (await this.select(await this.host.describe(table), selection)).length === 0;
  }

  async drop(table: TableName, selection: PartSelection): Promise<void> {
    await this.host.lock([table], async () => {
      const metadata = await this.host.describe(table);
      const parts = await this.select(metadata, selection);
      await this.host.exchangeParts(table, new Set(parts.map((part) => part.metadata.name)), [], this.clearanceOf(metadata, selection));
    });
  }

  async detach(table: TableName, selection: PartSelection): Promise<void> {
    await this.host.lock([table], async () => {
      const metadata = await this.host.describe(table);
      const parts = await this.select(metadata, selection);
      const directory = join(this.host.tablePath(table), DETACHED);
      const existing = await directories(directory);
      const known = parts.find((part) => existing.includes(part.metadata.name));
      if (known !== undefined) throw new ClickHouseError('DIRECTORY_ALREADY_EXISTS', `Detached part ${known.metadata.name} already exists`);
      try {
        // The parts leave the table after their copies are complete, and nobody can attach these before. So a crash neither loses nor doubles rows.
        for (const part of parts) await this.copyToDetached(table, metadata, part);
        await this.host.exchangeParts(table, new Set(parts.map((part) => part.metadata.name)), [],
          { ...(parts.length === 0 ? {} : { detached: true }), ...this.clearanceOf(metadata, selection) });
      } finally {
        await this.recover(table);
      }
    });
  }

  /** Makes a hidden copy. Its part has to leave the table before the copy gets its name. */
  private async copyToDetached(table: TableName, metadata: TableMetadata, { metadata: { name }, deleteMask }: ActivePart): Promise<void> {
    const directory = join(this.host.tablePath(table), DETACHED);
    const copy = join(directory, DETACHING + name);
    await mkdir(directory, { recursive: true });
    await rm(copy, { recursive: true, force: true });
    await linkPart(join(this.host.tablePath(table), name), copy);
    const info: DetachedPartInfo = { columns: fileTypes(metadata.columns), ...(deleteMask === undefined ? {} : { deleteMask }) };
    await this.host.writeJson(join(copy, DETACHED_INFO), info);
  }

  /** Copies active parts that are about to leave the table to `detached`. The caller has locked the table. */
  async keepCopies(table: TableName, names: readonly string[]): Promise<void> {
    const metadata = await this.host.describe(table);
    const directory = join(this.host.tablePath(table), DETACHED);
    const existing = new Set(await directories(directory));
    for (const part of await this.host.activeParts(metadata)) {
      const { name } = part.metadata;
      if (!names.includes(name) || existing.has(name)) continue;
      await this.copyToDetached(table, metadata, part);
      // ATTACH waits until this replica has read the log, so the part has left the table before.
      await rename(join(directory, DETACHING + name), join(directory, name));
    }
  }

  /** Deletes detached parts that another replica has attached for all of them. */
  async forgetDetached(table: TableName, parts: readonly AttachedPart[]): Promise<void> {
    const directory = join(this.host.tablePath(table), DETACHED);
    const existing = await directories(directory);
    for (const { name, uuid } of parts) {
      if (!existing.includes(name) || this.host.partitionNameOf(name) === undefined) continue;
      if ((await this.readJson<PartMetadata>(join(directory, name, 'part.json'))).uuid === uuid) await rm(join(directory, name), { recursive: true, force: true });
    }
  }

  async attach(table: TableName, selection: PartSelection, convert: ConvertValue): Promise<readonly PartChange[]> {
    return this.host.lock([table], async () => {
      const metadata = await this.host.describe(table);
      const directory = join(this.host.tablePath(table), DETACHED);
      const parts = await Promise.all((await this.selectDetached(table, metadata, selection)).map(async (name) => {
        const info = await this.readJson<DetachedPartInfo>(join(directory, name, DETACHED_INFO));
        return { name, info, former: formerDefinition(metadata, info), part: await this.readJson<PartMetadata>(join(directory, name, 'part.json')) };
      }));
      const blocks = parts.length === 0 ? [] : await this.host.blockNumbers(table, parts.length);
      const added: { readonly name: string; readonly deleteMask?: string }[] = [];
      const names: (string | undefined)[] = [];
      try {
        for (const [index, { name, info, former, part }] of parts.entries()) {
          await rename(join(directory, name), join(directory, ATTACHING + name));
          const block = blocks[index]!;
          if (former !== undefined) {
            const stored = { metadata: former, name, path: join(directory, ATTACHING + name), ...(info.deleteMask === undefined ? {} : { deleteMask: info.deleteMask }) };
            const converted = await this.host.convertPart(stored, metadata, block, convert);
            names.push(converted);
            if (converted !== undefined) added.push({ name: converted });
            continue;
          }
          const attached: PartMetadata = {
            ...part, name: `${part.partitionName ?? 'all'}_${block}_${block}_${part.level ?? 0}`, minBlockNumber: block, maxBlockNumber: block, dataVersion: 0,
          };
          const path = join(this.host.tablePath(table), attached.name);
          await linkPart(join(directory, ATTACHING + name), path);
          names.push(attached.name);
          added.push({ name: attached.name, ...(info.deleteMask === undefined ? {} : { deleteMask: info.deleteMask }) });
          await rm(join(path, DETACHED_INFO));
          await this.host.writeJson(join(path, 'part.json'), attached);
          await updateChecksum(path, 'part.json', await readFile(join(path, 'part.json')));
        }
        if (added.length > 0) await this.host.exchangeParts(table, new Set(), added, {
          attached: parts.flatMap(({ name, part: { uuid } }) => uuid === undefined ? [] : [{ name, uuid }]),
        });
      } catch (error) {
        await this.host.removeParts(table, added.map(({ name }) => name));
        await this.recover(table);
        throw error;
      }
      for (const { name } of parts) await rm(join(directory, ATTACHING + name), { recursive: true, force: true });
      return parts.flatMap(({ name, part }, index) => {
        const newName = names[index];
        return newName === undefined ? [] : { partitionName: part.partitionName ?? 'all', part: newName, oldPart: name };
      });
    });
  }

  /** Decides about the parts that a DETACH or an ATTACH has moved: they are either in the table or detached. */
  async recover(table: TableName): Promise<void> {
    const directory = join(this.host.tablePath(table), DETACHED);
    const moved = (await directories(directory)).filter((name) => name.startsWith(ATTACHING) || name.startsWith(DETACHING));
    if (moved.length === 0) return;
    const parts = await this.host.activeParts(await this.host.describe(table));
    const names = new Set(parts.map((part) => part.metadata.name));
    for (const copy of moved.filter((name) => name.startsWith(DETACHING))) {
      const name = copy.slice(DETACHING.length);
      if (names.has(name)) await rm(join(directory, copy), { recursive: true });
      else await rename(join(directory, copy), join(directory, name));
    }
    const active = new Set(parts.map((part) => part.metadata.uuid));
    for (const name of moved.filter((moving) => moving.startsWith(ATTACHING))) {
      const { uuid } = await this.readJson<PartMetadata>(join(directory, name, 'part.json'));
      if (active.has(uuid)) await rm(join(directory, name), { recursive: true });
      else await rename(join(directory, name), join(directory, name.slice(ATTACHING.length)));
    }
  }

  async dropDetached(table: TableName, selection: PartSelection): Promise<void> {
    await this.host.lock([table], async () => {
      const directory = join(this.host.tablePath(table), DETACHED);
      for (const name of await this.selectDetached(table, await this.host.describe(table), selection)) {
        await rm(join(directory, name), { recursive: true });
      }
    }, []);
  }

  /** Copies the parts of a partition from another table, in place of the parts that the partition has. */
  async attachFrom(table: TableName, source: TableName, selection: PartSelection, replace: boolean): Promise<readonly PartChange[]> {
    return this.host.lock([table, source], async () => {
      const metadata = await this.host.describe(table);
      const sourceMetadata = await this.host.describe(source);
      const parts = await this.select(sourceMetadata, selection);
      const replaced = replace ? await this.select(metadata, selection) : [];
      return this.copy(sourceMetadata, parts, metadata, new Set(replaced.map((part) => part.metadata.name)));
    }, [table]);
  }

  async moveTo(table: TableName, target: TableName, selection: PartSelection): Promise<readonly PartChange[]> {
    if (table.database === target.database && table.name === target.name) return [];
    return this.host.lock([table, target], async () => {
      const metadata = await this.host.describe(table);
      const parts = await this.select(metadata, selection);
      const changes = await this.copy(metadata, parts, await this.host.describe(target), new Set());
      if (parts.length > 0) await this.host.exchangeParts(table, new Set(parts.map((part) => part.metadata.name)), []);
      return changes;
    });
  }

  /** Makes a backup of parts in the data directory. */
  async freeze(table: TableName, selection: PartSelection, name: string | undefined): Promise<readonly PartChange[]> {
    return this.host.lock([table], async () => {
      const metadata = await this.host.describe(table);
      const parts = await this.select(metadata, selection);
      const backup = name === undefined || name === '' ? await this.nextBackupNumber() : name;
      const path = this.backupPath(backup, table);
      const existing = new Set(await directories(path));
      const changes: PartChange[] = [];
      for (const { metadata: part, deleteMask } of parts) {
        const partPath = join(path, part.name);
        if (existing.has(part.name)) {
          throw new ClickHouseError('DIRECTORY_ALREADY_EXISTS', `Directory ${partPath} already exists and is not empty.`);
        }
        await mkdir(path, { recursive: true });
        await linkPart(join(this.host.tablePath(table), part.name), partPath);
        const info: DetachedPartInfo = { columns: fileTypes(metadata.columns), ...(deleteMask === undefined ? {} : { deleteMask }) };
        await this.host.writeJson(join(partPath, DETACHED_INFO), info);
        changes.push({ ...changeOf(part), backup: { name: backup, path: `${path}/`, partPath } });
      }
      if (parts.length > 0) await this.host.writeJson(join(path, 'metadata.json'), metadata);
      return changes;
    }, []);
  }

  async unfreeze(table: TableName, selection: PartSelection, name: string): Promise<readonly PartChange[]> {
    return this.host.lock([table], async () => {
      const path = this.backupPath(name, table);
      const metadata = await this.host.describe(table);
      const changes: PartChange[] = [];
      const parts = await directories(path);
      for (const directory of parts) {
        const partPath = join(path, directory);
        const part = await this.readJson<PartMetadata>(join(partPath, 'part.json'));
        if (!this.matches(metadata, part, selection)) continue;
        await rm(partPath, { recursive: true });
        changes.push({ ...changeOf(part), backup: { name, path: `${path}/`, partPath: `${partPath}/` } });
      }
      if (changes.length === parts.length) await rm(path, { recursive: true, force: true });
      return changes;
    }, []);
  }

  /** Replaces all rows of `target` by the ones of `source`. The caller has locked both tables. */
  async replaceAll(source: TableMetadata, target: TableMetadata): Promise<void> {
    const replaced = new Set((await this.host.activeParts(target)).map((part) => part.metadata.name));
    await this.copy(source, await this.host.activeParts(source), target, replaced);
  }

  private async copy(
    source: TableMetadata, parts: readonly ActivePart[], target: TableMetadata, replaced: ReadonlySet<string>,
  ): Promise<readonly PartChange[]> {
    const blocks = parts.length === 0 ? [] : await this.host.blockNumbers(target, parts.length);
    const changes: PartChange[] = [];
    try {
      for (const [index, { metadata: part }] of parts.entries()) {
        const name = await this.host.copyPart(source, part, target, blocks[index]!);
        if (name !== undefined) changes.push({ partitionName: part.partitionName ?? 'all', part: name, oldPart: part.name });
      }
      if (changes.length + replaced.size > 0) await this.host.exchangeParts(target, replaced, changes.map((change) => ({ name: change.part })));
    } catch (error) {
      await this.host.removeParts(target, changes.map((change) => change.part));
      throw error;
    }
    return changes;
  }

  private clearanceOf(metadata: TableMetadata, selection: PartSelection): Clearance {
    if ('part' in selection) return {};
    if (selection.value === undefined) return { cleared: 'all' };
    return { cleared: { partitionName: selection.byId === true ? String(selection.value) : this.host.partitionName(metadata, selection.value) } };
  }

  private matches(metadata: TableMetadata, part: PartMetadata, selection: PartSelection): boolean {
    if ('part' in selection) return part.name === selection.part;
    if (selection.value === undefined) return true;
    return selection.byId === true ? part.partitionName === selection.value : part.partitionId === this.host.partitionId(metadata, selection.value);
  }

  private async select(metadata: TableMetadata, selection: PartSelection): Promise<readonly ActivePart[]> {
    if ('part' in selection && this.host.partitionNameOf(selection.part) === undefined) throw unexpectedName(selection.part);
    // A wrong value is an error for an empty table too.
    if ('value' in selection && selection.value !== undefined && selection.byId !== true) this.host.partitionId(metadata, selection.value);
    const parts = (await this.host.activeParts(metadata)).filter((part) => this.matches(metadata, part.metadata, selection));
    if ('part' in selection && parts.length === 0) {
      throw new ClickHouseError('NO_SUCH_DATA_PART', `No part ${selection.part} in committed state.`);
    }
    return parts;
  }

  private async selectDetached(table: TableName, metadata: TableMetadata, selection: PartSelection): Promise<readonly string[]> {
    const directory = join(this.host.tablePath(table), DETACHED);
    const names = (await directories(directory)).filter((name) => !name.startsWith('.') && this.host.partitionNameOf(name) !== undefined);
    if ('part' in selection) {
      if (names.includes(selection.part)) return [selection.part];
      throw new ClickHouseError('BAD_DATA_PART_NAME', `Detached part "${selection.part}" not found.`);
    }
    if (selection.value !== undefined && selection.byId !== true) this.host.partitionId(metadata, selection.value);
    const selected: string[] = [];
    for (const name of names) {
      if (this.matches(metadata, await this.readJson<PartMetadata>(join(directory, name, 'part.json')), selection)) selected.push(name);
    }
    return selected;
  }

  private backupPath(name: string, { database, name: table }: TableName): string {
    if (name.split('/').some((part) => part === '' || part === '.' || part === '..') || /[\\\0]/.test(name)) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Invalid backup name '${name}'`);
    }
    const path = this.host.tablePath({ database, name: table });
    return join(this.host.root, BACKUPS, name, path.slice(this.host.root.length + 1));
  }

  private async nextBackupNumber(): Promise<string> {
    const path = join(this.host.root, BACKUPS, 'increment.json');
    let last = 0;
    try {
      last = (await this.readJson<{ readonly last: number }>(path)).last;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    await mkdir(dirname(path), { recursive: true });
    await this.host.writeJson(path, { last: last + 1 });
    return String(last + 1);
  }

  private async readJson<T>(path: string): Promise<T> {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  }
}
