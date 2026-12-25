import { type ByteReader, fail } from './byte-reader.js';
import type { InputSettings } from './input-settings.js';

const NEWLINE = 10;
const RETURN = 13;
const DOUBLE_QUOTE = 34;
const SINGLE_QUOTE = 39;

const isBlank = (byte: number): boolean => byte === 32 || byte === 9;

/** Refuses delimiters that the start of a CSV value can be taken for. */
export function checkCsvDelimiter(settings: InputSettings): void {
  const delimiter = settings.csvDelimiter;
  if (delimiter.length !== 1 || !' \t"\'.UL'.includes(String.fromCharCode(delimiter[0]!)) ||
      (isBlank(delimiter[0]!) && settings.csvBlankDelimiter)) return;
  fail('BAD_ARGUMENTS', `CSV format may not work correctly with delimiter '${delimiter.toString()}'. Try use CustomSeparated format instead`);
}

export function atCsvDelimiter(reader: ByteReader, settings: InputSettings): boolean {
  const delimiter = settings.csvDelimiter;
  if (reader.eof || reader.data[reader.position] !== delimiter[0]) return false;
  return delimiter.length === 1 ||
    (reader.position + delimiter.length <= reader.end &&
      delimiter.compare(reader.data, reader.position, reader.position + delimiter.length) === 0);
}

export function atCsvFieldEnd(reader: ByteReader, settings: InputSettings): boolean {
  const byte = reader.peek();
  return byte === -1 || byte === NEWLINE || byte === RETURN || atCsvDelimiter(reader, settings);
}

/** Whether the unquoted text for NULL comes next; it is consumed then. */
export function takeCsvNull(reader: ByteReader, settings: InputSettings): boolean {
  const from = reader.position;
  if (settings.csvNull.length === 0 || !reader.takeBytes(settings.csvNull)) return false;
  if (atCsvFieldEnd(reader, settings)) return true;
  reader.position = from;
  return false;
}

function readCsvQuoted(reader: ByteReader, quote: number): void {
  const { data, end } = reader;
  const from = reader.position + 1;
  const parts: Buffer[] = [];
  let start = from;
  while (true) {
    const found = data.indexOf(quote, start);
    const stop = found < 0 || found >= end ? end : found;
    const doubled = stop + 1 < end && data[stop + 1] === quote;
    if (!doubled) {
      reader.position = Math.min(end, stop + 1);
      if (parts.length === 0) reader.setField(from, stop);
      else {
        parts.push(data.subarray(start, stop));
        reader.field = Buffer.concat(parts);
        reader.start = 0;
        reader.stop = reader.field.length;
      }
      return;
    }
    parts.push(data.subarray(start, stop + 1));
    start = stop + 2;
  }
}

/** Reads one CSV field into the reader's field. Types other than String take single quotes as well. */
export function readCsvField(reader: ByteReader, settings: InputSettings, anyQuote = false, trimsLast = false): void {
  const first = reader.peek();
  if ((first === DOUBLE_QUOTE && (anyQuote || settings.csvDoubleQuotes)) ||
      (first === SINGLE_QUOTE && (anyQuote || settings.csvSingleQuotes))) {
    readCsvQuoted(reader, first);
    return;
  }
  const { data, end, position: from } = reader;
  const delimiter = settings.csvDelimiter;
  const lead = delimiter[0];
  let index = from;
  for (; index < end; index += 1) {
    const byte = data[index]!;
    if (byte === NEWLINE || (byte === RETURN && !settings.csvCrEndOfLine) || (byte === RETURN && data[index + 1] === NEWLINE)) break;
    if (byte === lead && (delimiter.length === 1 ||
        (index + delimiter.length <= end && delimiter.compare(data, index, index + delimiter.length) === 0))) break;
  }
  let stop = index;
  // As in ClickHouse, blanks before a delimiter do not belong to a text, but those at the end of all data do.
  if (settings.csvTrimWhitespaces && (trimsLast || index < end)) while (stop > from && isBlank(data[stop - 1]!)) stop -= 1;
  reader.setField(from, stop);
  reader.position = index;
}
