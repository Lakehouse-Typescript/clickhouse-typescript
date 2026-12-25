const FIXED_WIDTHS: Readonly<Record<string, number>> = { Bool: 1, Date: 2, Date32: 4, DateTime: 4, IPv4: 4, UUID: 16, IPv6: 16 };

/** About how many bytes a block with these values takes in memory. ClickHouse uses the same measure for its limits. */
export function estimateBytes(
  types: readonly (string | undefined)[], rowCount: number, valueAt: (row: number, column: number) => unknown,
): number {
  let bytes = 0;
  types.forEach((type, column) => {
    const bits = type === undefined ? null : /^U?Int(\d+)$|^Float(\d+)$/.exec(type);
    const width = bits !== null ? Number(bits[1] ?? bits[2]) / 8 : type === undefined ? undefined : FIXED_WIDTHS[type];
    if (width !== undefined) {
      bytes += width * rowCount;
      return;
    }
    for (let row = 0; row < rowCount; row += 1) bytes += valueSize(valueAt(row, column));
  });
  return bytes;
}

function valueSize(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value) + 9;
  if (value instanceof Uint8Array) return value.byteLength + 9;
  if (Array.isArray(value)) return value.reduce<number>((total, item) => total + valueSize(item), 8);
  return 8;
}
