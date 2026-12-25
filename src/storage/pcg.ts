const MULTIPLIER = 6364136223846793005n;
const MULTIPLIER_HIGH = 0x5851f42d;
const MULTIPLIER_LOW = 0x4c957f2d;

/** The upper 32 bits of the product of two unsigned 32-bit numbers. */
function multiplyHigh(a: number, b: number): number {
  const aLow = a & 0xffff;
  const aHigh = a >>> 16;
  const bLow = b & 0xffff;
  const bHigh = b >>> 16;
  const middle = aHigh * bLow + (aLow * bLow >>> 16);
  const other = aLow * bHigh + (middle & 0xffff);
  return aHigh * bHigh + Math.floor(middle / 65_536) + Math.floor(other / 65_536);
}

/** `pcg32_fast` of the PCG library (Melissa O'Neill, Apache-2.0), with the state in two 32-bit halves. */
export class Pcg32 {
  private high = 0;
  private low = 0;

  constructor(seed: bigint) { this.state = BigInt.asUintN(64, seed | 3n); }

  get state(): bigint { return BigInt(this.high) << 32n | BigInt(this.low); }
  set state(value: bigint) {
    this.high = Number(value >> 32n);
    this.low = Number(value & 0xffff_ffffn);
  }

  copy(): Pcg32 {
    const result = new Pcg32(0n);
    result.high = this.high;
    result.low = this.low;
    return result;
  }

  /** The next 32 random bits. */
  next(): number {
    const { high, low } = this;
    this.high = (multiplyHigh(low, MULTIPLIER_LOW) + Math.imul(high, MULTIPLIER_LOW) + Math.imul(low, MULTIPLIER_HIGH)) >>> 0;
    this.low = Math.imul(low, MULTIPLIER_LOW) >>> 0;
    const shift = 22 + (high >>> 29);
    const mixedLow = low ^ (low >>> 22 | high << 10);
    const mixedHigh = high ^ high >>> 22;
    return (mixedHigh << (32 - shift) | mixedLow >>> shift) >>> 0;
  }

  /** A random number below `limit`, with the bias of ClickHouse's `genRandom`. */
  below(limit: number): number {
    if (limit <= 0xffff_ffff) return this.next() % limit;
    const high = BigInt(this.next()) << 32n;
    return Number((high + BigInt(this.next())) % BigInt(limit));
  }

  /** The stream format of the PCG library, which ClickHouse writes into states. */
  toString(): string { return `${MULTIPLIER} 0 ${this.state}`; }

  static parse(text: string): Pcg32 | undefined {
    const match = /^(\d+) 0 (\d+)$/.exec(text);
    if (match === null || BigInt(match[1]!) !== MULTIPLIER) return undefined;
    const result = new Pcg32(0n);
    result.state = BigInt.asUintN(64, BigInt(match[2]!));
    return result;
  }
}

/** A seed for calls without a seed parameter. */
export function randomSeed(): bigint {
  return BigInt(Math.floor(Math.random() * 0x1_0000_0000)) << 32n | BigInt(Math.floor(Math.random() * 0x1_0000_0000));
}
