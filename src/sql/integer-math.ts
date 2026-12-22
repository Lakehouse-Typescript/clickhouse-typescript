import { combineCityHash64 } from '../storage/cityhash.js';

const wordSize = 1n << 64n;
const wordMask = wordSize - 1n;
const stateMask = (1n << 128n) - 1n;
const pcgMultiplier = (2549297995355413924n << 64n) | 4865540595714422341n;
const pcgIncrement = (6364136223846793005n << 64n) | 1442695040888963407n;

function modularPower(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  base %= modulus;
  while (exponent > 0n) {
    if ((exponent & 1n) !== 0n) result = result * base % modulus;
    exponent >>= 1n;
    base = base * base % modulus;
  }
  return result;
}

function isPrime(value: bigint): boolean {
  if (value < 2n) return false;
  for (const prime of [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n]) {
    if (value === prime) return true;
    if (value % prime === 0n) return false;
  }
  let odd = value - 1n;
  let shifts = 0;
  while ((odd & 1n) === 0n) {
    odd >>= 1n;
    shifts += 1;
  }
  for (const base of [2n, 325n, 9375n, 28178n, 450775n, 9780504n, 1795265022n]) {
    if (base % value === 0n) continue;
    let witness = modularPower(base, odd, value);
    if (witness === 1n || witness === value - 1n) continue;
    let passed = false;
    for (let index = 1; index < shifts; index += 1) {
      witness = witness * witness % value;
      if (witness === value - 1n) {
        passed = true;
        break;
      }
    }
    if (!passed) return false;
  }
  return true;
}

function primeWitnessGenerator(value: bigint, width: number): () => bigint {
  const words: bigint[] = [];
  for (let index = 0; index < width / 64; index += 1) {
    words.push(value & wordMask);
    value >>= 64n;
  }
  const first = combineCityHash64(words[0]!, words[1]!);
  const seed = width === 128 ? first : combineCityHash64(first, combineCityHash64(words[2]!, words[3]!));
  let state = ((seed + pcgIncrement) * pcgMultiplier + pcgIncrement) & stateMask;
  return () => {
    state = (state * pcgMultiplier + pcgIncrement) & stateMask;
    const rotation = state >> 122n;
    const word = ((state >> 64n) ^ state) & wordMask;
    return ((word >> rotation) | (word << ((-rotation) & 63n))) & wordMask;
  };
}

function uniformWitness(next: () => bigint, range: bigint): bigint {
  if (range === 0n) return 0n;
  if (range <= wordMask) {
    const bucket = wordSize / (range + 1n);
    for (;;) {
      const value = next() / bucket;
      if (value <= range) return value;
    }
  }
  const limit = (range + 1n) / wordSize;
  for (;;) {
    let value = 0n;
    let multiplier = 1n;
    while (multiplier <= limit) {
      value += next() * multiplier;
      if (multiplier * wordMask === range - multiplier + 1n) return value;
      multiplier *= wordSize;
    }
    value += uniformWitness(next, range / multiplier) * multiplier;
    if (value <= range) return value;
  }
}

function isProbablePrime(value: bigint, rounds: number, width: number): boolean {
  if (value <= wordMask) return isPrime(value);
  for (const prime of [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n, 41n, 43n, 47n,
    53n, 59n, 61n, 67n, 71n, 73n, 79n, 83n, 89n, 97n, 101n, 103n, 107n, 109n, 113n,
    127n, 131n, 137n, 139n, 149n, 151n, 157n, 163n, 167n, 173n, 179n, 181n, 191n,
    193n, 197n, 199n, 211n, 223n, 227n]) {
    if (value % prime === 0n) return false;
  }
  if (modularPower(228n, value - 1n, value) !== 1n) return false;
  let odd = value - 1n;
  let shifts = 0;
  while ((odd & 1n) === 0n) {
    odd >>= 1n;
    shifts += 1;
  }
  // ClickHouse seeds its witnesses from the integer's width and value.
  const next = primeWitnessGenerator(value, width);
  for (let round = 0; round < rounds; round += 1) {
    let witness = modularPower(uniformWitness(next, value - 4n) + 2n, odd, value);
    if (witness === 1n || witness === value - 1n) continue;
    let passed = false;
    for (let index = 1; index < shifts; index += 1) {
      witness = witness * witness % value;
      if (witness === value - 1n) {
        passed = true;
        break;
      }
    }
    if (!passed) return false;
  }
  return true;
}

export function integerMathValue(name: string, value: unknown, type: string, rounds: unknown = 25): number | bigint {
  if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean') {
    throw new Error(name + ' expects a numeric argument');
  }
  if (name === 'isprime') return Number(isPrime(BigInt(value)));
  if (name === 'isprobableprime') {
    return Number(isProbablePrime(BigInt(value), Number(rounds), type === 'UInt256' ? 256 : 128));
  }
  let exponent: bigint;
  if (typeof value === 'number' && (type === 'Float32' || type === 'Float64')) {
    if (Number.isNaN(value)) throw new Error(name + ' must not be called with nan');
    if (value < 0) return 0n;
    if (value >= (name === 'intexp2' ? 64 : 20)) return 0xffff_ffff_ffff_ffffn;
    exponent = BigInt(Math.trunc(value));
  } else {
    exponent = BigInt(value);
    if (name === 'intexp2') {
      if (exponent < 0n) return 0n;
      if (exponent >= 64n) return 0xffff_ffff_ffff_ffffn;
    } else {
      exponent = BigInt.asIntN(32, exponent);
    }
  }
  if (exponent < 0n) return 0n;
  if (exponent >= (name === 'intexp2' ? 64n : 20n)) return 0xffff_ffff_ffff_ffffn;
  return name === 'intexp2' ? 1n << exponent : 10n ** exponent;
}
