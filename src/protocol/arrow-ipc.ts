import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import * as arrow from 'apache-arrow';
import lz4 from 'lz4js';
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

arrow.compressionRegistry.set(arrow.CompressionType.LZ4_FRAME, {
  encode: (data) => lz4.compress(data),
  decode: (data) => {
    const size = lz4.decompressBound(data);
    if (!Number.isSafeInteger(size) || size < 0 || size > 512 * 1024 * 1024) {
      throw new Error('Arrow LZ4 frame exceeds the supported buffer size');
    }
    return lz4.decompress(data, size);
  },
});
arrow.compressionRegistry.set(arrow.CompressionType.ZSTD, {
  encode: (data) => zstdCompressSync(data),
  decode: (data) => zstdDecompressSync(data, { maxOutputLength: 512 * 1024 * 1024 }),
});

function fixCompressionLengths(
  input: ArrayBufferView[],
  output: { buffers: ArrayBufferView[] },
): void {
  for (let index = 0; index < input.length; index++) {
    const prefix = output.buffers[index * 2];
    if (prefix === undefined || prefix.byteLength !== 8) continue;
    const view = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
    // IPC stores the original buffer length before each compressed frame.
    if (view.getBigInt64(0, true) >= 0n) view.setBigInt64(0, BigInt(input[index]!.byteLength), true);
  }
}

class ArrowFileWriter extends arrow.RecordBatchFileWriter {
  protected override _compressBodyBuffers(buffers: ArrayBufferView[]) {
    const output = super._compressBodyBuffers(buffers);
    fixCompressionLengths(buffers, output);
    return output;
  }
}

class ArrowStreamWriter extends arrow.RecordBatchStreamWriter {
  protected override _compressBodyBuffers(buffers: ArrayBufferView[]) {
    const output = super._compressBodyBuffers(buffers);
    fixCompressionLengths(buffers, output);
    return output;
  }
}

function batchTable(table: arrow.Table, settings: ArrowOutputSettings): arrow.Table {
  let size = settings.recordBatchSize ?? 0;
  const bytes = settings.recordBatchSizeBytes ?? 0;
  if (bytes > 0 && table.numRows > 0) {
    const total = table.batches.reduce((sum, batch) => sum + batch.data.byteLength, 0);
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
  const compression = method === 'none' ? null : method === 'lz4_frame' ? arrow.CompressionType.LZ4_FRAME :
    method === 'zstd' ? arrow.CompressionType.ZSTD : undefined;
  if (compression === undefined) throw new Error('Invalid Arrow compression method ' + method);
  const writer = format === 'ARROW' ? new ArrowFileWriter({ compressionType: compression }) :
    new ArrowStreamWriter({ compressionType: compression });
  return Buffer.from(writer.writeAll(table).toUint8Array(true));
}

export function decodeArrow(
  input: Uint8Array, format: ArrowFormat, schema: ArrowInsertSchema, settings: ArrowInputSettings = {},
): readonly Readonly<Record<string, unknown>>[] {
  if (input.length === 0) throw new Error('Invalid Arrow input: empty file');
  const isFile = Buffer.from(input.buffer, input.byteOffset, Math.min(input.byteLength, 6)).toString() === 'ARROW1';
  if ((format === 'ARROW') !== isFile) throw new Error('Invalid ' + format + ' input framing');
  let table: arrow.Table;
  try {
    table = arrow.tableFromIPC(Uint8Array.from(input));
  } catch (error) {
    throw new Error('Invalid ' + format + ' input: ' + (error instanceof Error ? error.message : String(error)));
  }
  return rowsFromArrowTable(table, schema, settings);
}
