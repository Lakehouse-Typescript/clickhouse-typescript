import { isDynamicValue } from './types.js';

const NEGATIVE_ZERO = '\u0000-0';

function text(value: string): string { return `s${value.length}:${value}`; }

function structure(value: unknown): string {
  switch (typeof value) {
    case 'string': return text(value);
    case 'number': return `n${Object.is(value, -0) ? '-0' : value},`;
    case 'bigint': return `i${value},`;
    case 'boolean': return value ? 't' : 'f';
    case 'undefined': return 'u';
  }
  if (value === null) return 'N';
  if (value instanceof Uint8Array) return `b${text(Buffer.from(value.buffer, value.byteOffset, value.length).toString('latin1'))}`;
  if (Array.isArray(value)) return `[${value.map(structure).join('')}]`;
  if (isDynamicValue(value)) return `d${text(value.type)}${structure(value.value)}`;
  const entries = Object.entries(value as object).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([name, item]) => text(name) + structure(item)).join('')}}`;
}

/** A key for `Map` and `Set` that two values of one type share exactly when all their bits are the same. */
export function identityKey(value: unknown): unknown {
  if (typeof value === 'number') return Object.is(value, -0) ? NEGATIVE_ZERO : value;
  if (typeof value === 'string') return value.startsWith('\u0000') ? `\u0000${text(value)}` : value;
  return typeof value === 'object' && value !== null ? `\u0000${structure(value)}` : value;
}

/** The first of each group of equal values, in the order of the input. */
export function distinctValues<T>(values: Iterable<T>): T[] {
  const seen = new Set<unknown>();
  const result: T[] = [];
  for (const value of values) {
    const key = identityKey(value);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}
