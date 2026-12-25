import { ClickHouseError } from '../error-definitions.js';
import { splitInsertText } from '../protocol/formats/input/insert-text.js';
import { formatResult } from '../protocol/text-formats.js';
import type { ClickHouseEngine, ExecuteOptions, ExternalTableInput, QueryResult } from '../sql/engine.js';
import type { DataType } from '../storage/types.js';
import { withSessionTimeZone } from '../storage/timezone-context.js';
import type { HttpContent } from './http-reply.js';
import type { HttpFile } from './http-request.js';

export type HttpQueryOptions = ExecuteOptions & Required<Pick<ExecuteOptions,
  'defaultDatabase' | 'currentUser' | 'querySettings' | 'queryParameters' | 'sessionSettings'>>;

/** Runs the query of a request. The data of an INSERT follows its text. */
export async function runHttpQuery(engine: ClickHouseEngine, text: Buffer, options: HttpQueryOptions): Promise<QueryResult> {
  const { defaultDatabase, currentUser, querySettings, queryParameters, sessionSettings } = options;
  const input = inputTableInsert(text);
  if (input !== undefined) return engine.execute(input.sql, { ...options, inputBytes: input.data });
  const insert = splitInsertText(text);
  if (insert === undefined) return engine.execute(text.toString('utf8'), options);
  const { sql, data } = insert;
  const format = insert.format.toUpperCase();
  if (format === 'PARQUET' || format === 'ARROW' || format === 'ARROWSTREAM') {
    const schema = await engine.prepareColumnarInsert(format === 'PARQUET' ? 'Parquet' : 'Arrow',
      sql, defaultDatabase, currentUser, querySettings, queryParameters, sessionSettings);
    const rows = format === 'PARQUET'
      ? (await import('../protocol/parquet.js')).decodeParquet(data, schema, schema.settings)
      : (await import('../protocol/arrow-ipc.js')).decodeArrow(data, format, schema, schema.settings);
    return engine.execute(sql, { ...options, inputRows: rows });
  }
  return engine.execute(sql, { ...options, inputBytes: data });
}

/** Finds an INSERT that selects from input(). Its data starts on the line after the name of the format. */
function inputTableInsert(text: Buffer): { readonly sql: string; readonly data: Buffer } | undefined {
  if (!/^\s*INSERT\b/i.test(text.toString('latin1', 0, 64))) return undefined;
  const header = /^\s*INSERT\b[\s\S]*?\bSELECT\b[\s\S]*?\binput\s*\([\s\S]*?\bFORMAT\s+[A-Za-z]\w*[ \t]*(?:\r?\n|$)/i.exec(text.toString('latin1'));
  if (header === null) return undefined;
  const end = header[0].length;
  return { sql: text.toString('utf8', 0, end), data: text.subarray(end) };
}

export async function formatHttpResult(result: QueryResult, format: string, elapsedSeconds: number): Promise<HttpContent> {
  const name = format.toUpperCase();
  if (result.kind !== 'command' && name === 'PARQUET') {
    return { body: (await import('../protocol/parquet.js')).encodeParquet(result), contentType: 'application/octet-stream' };
  }
  if (result.kind !== 'command' && (name === 'ARROW' || name === 'ARROWSTREAM')) {
    return { body: (await import('../protocol/arrow-ipc.js')).encodeArrow(result, name), contentType: 'application/octet-stream' };
  }
  return withSessionTimeZone(result.outputSettings?.timeZone, () => formatResult(result, format, elapsedSeconds));
}

/** The content type of a format, also for an answer that has no result. */
export async function formatContentType(format: string): Promise<string | undefined> {
  try {
    return (await formatHttpResult({ columns: [], columnTypes: [], rows: [], kind: 'rows' }, format, 0)).contentType;
  } catch {
    return undefined;
  }
}

/** Reads the files of a form as tables, whose structure other fields of the form describe. */
export async function readExternalFiles(
  engine: ClickHouseEngine, files: readonly HttpFile[], parameters: URLSearchParams,
): Promise<readonly ExternalTableInput[]> {
  const tables: ExternalTableInput[] = [];
  for (const { name, data } of files) {
    const types = parameters.get(`${name}_types`);
    const structure = parameters.get(`${name}_structure`) ??
      (types === null ? undefined : splitTypes(types).map((type, index) => `_${index + 1} ${type}`).join(', '));
    if (structure === undefined) {
      throw new ClickHouseError('BAD_ARGUMENTS', 'Neither structure nor types have not been provided for external table ' +
        `${name}. Use fields ${name}_structure or ${name}_types to do so.`);
    }
    const format = parameters.get(`${name}_format`) ?? 'TabSeparated';
    if (!/^\w+$/.test(format)) throw new ClickHouseError('UNKNOWN_FORMAT', `Unknown format ${format}`);
    const result = await engine.execute(`SELECT * FROM format(${format}, {structure:String}, {data:String})`, {
      queryParameters: { structure: escapeParameter(structure), data: escapeParameter(data.toString('utf8')) }, nativeOutput: true,
    });
    tables.push({ name, columns: result.columns, columnTypes: (result.columnTypes ?? []) as readonly DataType[], rows: result.rows });
  }
  return tables;
}

/** Values of query parameters are written like fields of TabSeparated. */
function escapeParameter(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
}

function splitTypes(text: string): string[] {
  const types: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index <= text.length; index += 1) {
    const character = text[index];
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    else if (character === undefined || character === ',' && depth === 0) {
      types.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  return types;
}
