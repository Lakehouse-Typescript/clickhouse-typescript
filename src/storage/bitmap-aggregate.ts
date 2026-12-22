import {
  addBitmap, applyBitmap, bitmapCardinality, bitmapIntegerLayout, bitmapStateLength, decodeBitmap, emptyBitmap, encodeBitmap,
  type BitmapIntegerLayout, type BitmapState,
} from './bitmap.js';

export type BitmapAggregateOperation = 'build' | 'and' | 'or' | 'xor';

export interface BitmapAggregateState extends Record<string, unknown> {
  bitmap: BitmapState;
  initialized: boolean;
  hasValue: boolean;
}

export function bitmapAggregateOperation(name: string): BitmapAggregateOperation | undefined {
  switch (name) {
    case 'groupbitmap': return 'build';
    case 'groupbitmapand': return 'and';
    case 'groupbitmapor': return 'or';
    case 'groupbitmapxor': return 'xor';
    default: return undefined;
  }
}

export function emptyBitmapAggregate(layout: BitmapIntegerLayout): BitmapAggregateState {
  return { bitmap: emptyBitmap(layout), initialized: false, hasValue: false };
}

export function addBitmapAggregate(state: BitmapAggregateState, value: unknown, operation: BitmapAggregateOperation): void {
  if (value == null) return;
  if (operation === 'build') addBitmap(state.bitmap, value as number | bigint | boolean);
  else {
    if (!(value instanceof Uint8Array)) throw new Error('Expected a groupBitmap state');
    const bitmap = decodeBitmap(value, 0, state.bitmap.layout);
    state.bitmap = state.initialized ? applyBitmap(state.bitmap, bitmap, operation) : bitmap;
    state.initialized = true;
  }
  state.hasValue = true;
}

export function mergeBitmapAggregate(
  left: BitmapAggregateState, right: BitmapAggregateState, operation: BitmapAggregateOperation,
): BitmapAggregateState {
  if (operation !== 'build' && !right.initialized) return { ...left };
  if (operation !== 'build' && !left.initialized) return { ...right };
  return { bitmap: applyBitmap(left.bitmap, right.bitmap, operation === 'build' ? 'or' : operation),
    initialized: operation !== 'build', hasValue: left.hasValue || right.hasValue };
}

export function bitmapAggregateValue(state: BitmapAggregateState): number | bigint {
  const count = bitmapCardinality(state.bitmap);
  const { width, signed } = state.bitmap.layout;
  const result = signed ? BigInt.asIntN(width * 8, count) : BigInt.asUintN(width * 8, count);
  return width === 8 ? result : Number(result);
}

export function encodeBitmapAggregate(
  state: BitmapAggregateState, operation: BitmapAggregateOperation, version: 0 | 1 | undefined,
): Buffer {
  const bitmap = encodeBitmap(state.bitmap);
  return operation === 'build' || version === 0 ? bitmap : Buffer.concat([Buffer.from(state.initialized ? '1' : '0'), bitmap]);
}

export function bitmapAggregateStateLength(
  data: Uint8Array, offset: number, layout: BitmapIntegerLayout, initialized: boolean,
): number {
  if (initialized && data[offset] !== 48 && data[offset] !== 49) throw new Error('Invalid groupBitmap state flag');
  return (initialized ? 1 : 0) + bitmapStateLength(data, offset + (initialized ? 1 : 0), layout);
}

export function decodeBitmapAggregate(
  data: Uint8Array, layout: BitmapIntegerLayout, operation: BitmapAggregateOperation, version: 0 | 1 | undefined,
): BitmapAggregateState {
  const initialized = operation !== 'build' && version !== 0;
  const length = bitmapAggregateStateLength(data, 0, layout, initialized);
  if (length !== data.length) throw new Error('Invalid groupBitmap state size');
  const bitmap = decodeBitmap(data, initialized ? 1 : 0, layout);
  return { bitmap, initialized: initialized && data[0] === 49, hasValue: bitmapCardinality(bitmap) !== 0n };
}

export function bitmapAggregateLayout(type: string): BitmapIntegerLayout {
  const layout = bitmapIntegerLayout(type);
  if (layout === undefined) throw new Error('groupBitmap expects a native integer');
  return layout;
}
