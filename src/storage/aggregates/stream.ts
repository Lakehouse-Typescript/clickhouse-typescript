import { decodeSortedArrayField, encodeSortedArrayField } from '../aggregate-state.js';
import { ClickHouseError, IncompleteStateError } from '../../error-definitions.js';
import type { ColumnValue, DataType } from '../types.js';

/** Appends the fields of an aggregate state in ClickHouse's little-endian layout. */
export class StateWriter {
  private bytes = Buffer.allocUnsafe(64);
  private length = 0;

  private reserve(size: number): number {
    const start = this.length;
    const end = start + size;
    if (end > this.bytes.length) {
      const grown = Buffer.allocUnsafe(Math.max(end, this.bytes.length * 2));
      this.bytes.copy(grown, 0, 0, start);
      this.bytes = grown;
    }
    this.length = end;
    return start;
  }

  u8(value: number): void { const at = this.reserve(1); this.bytes[at] = value; }
  bool(value: boolean): void { this.u8(value ? 1 : 0); }
  u16(value: number): void { const at = this.reserve(2); this.bytes.writeUInt16LE(value & 0xffff, at); }
  u32(value: number): void { const at = this.reserve(4); this.bytes.writeUInt32LE(value >>> 0, at); }
  u64(value: bigint | number): void {
    const at = this.reserve(8);
    if (typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER) {
      this.bytes.writeUInt32LE(value % 4_294_967_296, at);
      this.bytes.writeUInt32LE(Math.floor(value / 4_294_967_296), at + 4);
    } else this.bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), at);
  }
  f32(value: number): void { const at = this.reserve(4); this.bytes.writeFloatLE(value, at); }
  f64(value: number): void { const at = this.reserve(8); this.bytes.writeDoubleLE(value, at); }
  varuint(value: bigint | number): void {
    let rest = value;
    if (typeof rest === 'bigint' && rest <= 0x1f_ffff_ffff_ffffn) rest = Number(rest);
    if (typeof rest === 'number') {
      while (rest >= 128) { this.u8(rest % 128 + 128); rest = Math.floor(rest / 128); }
      this.u8(rest);
      return;
    }
    while (rest >= 128n) { this.u8(Number(rest & 127n) + 128); rest >>= 7n; }
    this.u8(Number(rest));
  }
  raw(value: Uint8Array): void { const at = this.reserve(value.length); this.bytes.set(value, at); }
  /** A length-prefixed String. */
  string(value: Uint8Array): void { this.varuint(value.length); this.raw(value); }
  /** A value in the RowBinary format. */
  value(type: DataType, value: unknown): void { this.raw(encodeSortedArrayField(type, value as ColumnValue)); }
  finish(): Buffer { return this.bytes.subarray(0, this.length); }
}

/** Reads the fields that `StateWriter` wrote. */
export class StateReader {
  offset: number;
  constructor(readonly data: Buffer, offset = 0) { this.offset = offset; }

  /** Checks that `size` more bytes exist, so a loop over many small fields fails early with one exact length. */
  expect(size: number): void {
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new ClickHouseError('INCORRECT_DATA', 'Invalid length in an aggregate function state');
    }
    if (this.offset + size > this.data.length) throw new IncompleteStateError(this.offset + size);
  }
  private take(size: number): number { this.expect(size); const at = this.offset; this.offset = at + size; return at; }

  u8(): number { return this.data[this.take(1)]!; }
  bool(): boolean {
    const value = this.u8();
    if (value > 1) throw new ClickHouseError('INCORRECT_DATA', 'Invalid flag in an aggregate function state');
    return value === 1;
  }
  u16(): number { return this.data.readUInt16LE(this.take(2)); }
  u32(): number { return this.data.readUInt32LE(this.take(4)); }
  u64(): bigint { return this.data.readBigUInt64LE(this.take(8)); }
  i64(): bigint { return this.data.readBigInt64LE(this.take(8)); }
  /** A 64-bit size that has to be a sane element count. */
  size64(limit = 0xff_ffff): number { return this.checkedSize(this.u64(), limit); }
  f32(): number { return this.data.readFloatLE(this.take(4)); }
  f64(): number { return this.data.readDoubleLE(this.take(8)); }
  varuint(): bigint {
    let value = 0n;
    let small = 0;
    for (let index = 0; index < 10; index += 1) {
      const byte = this.u8();
      if (index < 4) {
        small += (byte & 127) * 2 ** (7 * index);
        if (byte < 128) return BigInt(small);
        if (index === 3) value = BigInt(small);
      } else {
        value |= BigInt(byte & 127) << BigInt(7 * index);
        if (byte < 128) return value;
      }
    }
    throw new ClickHouseError('INCORRECT_DATA', 'Invalid VarUInt in an aggregate function state');
  }
  /** An element count, limited like ClickHouse's own arrays in states. */
  size(limit = 0xff_ffff): number { return this.checkedSize(this.varuint(), limit); }
  private checkedSize(value: bigint, limit: number): number {
    if (value > BigInt(limit)) {
      throw new ClickHouseError('TOO_LARGE_ARRAY_SIZE', `Too large array size in an aggregate function state (maximum: ${limit})`);
    }
    return Number(value);
  }
  raw(size: number): Buffer { const at = this.take(size); return this.data.subarray(at, at + size); }
  string(): Buffer { return this.raw(this.size(0x7fff_ffff)); }
  value(type: DataType): unknown { return this.decode((data, offset) => decodeSortedArrayField(type, data, offset)); }
  /** Runs a decoder that works on a buffer and an offset. */
  decode(read: (data: Buffer, offset: number) => { readonly value: unknown; readonly nextOffset: number }): unknown {
    let decoded: { readonly value: unknown; readonly nextOffset: number };
    try {
      decoded = read(this.data, this.offset);
    } catch (error) {
      if (error instanceof ClickHouseError && error.errorName !== 'CANNOT_READ_ALL_DATA') throw error;
      // The older decoders report missing bytes with plain errors, without a length.
      throw new IncompleteStateError(this.data.length + 1);
    }
    if (decoded.nextOffset > this.data.length) throw new IncompleteStateError(decoded.nextOffset);
    this.offset = decoded.nextOffset;
    return decoded.value;
  }
}
