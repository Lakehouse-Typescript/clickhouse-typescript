import type { ColumnValue } from './types.js';

// Join keys are compared as values, including the bytes of String columns.
export function joinTableValueKey(values: readonly ColumnValue[]): string | undefined {
  if (values.some((value) => value === null)) return undefined;
  return setTableValueKey(values);
}

export function setTableValueKey(values: readonly ColumnValue[]): string {
  return JSON.stringify(values.map(encodeJoinValue));
}

function encodeJoinValue(value: ColumnValue): unknown {
  if (value === null) return ['null'];
  if (typeof value === 'string') return ['bytes', Buffer.from(value, 'utf8').toString('hex')];
  if (value instanceof Uint8Array) return ['bytes', Buffer.from(value).toString('hex')];
  if (typeof value === 'bigint') return ['integer', value.toString()];
  if (typeof value === 'number') return ['number', Number.isFinite(value) ? value : String(value)];
  if (typeof value === 'boolean') return ['boolean', value];
  if (Array.isArray(value)) return ['array', value.map(encodeJoinValue)];
  const object = value as Readonly<Record<string, ColumnValue>>;
  return ['object', Object.keys(object).sort().map((key) => [key, encodeJoinValue(object[key]!)])];
}
