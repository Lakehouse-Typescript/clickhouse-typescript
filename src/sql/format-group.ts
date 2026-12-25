import { formatResult } from '../protocol/text-formats.js';
import { decodeByteString } from '../storage/byte-string.js';
import type { DataType } from '../storage/types.js';

const SETTINGS = new Map<string, unknown>([['output_format_write_statistics', false]]);

/** The text of a group for `groupFormat`, which names the columns c1, c2 and so on. */
export function formatGroup(format: string, types: readonly DataType[], columns: readonly (readonly unknown[])[]): Uint8Array | string {
  const names = types.map((_, index) => `c${index + 1}`);
  const columnValues = (columns[0] ?? []).map((_, row) => columns.map((values) => values[row]));
  const rows = columnValues.map(() => ({}));
  const { body } = formatResult(
    { kind: 'rows', columns: names, columnTypes: types, rows, columnValues, outputSettings: { settings: SETTINGS } }, format, 0);
  return decodeByteString(Buffer.from(body));
}
