import { fail } from './byte-reader.js';

/** Reads fixed-width values and checks the end of the data. */
export class BinaryCursor {
  position = 0;

  /** The limits keep a wrong length from asking for an absurd amount of memory; 0 means that there is none. */
  constructor(readonly data: Buffer, private readonly maxStringSize = 0, private readonly maxArraySize = 0) {}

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

  /** The length of a String value. */
  stringSize(): number {
    const size = this.varUInt();
    if (this.maxStringSize > 0 && size > this.maxStringSize) {
      fail('TOO_LARGE_STRING_SIZE', `Too large string size: ${size}. The maximum is: ${this.maxStringSize}. ` +
        'To increase the maximum, use setting format_binary_max_string_size');
    }
    return size;
  }

  /** The number of the elements of an Array or a Map. */
  arraySize(): number {
    const size = this.varUInt();
    if (this.maxArraySize > 0 && size > this.maxArraySize) {
      fail('TOO_LARGE_ARRAY_SIZE', `Too large array size: ${size}. The maximum is: ${this.maxArraySize}. ` +
        'To increase the maximum, use setting format_binary_max_array_size');
    }
    return size;
  }
}
