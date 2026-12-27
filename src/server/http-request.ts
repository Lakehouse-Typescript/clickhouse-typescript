import type { IncomingMessage } from 'node:http';
import { ClickHouseError } from '../error-definitions.js';
import { decodeCompressedBlocks } from '../protocol/compressed-block.js';
import type { QuerySettingInput } from '../sql/engine.js';
import { decompressContent } from './http-compression.js';

/** Parameters that control the HTTP interface. All others are settings of the query. */
const PROTOCOL_PARAMETERS = new Set([
  'query', 'database', 'default_format', 'user', 'password', 'query_id', 'session_id', 'session_timeout', 'session_check',
  'close_session', 'role', 'wait_end_of_query', 'buffer_size', 'compress', 'decompress', 'quota_key', 'stacktrace',
  'client_protocol_version',
]);

/** A file that was sent with a form. Its data is available to the query as a table. */
export interface HttpFile {
  readonly name: string;
  readonly data: Buffer;
}

export interface HttpInput {
  /** The parameters of the URL, and the fields of a form. */
  readonly parameters: URLSearchParams;
  readonly files: readonly HttpFile[];
  /** The query, and behind it the data of an INSERT. */
  readonly text: Buffer;
}

export async function readHttpInput(request: IncomingMessage, url: URL, maxBytes: number): Promise<HttpInput> {
  const parameters = new URLSearchParams(url.searchParams);
  const contentType = request.headers['content-type'];
  let body = request.method === 'POST' ? await readBody(request, maxBytes) : Buffer.alloc(0);
  body = decompressContent(body, request.headers['content-encoding'], maxBytes);
  if (isEnabled(parameters.get('decompress'))) body = decodeCompressedBlocks(body, maxBytes);
  let files: readonly HttpFile[] = [];
  if (contentType !== undefined && /^multipart\/form-data\b/i.test(contentType)) {
    files = readForm(body, contentType, parameters);
    body = Buffer.alloc(0);
  }
  const query = parameters.get('query');
  const text = query === null ? body : body.byteLength === 0 ? Buffer.from(query) : Buffer.concat([Buffer.from(`${query}\n`), body]);
  return { parameters, files, text };
}

export function isEnabled(value: string | null): boolean {
  return value !== null && value !== '0' && value !== '' && value !== 'false';
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.byteLength;
    if (size > maxBytes) throw new ClickHouseError('QUERY_IS_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

/** A delimiter occupies a complete line. The same bytes inside a file belong to the file. */
function boundaryLine(body: Buffer, delimiter: Buffer, from: number): { start: number; end: number; last: boolean } {
  for (let start = body.indexOf(delimiter, from); start >= 0; start = body.indexOf(delimiter, start + 1)) {
    if (start !== 0 && (body[start - 2] !== 13 || body[start - 1] !== 10)) continue;
    let end = start + delimiter.length;
    const last = body[end] === 45 && body[end + 1] === 45;
    if (last) end += 2;
    while (body[end] === 32 || body[end] === 9) end++;
    if (last && end === body.length) return { start, end, last };
    if (body[end] === 13 && body[end + 1] === 10) return { start, end: end + 2, last };
  }
  throw new ClickHouseError('CANNOT_READ_ALL_DATA', 'The multipart form is incomplete');
}

/** Reads a multipart form. Fields become parameters, and parts with a file name become files. */
function readForm(body: Buffer, contentType: string, parameters: URLSearchParams): HttpFile[] {
  const boundary = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (boundary === null) throw new ClickHouseError('BAD_ARGUMENTS', 'The multipart form has no boundary');
  const delimiter = Buffer.from(`--${boundary[1] ?? boundary[2]!}`);
  const files: HttpFile[] = [];
  let line = boundaryLine(body, delimiter, 0);
  while (!line.last) {
    const start = line.end;
    line = boundaryLine(body, delimiter, start);
    const part = body.subarray(start, line.start - 2);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd < 0) throw new ClickHouseError('BAD_ARGUMENTS', 'A part of the multipart form has no headers');
    const headers = part.toString('utf8', 0, headerEnd);
    const disposition = /^content-disposition:\s*form-data\b(.*)$/im.exec(headers)?.[1] ?? '';
    const name = /;\s*name="((?:[^"\\]|\\.)*)"/i.exec(disposition)?.[1];
    if (name !== undefined) {
      const data = part.subarray(headerEnd + 4);
      if (/;\s*filename\*?=/i.test(disposition)) files.push({ name, data });
      else parameters.append(name, data.toString('utf8'));
    }
  }
  return files;
}

export interface HttpCredentials {
  readonly username: string;
  readonly password: string;
}

export function httpCredentials(request: IncomingMessage, url: URL): HttpCredentials {
  const headerUser = request.headers['x-clickhouse-user']?.toString();
  const headerKey = request.headers['x-clickhouse-key']?.toString();
  const { authorization } = request.headers;
  const { searchParams } = url;
  if (headerUser !== undefined || headerKey !== undefined) {
    const other = authorization !== undefined ? 'Authorization HTTP header'
      : searchParams.has('user') || searchParams.has('password') ? 'authentication via parameters' : undefined;
    if (other !== undefined) {
      throw new ClickHouseError('AUTHENTICATION_FAILED',
        `Invalid authentication: it is not allowed to use X-ClickHouse HTTP headers and ${other} simultaneously`);
    }
    return { username: headerUser ?? 'default', password: headerKey ?? '' };
  }
  const parameters = { username: searchParams.get('user') ?? 'default', password: searchParams.get('password') ?? '' };
  if (authorization === undefined) return parameters;
  const scheme = /^\S*/.exec(authorization)![0];
  if (scheme.toLowerCase() !== 'basic') {
    throw new ClickHouseError('AUTHENTICATION_FAILED',
      `Invalid authentication: '${scheme}' HTTP Authorization scheme is not supported`);
  }
  const decoded = Buffer.from(authorization.slice(scheme.length).trim(), 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  const basic = separator < 0 ? { username: decoded, password: '' }
    : { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  // Parameters win over the header, which browsers may add on their own.
  return { username: searchParams.get('user') ?? (basic.username || 'default'), password: searchParams.get('password') ?? basic.password };
}

/** The settings of a request. A GET request must not change anything on the server. */
export function httpQuerySettings(parameters: URLSearchParams, method: string | undefined, files: readonly HttpFile[]): QuerySettingInput[] {
  const filters = parameters.getAll('filter').filter((filter) => filter.trim() !== '');
  const settings = [...parameters.entries()]
    .filter(([name]) => !PROTOCOL_PARAMETERS.has(name) && !name.startsWith('param_') && !isFileOption(name, files))
    .map(([name, value]) => ({ name, value, important: true }));
  // Several filters must all match.
  if (filters.length > 1) settings.push({ name: 'filter', value: filters.map((filter) => `(${filter}\n)`).join(' AND '), important: true });
  if ((method === 'GET' || method === 'HEAD') && !(Number(parameters.get('readonly')) > 0)) {
    settings.push({ name: 'readonly', value: '2', important: true });
  }
  return settings;
}

function isFileOption(name: string, files: readonly HttpFile[]): boolean {
  return files.some((file) => name === `${file.name}_format` || name === `${file.name}_structure` || name === `${file.name}_types`);
}

export function httpQueryParameters(parameters: URLSearchParams): Readonly<Record<string, string>> {
  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of parameters.entries()) {
    if (!key.startsWith('param_')) continue;
    const name = key.slice('param_'.length);
    if (name === '') throw new ClickHouseError('BAD_ARGUMENTS', 'HTTP query parameter names cannot be empty');
    values[name] = value;
  }
  return values;
}
