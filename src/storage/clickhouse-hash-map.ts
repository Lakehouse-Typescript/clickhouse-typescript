import { crc32cByte } from './crc32c.js';

interface Cell<T> {
  readonly key: string;
  readonly hash: number;
  readonly value: T;
}

function hashKey(key: string): number {
  const bytes = Buffer.from(key, 'hex');
  let hash = 0xffff_ffff;
  for (const byte of bytes) hash = crc32cByte(hash, byte);
  for (let i = bytes.length; i < 8; i++) hash = crc32cByte(hash, 0);
  return hash;
}

// ClickHouse hash maps visit the zero key first, then their linear-probing slots.
export function clickHouseHashMapValues<T>(
  entries: Iterable<readonly [string, T]>,
  options?: { readonly trivialHash?: boolean; readonly initialCapacity?: number;
    readonly hash?: (key: string) => number; readonly isZero?: (key: string) => boolean },
): T[] {
  const slots = new Map<number, Cell<T>>();
  let capacity = options?.initialCapacity ?? 16, size = 0, zero: Cell<T> | undefined;
  const place = (cell: Cell<T>): number => {
    let index = cell.hash & (capacity - 1);
    while (slots.has(index) && slots.get(index)!.key !== cell.key) index = (index + 1) & (capacity - 1);
    return index;
  };
  const relocate = (index: number): void => {
    const cell = slots.get(index);
    if (cell === undefined || index === (cell.hash & (capacity - 1))) return;
    const target = place(cell);
    if (slots.has(target)) return;
    slots.set(target, cell);
    slots.delete(index);
  };
  for (const [key, value] of entries) {
    const cell = { key, value, hash: options?.hash !== undefined ? options.hash(key) :
      options?.trivialHash ? Number.parseInt(key, 16) : hashKey(key) };
    if (options?.isZero !== undefined ? options.isZero(key) : /^0+$/.test(key)) {
      if (zero === undefined) { zero = cell; size++; }
      continue;
    }
    const index = place(cell);
    if (slots.has(index)) continue;
    slots.set(index, cell);
    size++;
    if (size <= capacity / 2) continue;
    const previous = capacity;
    capacity *= capacity < 2 ** 23 ? 4 : 2;
    const indices = [...slots.keys()].filter((slot) => slot < previous).sort((a, b) => a - b);
    for (const slot of indices) relocate(slot);
    for (let slot = previous; slots.has(slot); slot++) relocate(slot);
  }
  const result: T[] = [];
  if (zero !== undefined) result.push(zero.value);
  for (const index of [...slots.keys()].sort((a, b) => a - b)) result.push(slots.get(index)!.value);
  return result;
}
