import { readFloat32LE, writeFloat32LE } from './float-bits.js';

const bits = Buffer.allocUnsafe(4);

export function bfloat16Bits(value: number): number {
  writeFloat32LE(bits, value);
  return bits.readUInt32LE() >>> 16;
}

export function bfloat16Value(value: number): number {
  bits.writeUInt32LE(((value & 0xffff) << 16) >>> 0);
  return readFloat32LE(bits);
}

export function roundBFloat16(value: number): number {
  return bfloat16Value(bfloat16Bits(value));
}
