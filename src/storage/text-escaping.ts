const QUOTED_ESCAPES = new Map<number, number>([
  [0, 48], [8, 98], [9, 116], [10, 110], [12, 102], [13, 114], [39, 39], [92, 92],
]);

export function quoteClickHouseString(value: string | Uint8Array, quoteWithQuote = false): Buffer {
  const input = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  const output = Buffer.allocUnsafe(input.length * 2 + 2);
  let offset = 0;
  output[offset++] = 39;
  for (const byte of input) {
    const escape = QUOTED_ESCAPES.get(byte);
    if (escape === undefined) output[offset++] = byte;
    else {
      output[offset++] = byte === 39 && quoteWithQuote ? 39 : 92;
      output[offset++] = escape;
    }
  }
  output[offset++] = 39;
  return output.subarray(0, offset);
}
