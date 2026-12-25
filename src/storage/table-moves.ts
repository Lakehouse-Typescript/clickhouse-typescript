import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ObjectFiles } from './table-archive.js';

export interface TableName {
  readonly database: string;
  readonly name: string;
}

/** A table or view that gets another name. The paths are relative to the data directory. */
export interface TableMove {
  readonly from: TableName;
  readonly to: TableName;
  readonly source: ObjectFiles;
  readonly destination: ObjectFiles;
}

interface Journal {
  readonly moves: readonly TableMove[];
  /** All files have left their old places, so the moves have to be finished. */
  readonly collected?: true;
}

const JOURNAL = 'moves.json';

/**
 * Renames several tables and views in one step, so that they can take each other's names. All files first move to a directory
 * with a journal and then to their new places. After a crash the journal says whether to go back or to go on.
 */
export class TableMoves {
  constructor(
    private readonly root: string,
    private readonly directory: string,
    private readonly writeJson: (path: string, value: unknown) => Promise<void>,
  ) {}

  async run(moves: readonly TableMove[]): Promise<void> {
    const path = join(this.directory, randomUUID());
    await mkdir(path, { recursive: true });
    const journal: Journal = { moves };
    try {
      await this.writeJson(join(path, JOURNAL), journal);
      for (const [index, move] of moves.entries()) await this.transfer(move.source, (kind) => join(path, `${index}-${kind}`), true);
      await this.writeJson(join(path, JOURNAL), { ...journal, collected: true });
    } catch (error) {
      await this.goBack(path, journal);
      throw error;
    }
    await this.finish(path, journal);
  }

  /** Finishes what a crash has interrupted. */
  async recover(): Promise<void> {
    for (const id of await names(this.directory)) {
      const path = join(this.directory, id);
      let journal: Journal | undefined;
      try {
        journal = JSON.parse(await readFile(join(path, JOURNAL), 'utf8')) as Journal;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      if (journal === undefined) await rm(path, { recursive: true });
      else if (journal.collected === true) await this.finish(path, journal);
      else await this.goBack(path, journal);
    }
  }

  private async goBack(path: string, journal: Journal): Promise<void> {
    for (const [index, move] of journal.moves.entries()) {
      await this.transfer(move.source, (kind) => join(path, `${index}-${kind}`), false);
    }
    await rm(path, { recursive: true });
  }

  private async finish(path: string, journal: Journal): Promise<void> {
    for (const [index, move] of journal.moves.entries()) {
      for (const kind of Object.keys(move.destination)) {
        const collected = join(path, `${index}-${kind}`);
        if (await exists(collected)) await this.renameObject(kind === 'table' ? join(collected, 'metadata.json') : collected, move);
      }
      await this.transfer(move.destination, (kind) => join(path, `${index}-${kind}`), false);
    }
    await rm(path, { recursive: true });
  }

  /** Writes the new name into the metadata of a table or view. */
  private async renameObject(path: string, { from, to }: TableMove): Promise<void> {
    const metadata = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    if (metadata.database === to.database && metadata.name === to.name) return;
    const renamed: Record<string, unknown> = { ...metadata, database: to.database, name: to.name };
    if (typeof metadata.query === 'string') renamed.queryDatabase = metadata.queryDatabase ?? from.database;
    if (metadata.ownsTarget === true) Object.assign(renamed, { targetDatabase: to.database, targetTable: to.name });
    await this.writeJson(path, renamed);
  }

  private async transfer(files: ObjectFiles, collected: (kind: string) => string, collect: boolean): Promise<void> {
    for (const [kind, file] of Object.entries(files)) {
      const place = join(this.root, file);
      if (collect) await rename(place, collected(kind));
      else if (await exists(collected(kind))) {
        await mkdir(dirname(place), { recursive: true });
        await rename(collected(kind), place);
      }
    }
  }
}

/**
 * The tables that CREATE OR REPLACE fills under a temporary name. A table that is still listed at the start is what an
 * interrupted statement has left, either the new table before the exchange or the old one after it.
 */
export class TemporaryTables {
  constructor(private readonly directory: string, private readonly writeJson: (path: string, value: unknown) => Promise<void>) {}

  async add(table: TableName): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await this.writeJson(this.path(table), { database: table.database, name: table.name });
  }

  async remove(table: TableName): Promise<void> {
    await rm(this.path(table), { force: true });
  }

  async list(): Promise<readonly TableName[]> {
    const tables: TableName[] = [];
    for (const file of await names(this.directory)) {
      if (!file.endsWith('.json')) continue;
      const { database, name } = JSON.parse(await readFile(join(this.directory, file), 'utf8')) as Partial<TableName>;
      if (typeof database !== 'string' || typeof name !== 'string') throw new Error(`Invalid file ${join(this.directory, file)}`);
      tables.push({ database, name });
    }
    return tables;
  }

  private path({ name }: TableName): string {
    return join(this.directory, `${name}.json`);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function names(directory: string): Promise<readonly string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
