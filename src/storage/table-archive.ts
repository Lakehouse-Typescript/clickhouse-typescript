import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** The files of a table or view by their names in an archive. The paths are relative to the data directory. */
export type ObjectFiles = Readonly<Partial<Record<'table' | 'view' | 'materializedView', string>>>;

export interface ArchivedObject {
  readonly database: string;
  readonly name: string;
  readonly uuid?: string;
  readonly engine: string;
  /** Milliseconds since 1970. */
  readonly archivedAt: number;
  /** A table that stays detached after a restart. */
  readonly permanently?: true;
}

interface ArchiveMarker extends ArchivedObject {
  readonly files: ObjectFiles;
  readonly restoring?: true;
}

const MARKER = 'object.json';

/**
 * A directory for the files of detached or dropped objects. Each object has a directory with a marker that lists its files.
 * The marker is written before the first file moves and removed after the last one is back, so a move that a crash has
 * interrupted can be finished at the next start.
 */
export class TableArchive {
  constructor(
    private readonly root: string,
    private readonly directory: string,
    private readonly writeJson: (path: string, value: unknown) => Promise<void>,
  ) {}

  path(id: string): string {
    return join(this.directory, id);
  }

  /** Moves the files of an object into the archive. */
  async add(id: string, object: ArchivedObject, files: ObjectFiles): Promise<void> {
    const path = this.path(id);
    await mkdir(this.directory, { recursive: true });
    await mkdir(path);
    await this.writeJson(join(path, MARKER), { ...object, files });
    try {
      await this.moveIn(path, files);
    } catch (error) {
      await this.restore(id);
      throw error;
    }
  }

  async get(id: string): Promise<ArchivedObject | undefined> {
    return this.marker(id);
  }

  async list(): Promise<readonly (ArchivedObject & { readonly id: string; readonly path: string })[]> {
    const objects = [];
    for (const id of await this.ids()) {
      const marker = await this.marker(id);
      if (marker !== undefined) objects.push({ ...marker, id, path: this.path(id) });
    }
    return objects;
  }

  /** Moves the files of an object back to where they were. */
  async restore(id: string): Promise<void> {
    const marker = await this.marker(id);
    if (marker === undefined) throw new Error(`Nothing is archived as ${id}`);
    const path = this.path(id);
    await this.writeJson(join(path, MARKER), { ...marker, restoring: true });
    await this.moveOut(path, marker.files);
    await rm(path, { recursive: true });
  }

  async remove(id: string): Promise<void> {
    await rm(this.path(id), { recursive: true, force: true });
  }

  /** Finishes what a crash has interrupted. */
  async recover(): Promise<void> {
    for (const id of await this.ids()) {
      const marker = await this.marker(id);
      const path = this.path(id);
      if (marker === undefined) await rm(path, { recursive: true });
      else if (marker.restoring === true) await this.restore(id);
      else await this.moveIn(path, marker.files, true);
    }
  }

  private async ids(): Promise<readonly string[]> {
    try {
      return (await readdir(this.directory, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  private async marker(id: string): Promise<ArchiveMarker | undefined> {
    try {
      const marker = JSON.parse(await readFile(join(this.path(id), MARKER), 'utf8')) as Partial<ArchiveMarker>;
      if (typeof marker.database !== 'string' || typeof marker.name !== 'string' || typeof marker.engine !== 'string' ||
          typeof marker.archivedAt !== 'number' || typeof marker.files !== 'object' || marker.files === null) {
        throw new Error(`Invalid metadata of the archived table ${this.path(id)}`);
      }
      return marker as ArchiveMarker;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  private async moveIn(path: string, files: ObjectFiles, recovering = false): Promise<void> {
    const present = new Set(await readdir(path));
    for (const [name, source] of Object.entries(files)) {
      // A file that has moved already can have a successor with the same name outside the archive.
      if (present.has(name)) continue;
      try {
        await rename(join(this.root, source), join(path, name));
      } catch (error) {
        if (!recovering || !isMissing(error)) throw error;
      }
    }
  }

  private async moveOut(path: string, files: ObjectFiles): Promise<void> {
    const present = new Set(await readdir(path));
    for (const [name, target] of Object.entries(files)) {
      if (!present.has(name)) continue;
      const destination = join(this.root, target);
      await mkdir(dirname(destination), { recursive: true });
      await rename(join(path, name), destination);
    }
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
