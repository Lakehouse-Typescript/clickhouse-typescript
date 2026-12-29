import { readTable } from './parquet-read.js';
import { writeTable } from './parquet-write.js';
import type { QueryResult } from '../sql/engine.js';
import {
  rowsFromArrowTable, tableForResult, type ColumnarInputSettings, type ColumnarInsertSchema,
  type ColumnarOutputSettings,
} from './columnar.js';

export type ParquetOutputSettings = ColumnarOutputSettings;
export type ParquetInputSettings = ColumnarInputSettings;
export type ParquetInsertSchema = ColumnarInsertSchema;

export function encodeParquet(result: QueryResult): Buffer {
  const settings = result.outputSettings?.parquet ?? {};
  return writeTable(tableForResult(result, settings, 'parquet'), settings);
}

export async function decodeParquet(
  input: Uint8Array, schema: ParquetInsertSchema, settings: ParquetInputSettings = {},
): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const table = await readTable(input, {
    columns: schema.columns, caseInsensitiveColumnMatching: settings.caseInsensitiveColumnMatching,
  });
  return rowsFromArrowTable(table, schema, settings);
}
