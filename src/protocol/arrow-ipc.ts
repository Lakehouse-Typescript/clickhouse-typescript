import * as arrow from 'arrow-typescript';
import type { QueryResult } from '../sql/engine.js';
import {
  rowsFromArrowTable, tableForResult, type ColumnarInputSettings, type ColumnarInsertSchema,
  type ColumnarOutputSettings,
} from './columnar.js';

export interface ArrowOutputSettings extends ColumnarOutputSettings {
  readonly recordBatchSize?: number;
  readonly recordBatchSizeBytes?: number;
}

export type ArrowInputSettings = ColumnarInputSettings;
export type ArrowInsertSchema = ColumnarInsertSchema;
export type ArrowFormat = 'ARROW' | 'ARROWSTREAM';

function vectorBytes(vector: arrow.Vector): number {
  if (vector instanceof arrow.DictionaryVector) return vectorBytes(vector.indices) + vectorBytes(vector.dictionary);
  return vector.buffers.reduce((n, bytes) => n + bytes.byteLength, 0) +
    vector.children.reduce((n, child) => n + vectorBytes(child), 0);
}

function batchTable(table: arrow.Table, settings: ArrowOutputSettings): arrow.Table {
  let size = settings.recordBatchSize ?? 0;
  const bytes = settings.recordBatchSizeBytes ?? 0;
  if (bytes > 0 && table.numRows > 0) {
    const total = table.batches.reduce((sum, batch) => sum + batch.columns.reduce((n, v) => n + vectorBytes(v), 0), 0);
    const bySize = Math.max(1, Math.floor(bytes * table.numRows / Math.max(total, 1)));
    size = size > 0 ? Math.min(size, bySize) : bySize;
  }
  if (size <= 0 || size >= table.numRows) return table;
  const batches: arrow.RecordBatch[] = [];
  for (let start = 0; start < table.numRows; start += size) {
    batches.push(...table.slice(start, Math.min(start + size, table.numRows)).batches);
  }
  return new arrow.Table(table.schema, batches);
}

export function encodeArrow(result: QueryResult, format: ArrowFormat): Buffer {
  const settings = result.outputSettings?.arrow ?? {};
  const table = batchTable(tableForResult(result, settings, 'arrow'), settings);
  const method = settings.compression ?? 'lz4_frame';
  if (method !== 'none' && method !== 'lz4_frame' && method !== 'zstd') {
    throw new Error('Invalid Arrow compression method ' + method);
  }
  return Buffer.from(arrow.tableToIPC(table, format === 'ARROW' ? 'file' : 'stream',
    method === 'none' ? {} : { compression: method === 'lz4_frame' ? 'lz4' : 'zstd' }));
}

export function decodeArrow(
  input: Uint8Array, format: ArrowFormat, schema: ArrowInsertSchema, settings: ArrowInputSettings = {},
): readonly Readonly<Record<string, unknown>>[] {
  if (input.length === 0) throw new Error('Invalid Arrow input: empty file');
  const isFile = Buffer.from(input.buffer, input.byteOffset, Math.min(input.byteLength, 6)).toString() === 'ARROW1';
  if ((format === 'ARROW') !== isFile) throw new Error('Invalid ' + format + ' input framing');
  let table: arrow.Table;
  try {
    table = arrow.tableFromIPC(input, { maxDecodedBytes: 512 * 1024 * 1024 });
  } catch (error) {
    throw new Error('Invalid ' + format + ' input: ' + (error instanceof Error ? error.message : String(error)));
  }
  return rowsFromArrowTable(table, schema, settings, isFile ? 'Arrow' : 'ArrowStream');
}
