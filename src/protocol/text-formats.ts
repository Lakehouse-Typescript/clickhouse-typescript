import { encodeNativeBlock } from './native.js';
import { writeRowBinary } from './formats/row-binary-output.js';
import { ClickHouseError } from '../error-definitions.js';
import type { QueryResult } from '../sql/engine.js';
import { writeAvro } from './formats/avro-output.js';
import {
  writeBsonEachRow, writeBuffers, writeHash, writeMsgPack, writeNpy, writeOdbcDriver2,
} from './formats/binary-output.js';
import { findOutputFormat } from './formats/catalog.js';
import {
  writeJsonColumns, writeJsonCompactEachRow, writeJsonDocument, writeJsonEachRow, writeJsonEachRowWithProgress,
  writeJsonObjectEachRow, writePrettyJsonEachRow,
} from './formats/json-output.js';
import { writePretty, writeVertical, type PrettyStyle } from './formats/pretty-output.js';
import { writePrometheus } from './formats/prometheus-output.js';
import { FormatSettings } from './formats/settings.js';
import { ByteSink } from './formats/sink.js';
import { formatTable, GrowingTable, hasRow, type FormatSteps, type FormatTable } from './formats/table.js';
import {
  writeCsv, writeCustomSeparated, writeHiveText, writeMarkdown, writeRawBlob, writeSqlInsert, writeTabSeparated, writeTskv,
  writeValues, writeXml, type HeaderKind,
} from './formats/tabular-output.js';
import { writeTemplate } from './formats/template-output.js';

export interface FormattedResult {
  readonly body: string | Buffer;
  readonly contentType: string;
}

type Writer = (sink: ByteSink, table: FormatTable, settings: FormatSettings) => FormatSteps | void;

/** These formats need all rows before they can write the first one. */
const FORMATS_OF_WHOLE_RESULTS = new Set(['Vertical', 'JSONColumns', 'JSONCompactColumns', 'JSONColumnsWithMetadata', 'Npy',
  'Buffers', 'Hash', 'Prometheus', 'Avro', 'Template', 'Parquet', 'Arrow', 'ArrowStream']);

function* writeNothing(_sink: ByteSink, table: FormatTable): FormatSteps {
  for (let row = 0; yield* hasRow(table, row); row = table.rowCount);
}

function headerOf(name: string): HeaderKind {
  return name.endsWith('WithNamesAndTypes') ? 'types' : name.endsWith('WithNames') ? 'names' : 'none';
}

function writerOf(name: string): Writer | undefined {
  const base = name.replace(/WithNames(?:AndTypes)?$/, '');
  const header = headerOf(name);
  const pretty = /^Pretty(Compact|Space)?(NoEscapes)?(?:MonoBlock)?$/.exec(name);
  if (pretty !== null) {
    const style: PrettyStyle = pretty[1] === 'Compact' ? 'compact' : pretty[1] === 'Space' ? 'space' : 'full';
    return (sink, table, settings) => writePretty(sink, table, settings, style, pretty[2] === undefined);
  }
  const progress = /^JSON(Compact)?(Strings)?EachRowWithProgress$/.exec(name);
  if (progress !== null) {
    return (sink, table, settings) => writeJsonEachRowWithProgress(sink, table, settings, progress[2] !== undefined, progress[1] !== undefined);
  }
  switch (base) {
    case 'TabSeparated': case 'TSV': return (sink, table, settings) => writeTabSeparated(sink, table, settings, false, header);
    case 'TabSeparatedRaw': case 'TSVRaw': case 'Raw':
      return (sink, table, settings) => writeTabSeparated(sink, table, settings, true, header);
    case 'LineAsString': return (sink, table, settings) => writeTabSeparated(sink, table, settings, true, header);
    case 'CSV': return (sink, table, settings) => writeCsv(sink, table, settings, header);
    case 'CustomSeparated': return (sink, table, settings) => writeCustomSeparated(sink, table, settings, header);
    case 'JSONCompactEachRow': case 'JSONCompactStringsEachRow':
      return (sink, table, settings) => writeJsonCompactEachRow(sink, table, settings, base === 'JSONCompactStringsEachRow', header);
    case 'TSKV': return writeTskv;
    case 'Values': return writeValues;
    case 'SQLInsert': return writeSqlInsert;
    case 'Markdown': case 'MD': return writeMarkdown;
    case 'XML': return writeXml;
    case 'HiveText': return writeHiveText;
    case 'RawBLOB': return writeRawBlob;
    case 'Vertical': return writeVertical;
    case 'Null': return writeNothing;
    case 'JSON': return (sink, table, settings) => writeJsonDocument(sink, table, settings, 'objects', false);
    case 'JSONStrings': return (sink, table, settings) => writeJsonDocument(sink, table, settings, 'objects', true);
    case 'JSONCompact': return (sink, table, settings) => writeJsonDocument(sink, table, settings, 'arrays', false);
    case 'JSONCompactStrings': return (sink, table, settings) => writeJsonDocument(sink, table, settings, 'arrays', true);
    case 'JSONColumnsWithMetadata': return (sink, table, settings) => writeJsonDocument(sink, table, settings, 'columns', false);
    case 'JSONColumns': return (sink, table, settings) => writeJsonColumns(sink, table, settings, false);
    case 'JSONCompactColumns': return (sink, table, settings) => writeJsonColumns(sink, table, settings, true);
    case 'JSONObjectEachRow': return writeJsonObjectEachRow;
    case 'JSONEachRow': case 'JSONLines': case 'NDJSON': case 'JSONL':
      return (sink, table, settings) => writeJsonEachRow(sink, table, settings, false);
    case 'JSONStringsEachRow': return (sink, table, settings) => writeJsonEachRow(sink, table, settings, true);
    case 'PrettyJSONEachRow': case 'PrettyJSONLines': case 'PrettyNDJSON': return writePrettyJsonEachRow;
    case 'RowBinary': case 'RowBinaryWithNames': case 'RowBinaryWithNamesAndTypes':
      return (sink, table) => writeRowBinary(sink, table, name);
    case 'MsgPack': return writeMsgPack;
    case 'BSONEachRow': return writeBsonEachRow;
    case 'Npy': return writeNpy;
    case 'ODBCDriver2': return writeOdbcDriver2;
    case 'Buffers': return writeBuffers;
    case 'Hash': return writeHash;
    case 'Prometheus': return writePrometheus;
    case 'Avro': return writeAvro;
    case 'Template': return writeTemplate;
    default: return undefined;
  }
}

function requiredWriter(name: string): Writer {
  const write = writerOf(name);
  if (write === undefined) throw new ClickHouseError('NOT_IMPLEMENTED', `Output format ${name} is not supported by this server`);
  return write;
}

/** Formats a query result. Parquet and Arrow have their own modules and do not come through here. */
export function formatResult(result: QueryResult, requestedFormat: string, elapsedSeconds: number): FormattedResult {
  if (result.kind === 'command') return { body: '', contentType: 'text/plain; charset=UTF-8' };
  const { name, contentType } = findOutputFormat(requestedFormat);
  if (name === 'Native') return { body: result.rows.length === 0 ? '' : encodeNativeBlock(result), contentType };
  const sink = new ByteSink();
  const steps = requiredWriter(name)(sink, formatTable(result, elapsedSeconds), new FormatSettings(result.outputSettings?.settings));
  if (steps !== undefined && steps.next().done !== true) throw new Error(`Format ${name} did not write the whole result`);
  return { body: sink.finish(), contentType };
}

/** Whether a format can write the first rows of a result while the query still runs. */
export function isGrowingFormat(requestedFormat: string): boolean {
  const { name } = findOutputFormat(requestedFormat);
  return !name.startsWith('Pretty') || /^Pretty(?:JSON|NDJSON)/.test(name)
    ? !FORMATS_OF_WHOLE_RESULTS.has(name) && (name === 'Native' || writerOf(name) !== undefined) : false;
}

/** Writes a result whose rows arrive in parts. The bytes of the parts together are the same as those of the whole result. */
export class GrowingResultWriter {
  readonly contentType: string;
  private readonly table: GrowingTable;
  private readonly steps: FormatSteps | undefined;
  private readonly sink: ByteSink;
  private chunks: Buffer[] = [];

  /** Starts with the first rows. */
  constructor(first: QueryResult, requestedFormat: string) {
    const { name, contentType } = findOutputFormat(requestedFormat);
    this.contentType = contentType;
    this.sink = new ByteSink((chunk) => { this.chunks.push(chunk); });
    this.table = new GrowingTable(first);
    if (name === 'Native') return;
    const steps = requiredWriter(name)(this.sink, this.table, new FormatSettings(first.outputSettings?.settings));
    if (steps === undefined) throw new Error(`Format ${name} needs the whole result`);
    this.steps = steps;
  }

  /** The bytes of the first rows. */
  begin(first: QueryResult): readonly Buffer[] { return this.advance(first); }

  add(part: QueryResult): readonly Buffer[] {
    this.table.add(part);
    return this.advance(part);
  }

  end(last: QueryResult, elapsedSeconds: number): readonly Buffer[] {
    this.table.end(last, elapsedSeconds);
    return this.advance(last);
  }

  private advance(part: QueryResult): readonly Buffer[] {
    if (this.steps === undefined) return part.rows.length === 0 ? [] : [encodeNativeBlock(part)];
    this.steps.next();
    this.sink.flush();
    const { chunks } = this;
    this.chunks = [];
    return chunks;
  }
}
