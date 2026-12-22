// Keep values in tagged arrays so V8 preserves signaling NaN bits.
export function createFloatBitArray<T>(): T[] {
  const values: (T | null)[] = [null];
  values.pop();
  return values as T[];
}

export function mapPreservingFloatBits<T, U>(
  values: readonly T[], map: (value: T, index: number) => U,
): U[] {
  const result = createFloatBitArray<U>();
  for (let index = 0; index < values.length; index += 1) result.push(map(values[index]!, index));
  return result;
}

export function filterPreservingFloatBits<T>(
  values: readonly T[], predicate: (value: T, index: number) => boolean,
): T[] {
  const result = createFloatBitArray<T>();
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    if (predicate(value, index)) result.push(value);
  }
  return result;
}

export function pairPreservingFloatBits<A, B>(first: A, second: B): [A, B] {
  const pair: (A | B | null)[] = [null];
  pair.push(first, second);
  pair.shift();
  return pair as [A, B];
}

export function readFloat32LE(data: Buffer, offset = 0): number {
  const bits = data.readUInt32LE(offset);
  if ((bits & 0x7f80_0000) !== 0x7f80_0000 || (bits & 0x007f_ffff) === 0) return data.readFloatLE(offset);
  const wide = Buffer.allocUnsafe(8);
  const sign = BigInt(bits >>> 31) << 63n;
  const fraction = BigInt(bits & 0x007f_ffff) << 29n;
  wide.writeBigUInt64LE(sign | 0x7ff0_0000_0000_0000n | fraction);
  return wide.readDoubleLE();
}

export function writeFloat32LE(data: Buffer, value: number, offset = 0): void {
  if (!Number.isNaN(value)) {
    data.writeFloatLE(value, offset);
    return;
  }
  const wide = Buffer.allocUnsafe(8);
  wide.writeDoubleLE(value);
  const bits = wide.readBigUInt64LE();
  const sign = Number((bits >> 32n) & 0x8000_0000n);
  const fraction = Number((bits & 0x000f_ffff_ffff_ffffn) >> 29n) || 0x0040_0000;
  data.writeUInt32LE((sign | 0x7f80_0000 | fraction) >>> 0, offset);
}

export function roundFloat32PreservingNaN(value: number): number {
  if (!Number.isNaN(value)) return Math.fround(value);
  const bytes = Buffer.allocUnsafe(4);
  writeFloat32LE(bytes, value);
  return readFloat32LE(bytes);
}

export function floatBitsKey(value: number, width: 32 | 64): string {
  const bytes = Buffer.allocUnsafe(width / 8);
  if (width === 32) writeFloat32LE(bytes, value);
  else bytes.writeDoubleLE(value);
  return bytes.toString('hex');
}

export function quietFloatNaN(value: number): number {
  if (!Number.isNaN(value)) return value;
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeDoubleLE(value);
  bytes.writeBigUInt64LE(bytes.readBigUInt64LE() | 0x0008_0000_0000_0000n);
  return bytes.readDoubleLE();
}
