import { add64, high, multiply64, splitBigInt } from './word64.js';

/** Jump consistent hash by John Lamping and Eric Veach (arXiv:1406.2294). */
export function jumpConsistentHash(key: bigint, buckets: number): number {
  let low = splitBigInt(BigInt.asUintN(64, key));
  let upper = high;
  let bucket = -1;
  let next = 0;
  while (next < buckets) {
    bucket = next;
    low = multiply64(low, upper, 0x87b0b0fd, 0x27bb2ee6);
    low = add64(low, high, 1, 0);
    upper = high;
    next = Math.trunc((bucket + 1) * (0x8000_0000 / ((upper >>> 1) + 1)));
  }
  return bucket;
}

function oddParity(value: number): boolean {
  value ^= value >>> 16;
  value ^= value >>> 8;
  value ^= value >>> 4;
  return (0x6996 >>> (value & 15) & 1) !== 0;
}

/**
 * The consistent hash of ClickHouse's kostikConsistentHash, for up to 32,768 buckets.
 *
 * Between two powers of two, `half < buckets <= 2 * half`, one bit of the key tells whether it can leave the buckets
 * of `half`. Two groups of other key bits then pick the new bucket. When that bucket does not exist yet, the remaining
 * bits choose an existing bucket, so each new bucket takes an equal share from all older ones.
 */
export function kostikConsistentHash(key: bigint, buckets: number): number {
  const lower = splitBigInt(BigInt.asUintN(64, key));
  const upper = high;
  const first = lower & 0xffff;
  const second = lower >>> 16;
  while (buckets > 1) {
    const bits = 31 - Math.clz32(buckets - 1);
    const half = 1 << bits;
    if ((upper & half) !== 0) {
      const added = buckets - half;
      const candidate = (oddParity(upper & half * 2 - 1) ? second : first) & half - 1;
      if (candidate < added) return half + candidate;
      const count = half + candidate;
      const shares = count * (count + 1) / 2;
      const rest = (second >>> bits) * 2 ** (15 - bits) + (first >>> bits + 1);
      const share = ((upper >>> bits + 1) % shares * 2 ** (31 - 2 * bits) + rest) % shares;
      const other = Math.floor(share / half);
      if (other < added) return half + other;
    }
    buckets = half;
  }
  return 0;
}
