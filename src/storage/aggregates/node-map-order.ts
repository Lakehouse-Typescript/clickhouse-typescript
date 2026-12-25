import { standardStringHash } from '../cityhash.js';
import { baseDataType, type DataType } from '../types.js';

/** `std::hash` of libc++ for the key types of the -Map combinator, or undefined for keys with another hash. */
function keyHash(type: DataType): ((key: unknown) => bigint) | undefined {
  const base = baseDataType(type);
  if (/^(?:U?Int(?:8|16|32|64)|Bool|Date(?:32|Time|Time64)?|Time(?:64)?|Enum(?:8|16)|IPv4)$/.test(base)) {
    return (key) => typeof key === 'string' ? 0n : BigInt.asUintN(64, BigInt(key as number | bigint | boolean));
  }
  if (base === 'Float64' || base === 'Float32') {
    const bytes = Buffer.alloc(8);
    return (key) => {
      if (key === 0) return 0n;
      bytes.fill(0);
      if (base === 'Float64') bytes.writeDoubleLE(key as number);
      else bytes.writeFloatLE(key as number);
      return bytes.readBigUInt64LE();
    };
  }
  if (base === 'String' || base.startsWith('FixedString')) return (key) => standardStringHash(Buffer.from(key as string | Uint8Array));
  return undefined;
}

function nextPrime(from: number): number {
  for (let candidate = from; ; candidate += 1) {
    let prime = candidate > 1;
    for (let divisor = 2; divisor * divisor <= candidate; divisor += 1) {
      if (candidate % divisor === 0) { prime = false; break; }
    }
    if (prime) return candidate;
  }
}

/**
 * Orders map entries like the iteration of libc++'s `std::unordered_map`, given their insertion order. ClickHouse writes
 * the states of the -Map combinator in that order. The table is one linked list, where every bucket is a contiguous run.
 */
export function nodeMapOrder<T>(entries: readonly T[], keyType: DataType, keyOf: (entry: T) => unknown): readonly T[] {
  const hashOf = entries.length < 2 ? undefined : keyHash(keyType);
  if (hashOf === undefined) return entries;
  // Node 0 is the list head. `before` maps a bucket to the node in front of its first entry.
  const hashes = [0n, ...entries.map((entry) => hashOf(keyOf(entry)))];
  const next = new Int32Array(entries.length + 1).fill(-1);
  let buckets = 0;
  let before = new Map<number, number>();
  const bucketOf = (node: number): number => Number(hashes[node]! % BigInt(buckets));
  const rehash = (count: number): void => {
    buckets = count;
    before = new Map();
    let previous = next[0]!;
    if (previous < 0) return;
    let run = bucketOf(previous);
    before.set(run, 0);
    for (let node = next[previous]!; node >= 0; node = next[previous]!) {
      const bucket = bucketOf(node);
      const start = before.get(bucket);
      if (bucket === run) previous = node;
      else if (start === undefined) {
        before.set(bucket, previous);
        previous = node;
        run = bucket;
      } else {
        next[previous] = next[node]!;
        next[node] = next[start]!;
        next[start] = node;
      }
    }
  };
  for (let node = 1; node <= entries.length; node += 1) {
    if (node > buckets) {
      const powerOfTwo = buckets > 2 && (buckets & (buckets - 1)) === 0;
      const wanted = Math.max(2 * buckets + (powerOfTwo ? 0 : 1), node);
      rehash(wanted === 1 ? 2 : (wanted & (wanted - 1)) === 0 ? wanted : nextPrime(wanted));
    }
    const bucket = bucketOf(node);
    const start = before.get(bucket);
    if (start === undefined) {
      next[node] = next[0]!;
      next[0] = node;
      before.set(bucket, 0);
      if (next[node]! >= 0) before.set(bucketOf(next[node]!), node);
    } else {
      next[node] = next[start]!;
      next[start] = node;
    }
  }
  const ordered: T[] = [];
  for (let node = next[0]!; node >= 0; node = next[node]!) ordered.push(entries[node - 1]!);
  return ordered;
}
