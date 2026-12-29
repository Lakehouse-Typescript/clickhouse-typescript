import { randomInt } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { describeError, errorText, httpStatusForError } from '../error-classification.js';
import type { QueryResult } from '../sql/engine.js';
import type { QueryControl } from '../sql/query-control.js';
import { sessionTimeZone } from '../storage/timezone-context.js';
import { systemTimeZone } from '../storage/types.js';
import { type BlockCompression, encodeCompressedBlocks } from '../protocol/compressed-block.js';
import { chooseContentEncoding, compressContent, compressionStream, fileCompression } from './http-compression.js';

const EXPOSED_HEADERS = ['Query-Id', 'Summary', 'Server-Display-Name', 'Format', 'Timezone', 'Exception-Code', 'Exception-Tag']
  .map((name) => `X-ClickHouse-${name}`).join(',');
const TEXT = 'text/plain; charset=UTF-8';
/** How many seconds a client may take to accept data, unless the setting http_send_timeout says otherwise. */
const SEND_TIMEOUT = 30;
/** Problems of these kinds appear while a result is calculated, when its format is already known. */
const RUNTIME_ERRORS = new Set([
  'TIMEOUT_EXCEEDED', 'QUERY_WAS_CANCELLED', 'TOO_MANY_ROWS_OR_BYTES', 'FUNCTION_THROW_IF_VALUE_IS_NON_ZERO',
]);
/** These errors are reported before a query starts, and without the version of the server. */
const ERRORS_WITHOUT_VERSION = new Set([
  'AUTHENTICATION_FAILED', 'SESSION_NOT_FOUND', 'SESSION_IS_LOCKED', 'INVALID_SESSION_TIMEOUT', 'SESSION_ID_EMPTY',
]);

export interface HttpContent {
  readonly body: string | Buffer;
  readonly contentType: string;
}

/** One answer of the HTTP interface: its headers, its compression, and the numbers about the query. */
export class HttpReply {
  private readonly startedAt = performance.now();
  private readonly exceptionTag = Array.from({ length: 16 }, () => String.fromCharCode(97 + randomInt(26))).join('');
  private query: QueryControl | undefined;
  private started = false;
  /** Set while a result is sent in parts. */
  private parts: { readonly input: Transform; readonly finished: Promise<void> } |
    { readonly input: ServerResponse; readonly finished?: never } | undefined;

  constructor(private readonly request: IncomingMessage, private readonly response: ServerResponse) {
    // A client that goes away needs no answer, so that a query that only reads can stop.
    response.once('close', () => {
      if (!response.writableEnded && this.query?.kind === 'select') this.query.cancel();
    });
  }

  /** Reports the query of this request as soon as it runs. */
  start(query: QueryControl): void {
    this.query = query;
    this.started = true;
  }

  /** Answers a request that runs no query. */
  sendPage(status: number, body: string | Buffer, contentType: string): void {
    this.response.setHeader('Vary', 'Accept-Encoding');
    this.finish(status, body, contentType);
  }

  sendResult(result: QueryResult, content: HttpContent, format: string, compressBlocks: boolean): void {
    this.setResultHeaders(result, content.contentType, format);
    const settings = this.query?.settings;
    const progressInterval = Number(settings?.get('http_headers_progress_interval_ms') ?? 100);
    if (settings?.get('send_progress_in_http_headers') === true && performance.now() - this.startedAt >= progressInterval) {
      this.response.setHeader('X-ClickHouse-Progress', this.summary(result));
    }
    let body = typeof content.body === 'string' ? Buffer.from(content.body) : content.body;
    const file = fileCompression(settings?.get('compression'));
    if (file !== undefined) body = compressContent(body, file.method, this.compressionLevel());
    this.finish(200, compressBlocks && body.byteLength > 0 ? encodeCompressedBlocks(body, this.blockCompression()) : body, content.contentType,
      result, settings?.get('http_response_headers'));
  }

  /** Starts to send a result whose size is not known yet. */
  beginResult(result: QueryResult, contentType: string, format: string, compressBlocks: boolean): void {
    const { response, query } = this;
    this.setResultHeaders(result, contentType, format);
    this.setAnswerHeaders(contentType);
    const encoding = this.contentEncoding();
    for (const [name, value] of responseHeaders(query?.settings.get('http_response_headers'))) response.setHeader(name, value);
    const file = fileCompression(query?.settings.get('compression'));
    // Keep the same layers as sendResult, from the file out to the HTTP connection.
    const stages: Transform[] = [];
    if (file !== undefined) stages.push(compressionStream(file.method, this.compressionLevel()));
    if (compressBlocks) {
      const method = this.blockCompression();
      stages.push(new Transform({
        transform(chunk: Buffer, _encoding, done) {
          try { done(null, encodeCompressedBlocks(chunk, method)); }
          catch (error) { done(error as Error); }
        },
      }));
    }
    if (encoding !== undefined) {
      response.setHeader('Content-Encoding', encoding);
      stages.push(compressionStream(encoding, this.compressionLevel()));
    }
    response.statusCode = 200;
    const input = stages[0];
    this.parts = input === undefined ? { input: response } : {
      input,
      finished: pipeline([...stages, response], { end: false }).catch(() => { response.destroy(); }),
    };
  }

  /** Sends a part of a result, and waits while the client is slow. */
  async sendPart(chunks: readonly Buffer[]): Promise<void> {
    const { response } = this;
    const target = this.parts!.input;
    for (const chunk of chunks) {
      if (response.destroyed) return;
      if (target.write(chunk)) continue;
      const seconds = Number(this.query?.settings.get('http_send_timeout') ?? SEND_TIMEOUT) || SEND_TIMEOUT;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { response.destroy(); }, seconds * 1000);
        const done = (): void => {
          clearTimeout(timer);
          target.off('drain', done);
          response.off('close', done);
          resolve();
        };
        target.once('drain', done);
        response.once('close', done);
      });
    }
  }

  endResult(): void {
    const { input, finished } = this.parts!;
    if (!finished) this.response.end();
    else {
      input.end();
      void finished.then(() => { if (!this.response.destroyed) this.response.end(); });
    }
  }

  /** The format of the result that the query of this request will have. */
  get outputFormat(): string | undefined { return this.query?.format; }

  sendError(error: unknown, outputContentType?: string): void {
    const description = describeError(error);
    if (this.parts !== undefined && !this.response.destroyed) {
      this.breakOff(errorText(description, true));
      return;
    }
    if (this.response.headersSent || this.response.destroyed) {
      this.response.destroy();
      return;
    }
    this.setQueryHeaders();
    this.response.setHeader('X-ClickHouse-Exception-Code', String(description.code));
    let contentType = TEXT;
    let status = httpStatusForError(description);
    let withVersion = !ERRORS_WITHOUT_VERSION.has(description.name);
    if (description.name === 'REQUIRED_PASSWORD') {
      status = 401;
      withVersion = false;
      this.response.setHeader('WWW-Authenticate', 'Basic realm="ClickHouse server HTTP API"');
    }
    const format = this.outputFormat;
    if (format !== undefined && outputContentType !== undefined && RUNTIME_ERRORS.has(description.name)) {
      contentType = outputContentType;
      this.response.setHeader('X-ClickHouse-Format', format);
    }
    this.finish(status, errorText(description, withVersion), contentType);
  }

  /** Ends a result with an error. The answer stays incomplete, so that clients that ignore the text notice it, too. */
  private breakOff(message: string): void {
    const { response, exceptionTag } = this;
    const { input, finished } = this.parts!;
    const text = Buffer.from(`\r\n__exception__\r\n${exceptionTag}\r\n${message}` +
      `${Buffer.byteLength(message)} ${exceptionTag}\r\n__exception__\r\n`);
    const close = (): void => { response.socket?.end(); };
    if (!finished) response.write(text, close);
    else {
      input.end(text);
      void finished.then(() => { if (!response.destroyed) response.write('', close); });
    }
  }

  private setResultHeaders(result: QueryResult, contentType: string, format: string): void {
    this.setQueryHeaders();
    if (result.kind === 'command') return;
    this.response.setHeader('X-ClickHouse-Format', format);
    const file = fileCompression(this.query?.settings.get('compression'));
    if (file !== undefined || contentType === 'application/octet-stream' || contentType.startsWith('application/vnd.apache.arrow.')) {
      this.response.setHeader('Content-Disposition', `attachment; filename="result.${format}${file === undefined ? '' : `.${file.ending}`}"`);
    }
  }

  private setAnswerHeaders(contentType: string, result?: QueryResult): void {
    const { response } = this;
    if (this.request.method !== 'HEAD') response.setHeader('X-ClickHouse-Summary', this.summary(result));
    response.setHeader('X-ClickHouse-Exception-Tag', this.exceptionTag);
    response.setHeader('Content-Type', contentType);
  }

  private blockCompression(): BlockCompression {
    return String(this.query?.settings.get('network_compression_method') ?? 'zstd').toLowerCase().startsWith('lz4') ? 'lz4' : 'zstd';
  }

  private contentEncoding(): string | undefined {
    return this.query?.settings.get('enable_http_compression') === false ? undefined
      : chooseContentEncoding(this.request.headers['accept-encoding']?.toString());
  }

  private compressionLevel(): number {
    return Number(this.query?.settings.get('http_zlib_compression_level') ?? 3);
  }

  private setQueryHeaders(): void {
    const { response } = this;
    response.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
    response.setHeader('X-ClickHouse-Server-Display-Name', hostname());
    if (this.request.headers.origin !== undefined && this.query?.settings.get('add_http_cors_header') === true) {
      response.setHeader('Access-Control-Allow-Origin', '*');
    }
    if (!this.started) return;
    response.setHeader('X-ClickHouse-Query-Id', headerText(this.query!.id));
    const zone = this.query!.settings.get('session_timezone');
    response.setHeader('X-ClickHouse-Timezone', typeof zone === 'string' && zone !== '' ? zone : sessionTimeZone() ?? systemTimeZone() ?? 'UTC');
  }

  private summary(result?: QueryResult): string {
    const { query } = this;
    const written = query?.writtenRows ?? 0;
    return JSON.stringify(Object.fromEntries(Object.entries({
      read_rows: query?.readRows ?? 0, read_bytes: query?.readBytes ?? 0,
      written_rows: written, written_bytes: query?.writtenBytes ?? 0,
      total_rows_to_read: Math.max(query?.totalRows ?? 0, query?.readRows ?? 0),
      result_rows: result && result.kind !== 'command' ? result.rows.length + (result.rowsStreamed ?? 0) : written, result_bytes: query?.resultBytes ?? 0,
      elapsed_ns: Math.round((performance.now() - this.startedAt) * 1e6), memory_usage: 0,
    }).map(([name, value]) => [name, String(value)])));
  }

  private finish(status: number, body: string | Buffer, contentType: string, result?: QueryResult, extraHeaders?: unknown): void {
    const { response, request } = this;
    let data = typeof body === 'string' ? Buffer.from(body) : body;
    this.setAnswerHeaders(contentType, result);
    const encoding = data.byteLength === 0 ? undefined : this.contentEncoding();
    if (encoding !== undefined) {
      data = compressContent(data, encoding, this.compressionLevel());
      response.setHeader('Content-Encoding', encoding);
    }
    for (const [name, value] of responseHeaders(extraHeaders)) response.setHeader(name, value);
    if (status === 408) response.statusMessage = 'Request Time-out';
    response.setHeader('Content-Length', data.byteLength);
    response.statusCode = status;
    response.end(request.method === 'HEAD' ? undefined : data);
  }
}

/** Removes characters that could end a header line. */
function headerText(value: string): string {
  return value.replace(/[^\t\x20-\x7e\x80-\xff]/g, '?');
}

/** Reads the setting http_response_headers, which has the form {'name':'value'}. */
function responseHeaders(setting: unknown): [string, string][] {
  if (typeof setting !== 'string') return [];
  return [...setting.matchAll(/'((?:[^'\\]|\\.)*)'\s*:\s*'((?:[^'\\]|\\.)*)'/g)]
    .map((match): [string, string] => [match[1]!, headerText(match[2]!.replace(/\\(.)/g, '$1'))])
    .filter(([name]) => /^[\w!#$%&'*+.^`|~-]+$/.test(name) && !/^(?:content-length|transfer-encoding|connection)$/i.test(name));
}
