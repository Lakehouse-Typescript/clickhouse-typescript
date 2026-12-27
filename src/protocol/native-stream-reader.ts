import type { Socket } from 'node:net';
import type { NativeBlockReader } from './native.js';

const EMPTY = Buffer.alloc(0);

/** Shares a pending read with the cancellation listener. Only readBytes and skipByte consume data. */
export abstract class NativeStreamReader implements NativeBlockReader {
  private buffered: Buffer = EMPTY;
  private pending: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly maxBytes: number) {}

  protected abstract nextChunk(): Promise<Buffer>;

  peekBytes(): Buffer { return this.buffered; }

  async peekByte(): Promise<number> {
    while (this.buffered.length === 0) await this.receive();
    return this.buffered[0]!;
  }

  skipByte(): void {
    this.buffered = this.buffered.subarray(1);
  }

  async readBytes(length: number): Promise<Buffer> {
    if (this.closed) throw new Error('Native connection reader is closed');
    if (!Number.isSafeInteger(length) || length < 0 || length > this.maxBytes) {
      throw new Error(`Invalid Native read length ${length}`);
    }
    if (length === 0) return EMPTY;
    while (this.buffered.length === 0) await this.receive();
    if (length <= this.buffered.length) return this.take(length);

    // A large value can span thousands of socket chunks. Copy each byte once, after all bytes have arrived.
    const parts: Buffer[] = [];
    let remaining = length;
    while (remaining > this.buffered.length) {
      if (this.buffered.length > 0) {
        parts.push(this.buffered);
        remaining -= this.buffered.length;
        this.buffered = EMPTY;
      }
      await this.receive();
    }
    parts.push(this.take(remaining));
    return Buffer.concat(parts, length);
  }

  close(): void {
    this.closed = true;
  }

  private take(length: number): Buffer {
    const data = this.buffered;
    if (length === data.length) {
      this.buffered = EMPTY;
      return data;
    }
    this.buffered = data.subarray(length);
    return data.subarray(0, length);
  }

  private receive(): Promise<void> {
    this.pending ??= this.nextChunk().then((chunk) => {
      this.pending = undefined;
      this.buffered = chunk;
    });
    return this.pending;
  }
}

export class NativeSocketReader extends NativeStreamReader {
  private readonly iterator: AsyncIterator<Buffer | string>;

  constructor(socket: Socket, maxBytes: number, private readonly peer: 'client' | 'server') {
    super(maxBytes);
    this.iterator = socket[Symbol.asyncIterator]();
  }

  protected async nextChunk(): Promise<Buffer> {
    const next = await this.iterator.next();
    if (next.done) throw new Error(this.peer === 'client' ? 'Native client disconnected' : 'Remote Native server disconnected');
    return Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
  }
}
