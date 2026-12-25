/**
 * Moves bits of a 64-bit value to other positions, like the PDEP and PEXT instructions. One table for each input byte
 * holds the moved bits of all 256 byte values, as pairs of 32-bit words.
 */
export class BitMover {
  private readonly tables: (Int32Array | undefined)[] = [];

  /** `target(bit)` is the new position of a bit, or a negative number to drop it. */
  constructor(target: (bit: number) => number) {
    for (let byte = 0; byte < 8; byte += 1) {
      const table = new Int32Array(512);
      let used = false;
      for (let bit = 0; bit < 8; bit += 1) {
        const position = target(byte * 8 + bit);
        if (position < 0 || position > 63) continue;
        used = true;
        for (let value = 0; value < 256; value += 1) {
          if (value >>> bit & 1) table[value * 2 + (position >>> 5)]! |= 1 << (position & 31);
        }
      }
      this.tables.push(used ? table : undefined);
    }
  }

  /** Adds the moved bits of a value to `result`, which holds the low and the high word. */
  move(low: number, upper: number, result: Int32Array): void {
    for (let byte = 0; byte < 8; byte += 1) {
      const table = this.tables[byte];
      if (table === undefined) continue;
      const value = (byte < 4 ? low >>> byte * 8 : upper >>> (byte - 4) * 8) & 0xff;
      if (value === 0) continue;
      result[0]! |= table[value * 2]!;
      result[1]! |= table[value * 2 + 1]!;
    }
  }
}

