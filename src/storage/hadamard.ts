import { ClickHouseError } from '../error-definitions.js';
import { roundBFloat16 } from './bfloat16.js';
import { exactSineCosine } from './exact-math.js';

// A randomized Hadamard transform: random signs, an orthogonal matrix with a fast product, and a common scale.
// A vector of length m * 2^k uses a small matrix of order m for each block, and Hadamard butterflies across the blocks.

const LARGEST_SMALL_ORDER = 64;
const MASK = (1n << 64n) - 1n;

type Vector = Float32Array | Float64Array;

/** The output function of splitmix64 (Sebastiano Vigna, public domain). */
function mix(state: bigint): bigint {
  let value = state & MASK;
  value = (value ^ value >> 30n) * 0xbf58476d1ce4e5b9n & MASK;
  value = (value ^ value >> 27n) * 0x94d049bb133111ebn & MASK;
  return value ^ value >> 31n;
}

/** Keeps the signs of the longest vector so far. */
function signSource(seed: bigint): (length: number) => Int8Array {
  let signs = new Int8Array(0);
  let state = seed;
  return (length) => {
    if (signs.length >= length) return signs;
    const start = signs.length;
    const longer = new Int8Array(length);
    longer.set(signs);
    for (let index = start; index < length; index += 1) {
      state = state + 0x9e3779b97f4a7c15n & MASK;
      longer[index] = mix(state) >> 63n === 0n ? 1 : -1;
    }
    signs = longer;
    return signs;
  };
}

/**
 * The Hartley matrix: orthogonal for every order. ClickHouse computes sine and cosine together, with an error in the last
 * digit for about one of a thousand elements. Those elements differ here.
 */
function hartleyMatrix(order: number): Float64Array {
  const matrix = new Float64Array(order * order);
  for (let row = 0; row < order; row += 1) {
    for (let column = 0; column < order; column += 1) {
      const [sine, cosine] = exactSineCosine(2 * Math.PI * row * column / order);
      matrix[row * order + column] = sine + cosine;
    }
  }
  return matrix;
}

/** Paley's construction of a Hadamard matrix of order p + 1 for a prime p with p % 4 = 3. */
function paleyMatrix(order: number): Float64Array {
  const prime = order - 1;
  const residues = new Set(Array.from({ length: prime - 1 }, (_, index) => (index + 1) ** 2 % prime));
  const matrix = new Float64Array(order * order).fill(1);
  for (let row = 1; row < order; row += 1) {
    matrix[row * order] = -1;
    for (let column = 1; column < order; column += 1) {
      if (residues.has((column - row + prime) % prime)) matrix[row * order + column] = -1;
    }
  }
  return matrix;
}

const matrices = new Map<number, Float64Array>();

function smallMatrix(order: number): Float64Array {
  let matrix = matrices.get(order);
  if (matrix === undefined) {
    matrix = order % 2 === 0 ? paleyMatrix(order) : hartleyMatrix(order);
    matrices.set(order, matrix);
  }
  return matrix;
}

/** The order of the small matrix for a length. An even order means that the whole transform has only signs. */
function smallOrder(length: number): number {
  let odd = length;
  while (odd % 2 === 0) odd /= 2;
  return (odd === 3 || odd === 5) && length % (odd * 4) === 0 ? odd * 4 : odd;
}

/** Each step rounds to the element type of the vector. */
function multiplyBlocks(vector: Vector, matrix: Vector, order: number): void {
  const single = vector instanceof Float32Array;
  const block = new Float64Array(order);
  for (let start = 0; start < vector.length; start += order) {
    for (let index = 0; index < order; index += 1) block[index] = vector[start + index]!;
    for (let row = 0; row < order; row += 1) {
      let sum = 0;
      const offset = row * order;
      if (single) {
        for (let column = 0; column < order; column += 1) {
          sum = Math.fround(sum + Math.fround(matrix[offset + column]! * block[column]!));
        }
      } else for (let column = 0; column < order; column += 1) sum += matrix[offset + column]! * block[column]!;
      vector[start + row] = sum;
    }
  }
}

function applyButterflies(vector: Vector, order: number): void {
  for (let half = order; half < vector.length; half *= 2) {
    for (let start = 0; start < vector.length; start += half * 2) {
      for (let index = start; index < start + half; index += 1) {
        const first = vector[index]!;
        const second = vector[index + half]!;
        vector[index] = first + second;
        vector[index + half] = first - second;
      }
    }
  }
}

/** Creates the transform for vectors of an element type. BFloat16 vectors compute in Float32. `name` is for messages. */
export function hadamardTransform(
  name: string, seed: bigint, dimensions: number | undefined, elementType: string,
): (values: readonly number[]) => number[] {
  const signsFor = signSource(seed);
  const single = elementType !== 'Float64';
  return (values) => {
    if (values.length === 0) return [];
    let length = values.length;
    let order = smallOrder(length);
    const supported = order <= LARGEST_SMALL_ORDER;
    if (!supported && dimensions === undefined) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Function ${name} cannot transform a vector of length ${length} without ` +
        `zero-padding: its largest odd factor exceeds the maximum supported small-factor order ${LARGEST_SMALL_ORDER}. Supported ` +
        `lengths are a power of two, or 2^k * m with an odd m in [1, ${LARGEST_SMALL_ORDER}]. Pass a smaller output_dims to request a ` +
        'truncated (subsampled) projection of an arbitrary length instead');
    }
    // Leading coordinates of a Hartley block are not a fair sample, so a truncated result needs a pure Hadamard matrix.
    if (dimensions !== undefined && order > 1 && order % 2 === 1 && (!supported || dimensions < length)) {
      length = 2 ** Math.ceil(Math.log2(length));
      order = 1;
    }
    if (dimensions !== undefined && dimensions > length) {
      throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
        `output_dims (${dimensions}) of function ${name} exceeds the transform length ${length}`);
    }
    const signs = signsFor(values.length);
    const vector = single ? new Float32Array(length) : new Float64Array(length);
    for (let index = 0; index < values.length; index += 1) vector[index] = values[index]! * signs[index]!;
    if (order > 1) multiplyBlocks(vector, single ? new Float32Array(smallMatrix(order)) : smallMatrix(order), order);
    applyButterflies(vector, order);
    const count = dimensions ?? length;
    const scale = single ? Math.fround(1 / Math.sqrt(count)) : 1 / Math.sqrt(count);
    const result = Array.from(vector.subarray(0, count), (value) => single ? Math.fround(value * scale) : value * scale);
    return elementType === 'BFloat16' ? result.map(roundBFloat16) : result;
  };
}
