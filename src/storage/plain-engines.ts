import type { BufferTableDefinition, TableEngine } from './types.js';

/** Whether a table is one of the append-only tables Log, TinyLog and StripeLog. Their rows are stored in parts without a key. */
export function isLogEngine(engine: string): boolean {
  return engine === 'Log' || engine === 'TinyLog' || engine === 'StripeLog';
}

/** Whether all rows of a table are in memory. The rows of a Buffer table stay there until they move to another table. */
export function isMemoryEngine(engine: TableEngine | undefined): boolean {
  return engine === 'Memory' || engine === 'Buffer';
}

const isLimits = (value: unknown): boolean => typeof value === 'object' && value !== null &&
  ['seconds', 'rows', 'bytes'].every((name) => {
    const limit = (value as Readonly<Record<string, unknown>>)[name];
    return typeof limit === 'number' && Number.isInteger(limit) && limit >= 0;
  });

/** Checks the options of a Buffer table, from a statement or from a metadata file. */
export function validateBufferTable(engine: TableEngine, value: unknown): BufferTableDefinition | undefined {
  if (engine !== 'Buffer') {
    if (value !== undefined) throw new Error('Buffer options require the engine Buffer');
    return undefined;
  }
  const buffer = value as Partial<Record<keyof BufferTableDefinition, unknown>> | undefined | null;
  if (typeof buffer !== 'object' || buffer === null || typeof buffer.database !== 'string' || typeof buffer.table !== 'string' ||
      typeof buffer.layers !== 'number' || !isLimits(buffer.minimum) || !isLimits(buffer.maximum) ||
      buffer.flush !== undefined && !isLimits(buffer.flush)) {
    throw new Error('Invalid Buffer table definition');
  }
  return buffer as BufferTableDefinition;
}
