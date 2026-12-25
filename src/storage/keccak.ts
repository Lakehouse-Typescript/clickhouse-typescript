// Keccak with the original padding, as Ethereum uses it. Written from the public specification.
const ROUNDS = 24;
/** Round constants as pairs of a low and a high word. */
const roundConstants = new Int32Array(ROUNDS * 2);
const rotations = new Uint8Array(25);
const targets = new Uint8Array(25);

{
  let register = 1;
  for (let round = 0; round < ROUNDS; round += 1) {
    for (let bit = 0; bit < 7; bit += 1) {
      const position = (1 << bit) - 1;
      if ((register & 1) !== 0) roundConstants[round * 2 + (position >> 5)]! ^= 1 << (position & 31);
      register = register << 1 ^ (register >> 7) * 0x171;
    }
  }
  let x = 1;
  let y = 0;
  for (let step = 0; step < 24; step += 1) {
    rotations[x + 5 * y] = (step + 1) * (step + 2) / 2 % 64;
    [x, y] = [y, (2 * x + 3 * y) % 5];
  }
  for (let column = 0; column < 5; column += 1) {
    for (let row = 0; row < 5; row += 1) targets[column + 5 * row] = row + 5 * ((2 * column + 3 * row) % 5);
  }
}

const parity = new Int32Array(10);
const moved = new Int32Array(50);

function permute(state: Int32Array): void {
  for (let round = 0; round < ROUNDS; round += 1) {
    for (let word = 0; word < 10; word += 1) {
      parity[word] = state[word]! ^ state[word + 10]! ^ state[word + 20]! ^ state[word + 30]! ^ state[word + 40]!;
    }
    for (let column = 0; column < 5; column += 1) {
      const left = (column + 4) % 5 * 2;
      const right = (column + 1) % 5 * 2;
      const low = parity[left]! ^ (parity[right]! << 1 | parity[right + 1]! >>> 31);
      const high = parity[left + 1]! ^ (parity[right + 1]! << 1 | parity[right]! >>> 31);
      for (let word = column * 2; word < 50; word += 10) {
        state[word]! ^= low;
        state[word + 1]! ^= high;
      }
    }
    for (let lane = 0; lane < 25; lane += 1) {
      const bits = rotations[lane]!;
      const swap = bits >> 5;
      const low = state[lane * 2 + swap]!;
      const high = state[lane * 2 + 1 - swap]!;
      const shift = bits & 31;
      const target = targets[lane]! * 2;
      moved[target] = shift === 0 ? low : low << shift | high >>> 32 - shift;
      moved[target + 1] = shift === 0 ? high : high << shift | low >>> 32 - shift;
    }
    for (let row = 0; row < 50; row += 10) {
      for (let word = 0; word < 10; word += 1) {
        state[row + word] = moved[row + word]! ^ ~moved[row + (word + 2) % 10]! & moved[row + (word + 4) % 10]!;
      }
    }
    state[0]! ^= roundConstants[round * 2]!;
    state[1]! ^= roundConstants[round * 2 + 1]!;
  }
}

export function keccak256(data: Uint8Array): Buffer {
  return keccak(data, 32);
}

/** Bytes that one permutation absorbs for a digest of the given size. */
export function keccakRate(size: number): number {
  return 200 - 2 * size;
}

export function keccak(data: Uint8Array, size: number): Buffer {
  const rate = keccakRate(size);
  const state = new Int32Array(50);
  const absorb = (block: Uint8Array, offset: number): void => {
    for (let index = 0; index < rate; index += 1) state[index >> 2]! ^= block[offset + index]! << (index & 3) * 8;
    permute(state);
  };
  let offset = 0;
  for (; offset <= data.length - rate; offset += rate) absorb(data, offset);
  const last = new Uint8Array(rate);
  last.set(data.subarray(offset));
  last[data.length - offset]! ^= 1;
  last[rate - 1]! ^= 0x80;
  absorb(last, 0);
  const result = Buffer.allocUnsafe(size);
  for (let word = 0; word < size / 4; word += 1) result.writeInt32LE(state[word]!, word * 4);
  return result;
}
