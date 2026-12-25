/** A part of a partition, as far as the choice of a merge depends on it. */
export interface MergeCandidate {
  readonly name: string;
  readonly rows: number;
  readonly bytes: number;
}

export interface MergeLimits {
  /** So many small parts are merged at once. */
  readonly parts: number;
  /** Bytes that the rows of a merge may use in memory. */
  readonly memory: number;
  readonly columns: number;
}

/** Every part costs as much as this many bytes, so that many tiny parts are worth a merge. */
const PART_COST = 2 ** 20;
const MAX_MERGED_PARTS = 100;
/** Parts may differ a little and still count as parts of the same size. */
const SIMILARITY = 0.9;
/** With this many times more parts than a merge needs, parts of different sizes are merged, too. */
const CROWDED = 10;
/** Bytes that a row and each of its values use in memory besides their data. */
const ROW_COST = 64;
const VALUE_COST = 24;
/** Stored data is compressed. */
const EXPANSION = 4;

function memoryOf(part: MergeCandidate, columns: number): number {
  return part.rows * (ROW_COST + columns * VALUE_COST) + part.bytes * EXPANSION;
}

/**
 * Chooses neighbouring parts of one partition, like the simple merge selector of ClickHouse. A merge is only useful when its
 * parts are of a similar size: otherwise the largest part would be written again and again for a few new rows.
 */
export function selectMerge(partitions: readonly (readonly MergeCandidate[])[], limits: MergeLimits): readonly string[] {
  let best: readonly MergeCandidate[] = [];
  let bestScore = Infinity;
  for (const parts of partitions) {
    if (parts.length < 2) continue;
    const crowd = Math.min(1, Math.max(0, parts.length / limits.parts - 1) / CROWDED);
    const base = limits.parts - (limits.parts - 2) * crowd;
    for (let start = 0; start < parts.length - 1; start += 1) {
      let bytes = 0;
      let largest = 0;
      let memory = 0;
      for (let end = start; end < Math.min(parts.length, start + MAX_MERGED_PARTS); end += 1) {
        const part = parts[end]!;
        bytes += part.bytes;
        largest = Math.max(largest, part.bytes);
        memory += memoryOf(part, limits.columns);
        if (memory > limits.memory) break;
        const count = end - start + 1;
        const cost = bytes + count * PART_COST;
        if (count < 2 || cost < SIMILARITY * base * (largest + PART_COST)) continue;
        const score = cost / (count - 1.9);
        if (score >= bestScore) continue;
        bestScore = score;
        best = parts.slice(start, end + 1);
      }
    }
  }
  return best.map((part) => part.name);
}
