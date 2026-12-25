import { cityHash64 } from './cityhash.js';

/** Smallest prime that is at least `value`, for the bucket counts of a hash table. */
function nextPrime(value: number): number {
  for (let candidate = value; ; candidate += 1) {
    let prime = candidate > 1;
    for (let divisor = 2; prime && divisor * divisor <= candidate; divisor += 1) prime = candidate % divisor !== 0;
    if (prime) return candidate;
  }
}

interface Node {
  readonly key: string;
  readonly hash: bigint;
  next: Node | undefined;
}

/**
 * The order in which the C++ class `std::unordered_map<std::string, …>` of libc++ visits keys after they are added one by one.
 * Some ClickHouse functions print names in this order. The class keeps all nodes in one list and each bucket points at the
 * node before its first one. This follows the algorithm of the LLVM project (Apache License 2.0 with LLVM Exceptions).
 */
export function unorderedMapOrder(keys: Iterable<string>): string[] {
  const head: { next: Node | undefined } = { next: undefined };
  let buckets: (typeof head | undefined)[] = [];
  let size = 0;
  const bucketOf = (node: Node): number => Number(node.hash % BigInt(buckets.length));

  const resize = (count: number): void => {
    buckets = new Array<typeof head | undefined>(count).fill(undefined);
    let previous: typeof head = head;
    let previousBucket = -1;
    for (let node = head.next; node !== undefined; node = previous.next) {
      const bucket = bucketOf(node);
      const start = buckets[bucket];
      if (bucket === previousBucket) {
        previous = node;
      } else if (start === undefined) {
        buckets[bucket] = previous;
        previous = node;
        previousBucket = bucket;
      } else {
        previous.next = node.next;
        node.next = start.next;
        start.next = node;
      }
    }
  };

  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const node: Node = { key, hash: cityHash64(Buffer.from(key)), next: undefined };
    if (size + 1 > buckets.length) {
      const count = buckets.length;
      const powerOfTwo = count > 2 && (count & count - 1) === 0;
      const wanted = Math.max(2 * count + (powerOfTwo ? 0 : 1), size + 1);
      resize(wanted === 1 ? 2 : (wanted & wanted - 1) === 0 ? wanted : nextPrime(wanted));
    }
    const bucket = bucketOf(node);
    const start = buckets[bucket];
    if (start === undefined) {
      node.next = head.next;
      head.next = node;
      buckets[bucket] = head;
      if (node.next !== undefined) buckets[bucketOf(node.next)] = node;
    } else {
      node.next = start.next;
      start.next = node;
    }
    size += 1;
  }
  const order: string[] = [];
  for (let node = head.next; node !== undefined; node = node.next) order.push(node.key);
  return order;
}
