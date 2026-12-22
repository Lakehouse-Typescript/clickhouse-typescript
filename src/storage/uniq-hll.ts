import { intHash32 } from './cityhash.js';

const BUCKETS = 4096;
const RANK_BYTES = 2560;
const RANK_COUNTS = 22;
export const HLL12_LARGE_BYTES = 1 + RANK_BYTES + RANK_COUNTS * 4 + 2;

export interface UniqHllState extends Record<string, unknown> {
  keys: Map<string, Buffer>;
  ranks?: Uint8Array;
}

export function emptyUniqHll(): UniqHllState {
  return { keys: new Map() };
}

function insertRank(ranks: Uint8Array, key: Buffer, trivial: boolean): void {
  let word = 0n;
  for (let i = Math.min(key.length, 8) - 1; i >= 0; i--) word = (word << 8n) | BigInt(key[i]!);
  const hash = trivial ? Number(word & 0xffff_ffffn) : intHash32(word);
  const bucket = hash & (BUCKETS - 1);
  const tail = hash >>> 12;
  const rank = tail === 0 ? 21 : Math.clz32((tail & -tail) >>> 0) === 32
    ? 21 : 1 + (31 - Math.clz32((tail & -tail) >>> 0));
  if (rank > ranks[bucket]!) ranks[bucket] = rank;
}

function promote(state: UniqHllState, trivial: boolean): Uint8Array {
  if (state.ranks !== undefined) return state.ranks;
  const ranks = new Uint8Array(BUCKETS);
  for (const key of state.keys.values()) insertRank(ranks, key, trivial);
  state.keys.clear();
  state.ranks = ranks;
  return ranks;
}

export function insertUniqHll(state: UniqHllState, key: Buffer, trivial: boolean): void {
  if (state.ranks !== undefined) { insertRank(state.ranks, key, trivial); return; }
  const id = key.toString('hex');
  if (state.keys.has(id)) return;
  if (state.keys.size < 16) state.keys.set(id, Buffer.from(key));
  else insertRank(promote(state, trivial), key, trivial);
}

export function mergeUniqHll(left: UniqHllState, right: UniqHllState, trivial: boolean): UniqHllState {
  const result: UniqHllState = { keys: new Map(left.keys),
    ...(left.ranks === undefined ? {} : { ranks: Uint8Array.from(left.ranks) }) };
  if (right.ranks === undefined) {
    for (const key of right.keys.values()) insertUniqHll(result, key, trivial);
  } else {
    const ranks = promote(result, trivial);
    for (let i = 0; i < BUCKETS; i++) if (right.ranks[i]! > ranks[i]!) ranks[i] = right.ranks[i]!;
  }
  return result;
}

export function uniqHllSize(state: UniqHllState): bigint {
  if (state.ranks === undefined) return BigInt(state.keys.size);
  let denominator = 0, zeros = 0;
  for (const rank of state.ranks) {
    denominator += 2 ** -rank;
    if (rank === 0) zeros++;
  }
  const raw = (0.7213 / (1 + 1.079 / BUCKETS)) * BUCKETS * BUCKETS / denominator;
  const estimate = raw <= 2.5 * BUCKETS && zeros !== 0 ? BUCKETS * (Math.log(BUCKETS) - Math.log(zeros)) : raw;
  return BigInt(Math.floor(estimate + 0.5));
}

export function encodeUniqHll(state: UniqHllState): Buffer {
  if (state.ranks === undefined) return Buffer.concat([Buffer.from([0, state.keys.size]), ...state.keys.values()]);
  const out = Buffer.alloc(HLL12_LARGE_BYTES);
  out[0] = 1;
  const counts = new Uint32Array(RANK_COUNTS);
  for (let i = 0; i < BUCKETS; i++) {
    const rank = state.ranks[i]!;
    if (rank >= RANK_COUNTS) throw new Error('Invalid HLL rank');
    counts[rank] = counts[rank]! + 1;
    const bit = i * 5, offset = 1 + (bit >>> 3), shift = bit & 7;
    const word = out.readUInt16LE(offset) | (rank << shift);
    out.writeUInt16LE(word, offset);
  }
  for (let i = 0; i < RANK_COUNTS; i++) out.writeUInt32LE(counts[i]!, 1 + RANK_BYTES + i * 4);
  out.writeUInt16LE(counts[0]!, HLL12_LARGE_BYTES - 2);
  return out;
}

export function decodeUniqHll(bytes: Buffer, offset: number, keyWidth: number): { state: UniqHllState; length: number } {
  if (offset < 0 || offset >= bytes.length) throw new Error('Incomplete HLL state');
  const flag = bytes[offset];
  if (flag === 0) {
    const count = bytes[offset + 1];
    if (count === undefined || count > 16 || offset + 2 + count * keyWidth > bytes.length) throw new Error('Invalid HLL small state');
    const state = emptyUniqHll();
    for (let i = 0; i < count; i++) {
      const key = Buffer.from(bytes.subarray(offset + 2 + i * keyWidth, offset + 2 + (i + 1) * keyWidth));
      state.keys.set(key.toString('hex'), key);
    }
    return { state, length: 2 + count * keyWidth };
  }
  if (flag !== 1 || offset + HLL12_LARGE_BYTES > bytes.length) throw new Error('Invalid HLL large state');
  const ranks = new Uint8Array(BUCKETS);
  for (let i = 0; i < BUCKETS; i++) {
    const bit = i * 5, byte = offset + 1 + (bit >>> 3);
    ranks[i] = (bytes.readUInt16LE(byte) >>> (bit & 7)) & 31;
    if (ranks[i]! >= RANK_COUNTS) throw new Error('Invalid HLL rank');
  }
  return { state: { keys: new Map(), ranks }, length: HLL12_LARGE_BYTES };
}
