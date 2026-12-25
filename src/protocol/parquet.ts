import * as arrow from 'arrow-typescript';
import {
  Compression, Table as WasmTable, readParquet, writeParquet, WriterPropertiesBuilder, WriterVersion,
} from 'parquet-wasm';
import type { QueryResult } from '../sql/engine.js';
import {
  rowsFromArrowTable, tableForResult, type ColumnarInputSettings, type ColumnarInsertSchema,
  type ColumnarOutputSettings,
} from './columnar.js';

export type ParquetOutputSettings = ColumnarOutputSettings;
export type ParquetInputSettings = ColumnarInputSettings;
export type ParquetInsertSchema = ColumnarInsertSchema;

const compressionCodecs: Readonly<Record<string, Compression>> = {
  none: Compression.UNCOMPRESSED, snappy: Compression.SNAPPY, gzip: Compression.GZIP,
  brotli: Compression.BROTLI, lz4: Compression.LZ4_RAW, zstd: Compression.ZSTD,
};

export function encodeParquet(result: QueryResult): Buffer {
  const settings = result.outputSettings?.parquet ?? {};
  const table = tableForResult(result, settings, 'parquet');
  const compression = compressionCodecs[settings.compression ?? 'zstd'];
  if (compression === undefined) throw new Error('Invalid Parquet compression method ' + settings.compression);
  let builder = new WriterPropertiesBuilder().setCompression(compression).setWriterVersion(WriterVersion.V2);
  if (settings.rowGroupSize !== undefined && settings.rowGroupSize > 0) builder = builder.setMaxRowGroupSize(settings.rowGroupSize);
  if (settings.dataPageSize !== undefined && settings.dataPageSize > 0) builder = builder.setDataPageSizeLimit(settings.dataPageSize);
  const properties = builder.build();
  const wasmTable = WasmTable.fromIPCStream(arrow.tableToIPC(table, 'stream'));
  return Buffer.from(writeParquet(wasmTable, properties));
}

export function decodeParquet(
  input: Uint8Array, schema: ParquetInsertSchema, settings: ParquetInputSettings = {},
): readonly Readonly<Record<string, unknown>>[] {
  if (input.length === 0) throw new Error('Invalid Parquet input: empty file');
  let table: arrow.Table;
  try {
    table = arrow.tableFromIPC(readParquet(input).intoIPCStream());
  } catch (error) {
    throw new Error('Invalid Parquet input: ' + (error instanceof Error ? error.message : String(error)));
  }
  return rowsFromArrowTable(table, schema, settings);
}
