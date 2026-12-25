const MASK_64 = (1n << 64n) - 1n;
const MASK_128 = (1n << 128n) - 1n;
const GOLDEN_GAMMA = 0x9e37_79b9_7f4a_7c15n;
const PCG_MULTIPLIER = 0x2360_ed05_1fc6_5da4_4385_df64_9fcc_f645n;
const PCG_INCREMENT = 0x5851_f42d_4c95_7f2d_1405_7b7e_f767_814fn;

/** SplitMix64 (Sebastiano Vigna, public domain): the first output for a seed. */
export function mixSeed(seed: bigint): bigint {
  let value = seed + GOLDEN_GAMMA & MASK_64;
  value = (value ^ value >> 30n) * 0xbf58_476d_1ce4_e5b9n & MASK_64;
  value = (value ^ value >> 27n) * 0x94d0_49bb_1331_11ebn & MASK_64;
  return value ^ value >> 31n;
}

/** `pcg64` of the PCG library (Melissa O'Neill, Apache-2.0). */
class Pcg64 {
  private state: bigint;

  constructor(seed: bigint) { this.state = (seed + PCG_INCREMENT) * PCG_MULTIPLIER + PCG_INCREMENT & MASK_128; }

  next(): bigint {
    const state = this.state * PCG_MULTIPLIER + PCG_INCREMENT & MASK_128;
    this.state = state;
    const mixed = state >> 64n ^ state & MASK_64;
    const rotation = state >> 122n;
    return (mixed >> rotation | mixed << 64n - rotation) & MASK_64;
  }

  below(limit: number): number { return Number(this.next() % BigInt(limit)); }

  /** A number from 0 to 1. */
  fraction(): number { return Number(this.next()) / 2 ** 64; }
}

export interface KMeansOptions {
  readonly clusters: number;
  readonly branching: number;
  readonly iterations: number;
  readonly seed: bigint;
  readonly cosine: boolean;
}

const float = Math.fround;

export function normalize(vector: Float32Array): Float32Array {
  let square = 0;
  for (const value of vector) square += value * value;
  if (square === 0) return vector;
  const inverse = float(1 / Math.sqrt(square));
  return vector.map((value) => value * inverse);
}

function squaredDistance(left: Float32Array, right: Float32Array): number {
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) {
    const difference = float(left[index]! - right[index]!);
    sum = float(sum + float(difference * difference));
  }
  return sum;
}

function dotProduct(left: Float32Array, right: Float32Array): number {
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) sum = float(sum + float(left[index]! * right[index]!));
  return sum;
}

/** The start centers of k-means++: each next row is chosen with a probability that grows with its distance to the centers so far. */
function startCenters(points: readonly Float32Array[], clusters: number, random: Pcg64): Float32Array[] {
  const centers = [points[random.below(points.length)]!];
  const distances = new Float64Array(points.length).fill(Infinity);
  while (centers.length < clusters) {
    const last = centers.at(-1)!;
    let total = 0;
    for (let index = 0; index < points.length; index += 1) {
      const distance = squaredDistance(points[index]!, last);
      if (distance < distances[index]!) distances[index] = distance;
      total += distances[index]!;
    }
    let picked = points.length - 1;
    if (total > 0) {
      let left = random.fraction() * total;
      for (let index = 0; index < points.length; index += 1) {
        left -= distances[index]!;
        if (left < 0) {
          picked = index;
          break;
        }
      }
    } else {
      picked = random.below(points.length);
    }
    centers.push(points[picked]!);
  }
  return centers;
}

function assignPoints(points: readonly Float32Array[], centers: readonly Float32Array[], cosine: boolean, clusterOf: Int32Array): boolean {
  // The squared distance is |p|² - 2pc + |c|², and |p|² is the same for all centers. This form decides near ties like ClickHouse.
  const norms = centers.map((center) => cosine ? 0 : float(center.reduce((sum, value) => sum + value * value, 0)));
  let changed = false;
  for (let index = 0; index < points.length; index += 1) {
    let nearest = 0;
    let smallest = Infinity;
    for (let cluster = 0; cluster < centers.length; cluster += 1) {
      const distance = float(norms[cluster]! - 2 * dotProduct(points[index]!, centers[cluster]!));
      if (distance < smallest) {
        smallest = distance;
        nearest = cluster;
      }
    }
    if (clusterOf[index] !== nearest) {
      clusterOf[index] = nearest;
      changed = true;
    }
  }
  return changed;
}

/** Lloyd's algorithm. An empty cluster starts again from a random row. */
function trainCenters(points: readonly Float32Array[], clusters: number, options: KMeansOptions, random: Pcg64): Float32Array[] {
  const finish = options.cosine ? normalize : (center: Float32Array): Float32Array => center;
  const centers = startCenters(points, clusters, random).map(finish);
  const size = points[0]!.length;
  const clusterOf = new Int32Array(points.length).fill(-1);
  for (let iteration = 0; iteration < options.iterations; iteration += 1) {
    const changed = assignPoints(points, centers, options.cosine, clusterOf);
    const sums = new Float64Array(clusters * size);
    const counts = new Uint32Array(clusters);
    for (let index = 0; index < points.length; index += 1) {
      const cluster = clusterOf[index]!;
      const point = points[index]!;
      counts[cluster]! += 1;
      for (let axis = 0; axis < size; axis += 1) sums[cluster * size + axis]! += point[axis]!;
    }
    for (let cluster = 0; cluster < clusters; cluster += 1) {
      const count = counts[cluster]!;
      centers[cluster] = finish(count === 0 ? points[random.below(points.length)]!
        : Float32Array.from({ length: size }, (_, axis) => sums[cluster * size + axis]! / count));
    }
    if (!changed) break;
  }
  return centers;
}

/** Shares `clusters` among groups in proportion to their size, with at least one for each and at most one per row. */
function shareClusters(sizes: readonly number[], clusters: number): number[] {
  const filled = sizes.flatMap((size, index) => size > 0 ? [index] : []);
  const rows = sizes.reduce((sum, size) => sum + size, 0);
  const spare = clusters - filled.length;
  const shares = sizes.map(() => 0);
  let left = spare;
  const fractions = filled.map((index) => {
    const exact = spare * sizes[index]! / rows;
    const extra = Math.min(Math.floor(exact), sizes[index]! - 1);
    shares[index] = 1 + extra;
    left -= extra;
    return { index, fraction: exact - Math.floor(exact) };
  }).sort((one, other) => other.fraction - one.fraction);
  while (left > 0) {
    for (const { index } of fractions) {
      if (left === 0 || shares[index]! >= sizes[index]!) continue;
      shares[index]! += 1;
      left -= 1;
    }
  }
  return shares;
}

/** Trains `clusters` centers. A node that needs more than `branching` centers is split first, breadth first. */
export function hierarchicalKMeans(rows: readonly Float32Array[], options: KMeansOptions): Float32Array[] {
  const centers: Float32Array[] = [];
  const nodes = [{ points: rows, clusters: options.clusters, seed: mixSeed(options.seed) }];
  for (const { points, clusters, seed } of nodes) {
    if (points.length <= clusters) {
      centers.push(...points);
      continue;
    }
    const random = new Pcg64(seed);
    if (clusters <= options.branching) {
      centers.push(...trainCenters(points, clusters, options, random));
      continue;
    }
    const split = trainCenters(points, options.branching, options, random);
    const clusterOf = new Int32Array(points.length);
    assignPoints(points, split, options.cosine, clusterOf);
    const parts = split.map((): Float32Array[] => []);
    points.forEach((point, index) => { parts[clusterOf[index]!]!.push(point); });
    if (parts.filter((part) => part.length > 0).length === 1) {
      centers.push(...trainCenters(points, clusters, options, random));
      continue;
    }
    shareClusters(parts.map((part) => part.length), clusters).forEach((share, index) => {
      if (share === 1) centers.push(split[index]!);
      else if (share > 1) {
        nodes.push({ points: parts[index]!, clusters: share, seed: mixSeed(seed + BigInt(index) * GOLDEN_GAMMA & MASK_64) });
      }
    });
  }
  return options.cosine ? centers.map(normalize) : centers;
}
