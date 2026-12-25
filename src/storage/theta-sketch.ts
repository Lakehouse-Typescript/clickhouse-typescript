// The theta sketch of Apache DataSketches (Apache-2.0) with the settings of ClickHouse: 4096 nominal entries and seed 9001.
// Hashes have 63 bits. They are kept as two 32-bit halves, so that adding a value creates no BigInt.
import { ClickHouseError } from '../error-definitions.js';

const NOMINAL_ENTRIES = 4096;
const NOMINAL_BITS = 12;
const LARGEST_BITS = NOMINAL_BITS + 1;
const SEED = 9001;
/** The hash of the seed, which marks sketches that belong together. */
const SEED_HASH = 0x93cc;
const MAX_THETA = 0x7fff_ffff_ffff_ffffn;
const FAMILY_COMPACT = 3;
const FLAG_EMPTY = 4;
const FLAG_READ_ONLY_COMPACT_ORDERED = 0x1a;

/** The result of the last 64-bit operation. */
let resultHigh = 0;
let resultLow = 0;

function multiply(high: number, low: number, otherHigh: number, otherLow: number): void {
  const a = low & 0xffff;
  const b = low >>> 16;
  const c = otherLow & 0xffff;
  const d = otherLow >>> 16;
  const lowest = a * c;
  const middle = b * c + (lowest >>> 16);
  const other = a * d + (middle & 0xffff);
  resultLow = ((other & 0xffff) << 16 | lowest & 0xffff) >>> 0;
  resultHigh = b * d + Math.floor(middle / 65536) + Math.floor(other / 65536) +
    Math.imul(high, otherLow) + Math.imul(low, otherHigh) >>> 0;
}

function finalMix(high: number, low: number): void {
  multiply(high, (low ^ high >>> 1) >>> 0, 0xff51afd7, 0xed558ccd);
  multiply(resultHigh, (resultLow ^ resultHigh >>> 1) >>> 0, 0xc4ceb9fe, 0x1a85ec53);
  resultLow = (resultLow ^ resultHigh >>> 1) >>> 0;
}

/** Sets the result to the first half of MurmurHash3 x64 128 (public domain, Austin Appleby). */
function murmurHash(data: Uint8Array): void {
  const length = data.length;
  let high1 = 0;
  let low1 = SEED;
  let high2 = 0;
  let low2 = SEED;
  const word = (offset: number): number => {
    let value = 0;
    for (let index = Math.min(3, length - offset - 1); index >= 0; index -= 1) value = value << 8 | data[offset + index]!;
    return value >>> 0;
  };
  for (let offset = 0; offset < length; offset += 16) {
    const whole = offset + 16 <= length;
    // The second word of the last block comes first there, but the two words do not depend on each other.
    multiply(word(offset + 4), word(offset), 0x87c37b91, 0x114253d5);
    multiply((resultHigh << 31 | resultLow >>> 1) >>> 0, (resultLow << 31 | resultHigh >>> 1) >>> 0, 0x4cf5ad43, 0x2745937f);
    high1 = (high1 ^ resultHigh) >>> 0;
    low1 = (low1 ^ resultLow) >>> 0;
    if (whole) {
      const high = (high1 << 27 | low1 >>> 5) >>> 0;
      const low = ((low1 << 27 | high1 >>> 5) >>> 0) + low2;
      const sumHigh = high + high2 + (low > 0xffff_ffff ? 1 : 0) >>> 0;
      const next = (low >>> 0) * 5 + 0x52dce729;
      low1 = next >>> 0;
      high1 = Math.imul(sumHigh, 5) + Math.floor(next / 4_294_967_296) >>> 0;
    }
    if (offset + 8 < length) {
      multiply(word(offset + 12), word(offset + 8), 0x4cf5ad43, 0x2745937f);
      multiply((resultLow << 1 | resultHigh >>> 31) >>> 0, (resultHigh << 1 | resultLow >>> 31) >>> 0, 0x87c37b91, 0x114253d5);
      high2 = (high2 ^ resultHigh) >>> 0;
      low2 = (low2 ^ resultLow) >>> 0;
    }
    if (whole) {
      const high = (high2 << 31 | low2 >>> 1) >>> 0;
      const low = ((low2 << 31 | high2 >>> 1) >>> 0) + low1;
      const sumHigh = high + high1 + (low > 0xffff_ffff ? 1 : 0) >>> 0;
      const next = (low >>> 0) * 5 + 0x38495ab5;
      low2 = next >>> 0;
      high2 = Math.imul(sumHigh, 5) + Math.floor(next / 4_294_967_296) >>> 0;
    }
  }
  low1 = (low1 ^ length) >>> 0;
  low2 = (low2 ^ length) >>> 0;
  let low = low1 + low2;
  high1 = high1 + high2 + (low > 0xffff_ffff ? 1 : 0) >>> 0;
  low1 = low >>> 0;
  low = low2 + low1;
  high2 = high2 + high1 + (low > 0xffff_ffff ? 1 : 0) >>> 0;
  low2 = low >>> 0;
  finalMix(high1, low1);
  const mixedHigh = resultHigh;
  const mixedLow = resultLow;
  finalMix(high2, low2);
  low = mixedLow + resultLow;
  resultHigh = mixedHigh + resultHigh + (low > 0xffff_ffff ? 1 : 0) >>> 0;
  resultLow = low >>> 0;
}

/** The hashes that count, in their order, with the limit for them. */
interface CompactSketch {
  readonly hashes: BigUint64Array;
  readonly theta: bigint;
}

export type ThetaOperation = 'union' | 'intersect' | 'not';

export class ThetaSketch {
  private bits = 0;
  private high = new Uint32Array(0);
  private low = new Uint32Array(0);
  private count = 0;
  /** Only hashes below this limit are kept. */
  private thetaHigh = 0x7fff_ffff;
  private thetaLow = 0xffff_ffff;
  /** The smallest limit of the merged sketches, once the sketch is a union. */
  private unionTheta: bigint | undefined;

  get empty(): boolean {
    return this.count === 0 && this.unionTheta === undefined;
  }

  add(data: Uint8Array): void {
    murmurHash(data);
    const low = (resultLow >>> 1 | resultHigh << 31) >>> 0;
    this.insert(resultHigh >>> 1, low);
  }

  private insert(high: number, low: number): void {
    if (high > this.thetaHigh || high === this.thetaHigh && low >= this.thetaLow || high === 0 && low === 0) return;
    if (this.bits === 0) this.resize(7);
    const slot = this.find(high, low);
    if (slot < 0) return;
    this.high[slot] = high;
    this.low[slot] = low;
    this.count += 1;
    const size = this.high.length;
    if (this.bits <= NOMINAL_BITS) {
      if (this.count > size / 2) this.resize(Math.min(this.bits + 3, LARGEST_BITS));
    } else if (this.count > size / 16 * 15) {
      this.rebuild();
    }
  }

  /** The free slot for a hash, or -1 when the sketch has it. */
  private find(high: number, low: number): number {
    const mask = this.high.length - 1;
    const stride = 2 * ((low >>> this.bits | high << 32 - this.bits) & 127) + 1;
    for (let slot = low & mask; ; slot = slot + stride & mask) {
      if (this.low[slot] === low && this.high[slot] === high) return -1;
      if (this.low[slot] === 0 && this.high[slot] === 0) return slot;
    }
  }

  private resize(bits: number): void {
    const { high, low } = this;
    this.bits = bits;
    this.high = new Uint32Array(1 << bits);
    this.low = new Uint32Array(1 << bits);
    for (let index = 0; index < high.length; index += 1) if (high[index] !== 0 || low[index] !== 0) this.place(high[index]!, low[index]!);
  }

  private place(high: number, low: number): void {
    const slot = this.find(high, low);
    this.high[slot] = high;
    this.low[slot] = low;
  }

  private sortedHashes(): BigUint64Array {
    const hashes = new BigUint64Array(this.count);
    const halves = new Uint32Array(hashes.buffer);
    let at = 0;
    for (let index = 0; index < this.high.length; index += 1) {
      if (this.high[index] === 0 && this.low[index] === 0) continue;
      halves[at] = this.low[index]!;
      halves[at + 1] = this.high[index]!;
      at += 2;
    }
    return hashes.sort();
  }

  /** Keeps the smallest hashes and lowers the limit to the next one. */
  private rebuild(): void {
    const hashes = this.sortedHashes();
    const theta = hashes[NOMINAL_ENTRIES]!;
    this.thetaHigh = Number(theta >> 32n);
    this.thetaLow = Number(theta & 0xffff_ffffn);
    this.high.fill(0);
    this.low.fill(0);
    this.count = NOMINAL_ENTRIES;
    for (const hash of hashes.subarray(0, NOMINAL_ENTRIES)) this.place(Number(hash >> 32n), Number(hash & 0xffff_ffffn));
  }

  private get theta(): bigint {
    return BigInt(this.thetaHigh) << 32n | BigInt(this.thetaLow);
  }

  /** The hashes that count, in their order, with the limit for them. */
  private compact(): CompactSketch {
    const all = this.sortedHashes();
    const { theta, unionTheta } = this;
    if (unionTheta === undefined) return { hashes: all, theta };
    const limit = unionTheta < theta ? unionTheta : theta;
    const above = all.findIndex((hash) => hash >= limit);
    const hashes = above < 0 ? all : all.subarray(0, above);
    return hashes.length > NOMINAL_ENTRIES ? { hashes: hashes.subarray(0, NOMINAL_ENTRIES), theta: hashes[NOMINAL_ENTRIES]! }
      : { hashes, theta: limit };
  }

  private addSketch(hashes: BigUint64Array, theta: bigint): void {
    let union = this.unionTheta ?? MAX_THETA;
    if (theta < union) union = theta;
    for (const hash of hashes) {
      if (hash >= union) break;
      this.insert(Number(hash >> 32n), Number(hash & 0xffff_ffffn));
    }
    this.unionTheta = this.theta < union ? this.theta : union;
  }

  merge(other: ThetaSketch): void {
    if (this.unionTheta === undefined) {
      const own = this.compact();
      this.bits = this.count = 0;
      this.high = this.low = new Uint32Array(0);
      this.thetaHigh = 0x7fff_ffff;
      this.thetaLow = 0xffff_ffff;
      if (own.hashes.length > 0) this.addSketch(own.hashes, own.theta);
    }
    if (other.empty) return;
    const { hashes, theta } = other.compact();
    this.addSketch(hashes, theta);
  }

  estimate(): bigint {
    const { hashes, theta } = this.compact();
    return hashes.length === 0 ? 0n : BigInt(Math.trunc(hashes.length / (Number(theta) / Number(MAX_THETA))));
  }

  /** The compact sketch, or no bytes for an empty one. */
  serialize(): Buffer {
    if (this.empty) return Buffer.alloc(0);
    return ThetaSketch.write(this.compact());
  }

  private static write({ hashes, theta }: CompactSketch): Buffer {
    const longs = theta < MAX_THETA ? 3 : hashes.length === 1 ? 1 : 2;
    const output = Buffer.alloc((longs + hashes.length) * 8);
    output.set([longs, 3, FAMILY_COMPACT, 0, 0, FLAG_READ_ONLY_COMPACT_ORDERED]);
    output.writeUInt16LE(SEED_HASH, 6);
    if (longs > 1) output.writeUInt32LE(hashes.length, 8);
    if (longs > 2) output.writeBigUInt64LE(theta, 16);
    hashes.forEach((hash, index) => output.writeBigUInt64LE(hash, (longs + index) * 8));
    return output;
  }

  /** The serialized result of a set operation. Unlike an empty state it is never without bytes. */
  static combine(operation: ThetaOperation, left: Buffer, right: Buffer): Buffer {
    const result = operation === 'union' ? ThetaSketch.union(left, right) : ThetaSketch.select(left, right, operation === 'intersect');
    if (result.hashes.length > 0 || result.theta < MAX_THETA) return ThetaSketch.write(result);
    const output = Buffer.alloc(8);
    output.set([1, 3, FAMILY_COMPACT, 0, 0, FLAG_READ_ONLY_COMPACT_ORDERED | FLAG_EMPTY]);
    output.writeUInt16LE(SEED_HASH, 6);
    return output;
  }

  private static union(left: Buffer, right: Buffer): CompactSketch {
    const union = new ThetaSketch();
    union.merge(ThetaSketch.deserialize(left));
    union.merge(ThetaSketch.deserialize(right));
    return union.compact();
  }

  /**
   * Keeps the hashes of the left sketch that are in the right one, or those that are not. The left one goes through a union
   * first, which leaves it at most 4096 hashes, and the right one is taken as it is.
   */
  private static select(left: Buffer, right: Buffer, shared: boolean): CompactSketch {
    const nothing: CompactSketch = { hashes: new BigUint64Array(0), theta: MAX_THETA };
    const own = ThetaSketch.read(left);
    const a = own && ThetaSketch.of(own).compact();
    const b = ThetaSketch.read(right) ?? (shared ? undefined : nothing);
    if (a === undefined || b === undefined) return nothing;
    const theta = a.theta < b.theta ? a.theta : b.theta;
    const others = new Set(b.hashes);
    return { hashes: a.hashes.filter((hash) => hash < theta && others.has(hash) === shared), theta };
  }

  static deserialize(data: Buffer): ThetaSketch {
    const content = ThetaSketch.read(data);
    return content === undefined ? new ThetaSketch() : ThetaSketch.of(content);
  }

  private static of({ hashes, theta }: CompactSketch): ThetaSketch {
    const sketch = new ThetaSketch();
    sketch.addSketch(hashes, theta);
    return sketch;
  }

  /** The content of a serialized sketch, or `undefined` for an empty one. */
  private static read(data: Buffer): CompactSketch | undefined {
    if (data.length === 0) return undefined;
    const invalid = (message: string): ClickHouseError => new ClickHouseError('INCORRECT_DATA', `Invalid theta sketch: ${message}`);
    const longs = data[0]! & 0x3f;
    if (data.length < 8 || data.length < longs * 8 || longs < 1 || longs > 3) throw invalid('the header is not complete');
    if (data[1] !== 3) throw new ClickHouseError('NOT_IMPLEMENTED', `Version ${data[1]} of theta sketches is not supported`);
    if (data[2] !== FAMILY_COMPACT) throw invalid(`the family is ${data[2]}`);
    if (data.readUInt16LE(6) !== SEED_HASH) throw invalid('the seed is different');
    if ((data[5]! & FLAG_EMPTY) !== 0) return undefined;
    const count = longs === 1 ? 1 : data.readUInt32LE(8);
    if (data.length < (longs + count) * 8) throw invalid('entries are missing');
    const hashes = BigUint64Array.from({ length: count }, (_, index) => data.readBigUInt64LE((longs + index) * 8)).sort();
    return { hashes, theta: longs > 2 ? data.readBigUInt64LE(16) : MAX_THETA };
  }
}
