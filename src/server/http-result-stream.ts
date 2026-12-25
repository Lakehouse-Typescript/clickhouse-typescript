import { GrowingResultWriter, isGrowingFormat } from '../protocol/text-formats.js';
import type { QueryResult } from '../sql/engine.js';
import { chosenFormat } from '../sql/result-settings.js';
import { RESULT_BLOCK_BYTES, RESULT_BLOCK_ROWS, type ResultStream } from '../sql/result-stream.js';
import { withSessionTimeZone } from '../storage/timezone-context.js';
import type { HttpReply } from './http-reply.js';

const DEFAULT_FORMAT = 'TabSeparated';

/** The format that a result is written in. */
export function resultFormat(result: QueryResult, defaultFormat: string | undefined): string {
  return chosenFormat(result.outputSettings?.settings, 'output_format') ?? result.format ?? defaultFormat ?? DEFAULT_FORMAT;
}

/** Sends a large result over HTTP while its query still runs. */
export class HttpResultStream implements ResultStream {
  readonly rows = RESULT_BLOCK_ROWS;
  readonly bytes = RESULT_BLOCK_BYTES;
  readonly allowsEndless = true;
  private readonly startedAt = performance.now();
  private writer: GrowingResultWriter | undefined;

  constructor(
    private readonly reply: HttpReply, private readonly defaultFormat: string | undefined, private readonly compressBlocks: boolean,
  ) {}

  accepts(format: string | undefined): boolean {
    return isGrowingFormat(format ?? this.defaultFormat ?? DEFAULT_FORMAT);
  }

  async write(part: QueryResult): Promise<void> {
    const format = resultFormat(part, this.defaultFormat);
    const { writer } = this;
    const chunks = this.format(part, () => {
      if (writer !== undefined) return writer.add(part);
      this.writer = new GrowingResultWriter(part, format);
      return this.writer.begin(part);
    });
    if (writer === undefined) this.reply.beginResult(part, this.writer!.contentType, format, this.compressBlocks);
    await this.reply.sendPart(chunks);
  }

  /** Sends the last rows and what the format writes after them. */
  async end(last: QueryResult): Promise<void> {
    await this.reply.sendPart(this.format(last, () => this.writer!.end(last, (performance.now() - this.startedAt) / 1000)));
    this.reply.endResult();
  }

  private format(part: QueryResult, write: () => readonly Buffer[]): readonly Buffer[] {
    return withSessionTimeZone(part.outputSettings?.timeZone, write);
  }
}
