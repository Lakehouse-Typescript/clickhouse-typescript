import { fail } from './byte-reader.js';

/** Reads fixed-width values and checks the end of the data. */
export class BinaryCursor {
  position = 0;

  constructor(readonly data: Buffer) {}

  get eof(): boolean {
    return this.position >= this.data.length;
  }

  advance(length: number): number {
    const from = this.position;
    if (length < 0 || from + length > this.data.length) {
      fail('CANNOT_READ_ALL_DATA', `Cannot read all data. Bytes read: ${this.data.length - from}. Bytes expected: ${length}.`);
    }
    this.position = from + length;
    return from;
  }

  take(length: number): Buffer {
    const from = this.advance(length);
    return this.data.subarray(from, from + length);
  }

  byte(): number {
    return this.data[this.advance(1)]!;
  }

  varUInt(): number {
    let value = 0;
    for (let shift = 0; shift < 63; shift += 7) {
      const byte = this.byte();
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    return fail('INCORRECT_DATA', 'A variable-length integer is too long');
  }

  string(): string {
    return this.take(this.varUInt()).toString('utf8');
  }
}
