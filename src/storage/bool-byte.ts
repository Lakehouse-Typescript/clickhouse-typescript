export function encodeBoolByte(value: unknown): number {
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255) return value;
  throw new Error(`Invalid Bool value ${String(value)}`);
}

export function decodeBoolByte(value: number): boolean | number {
  return value <= 1 ? value === 1 : value;
}
