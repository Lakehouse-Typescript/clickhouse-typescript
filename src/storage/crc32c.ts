const table = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
  return crc >>> 0;
});

export function crc32cByte(crc: number, byte: number): number {
  return (table[(crc ^ byte) & 255]! ^ (crc >>> 8)) >>> 0;
}

export function crc32c(data: Uint8Array, initial = 0xffffffff): number {
  let crc = initial;
  for (const byte of data) crc = crc32cByte(crc, byte);
  return crc;
}
