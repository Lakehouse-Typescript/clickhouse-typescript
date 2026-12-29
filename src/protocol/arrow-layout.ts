import type * as arrow from 'arrow-typescript';

// Arrow permits negative scales (the coefficient counts tens, hundreds, ...)
// and scales above the precision. ClickHouse needs 0 <= scale <= precision.
export function decimalLayout(type: { precision: number; scale: number }) {
  const scale = Math.max(0, type.scale);
  const precision = Math.max(scale, type.precision - Math.min(0, type.scale));
  if (precision > 153) throw new Error('Arrow decimal exceeds ClickHouse Decimal512 precision');
  return { precision, scale };
}

// Keep the common Arrow 0.1 API while accepting additional encodings from 0.2.
export function runValueField(type: arrow.DataType): arrow.Field | undefined {
  if (typeof type !== 'object' || !('fields' in type)) return;
  const kind: string = type.kind;
  if (kind === 'runEndEncoded') return type.fields[1];
}

export function runIndex(ends: arrow.Vector, position: number): number {
  let low = 0;
  let high = ends.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (Number(ends.get(middle)) <= position) low = middle + 1;
    else high = middle;
  }
  if (low === ends.length) throw new Error('Missing Arrow run for row ' + position);
  return low;
}

export function listRange(data: arrow.Vector, index: number, kind: string): { start: number; size: number } {
  // A view can overlap a previous list or visit its children out of order.
  if (kind === 'listView' || kind === 'largeListView') {
    if ('listViewRange' in data && typeof data.listViewRange === 'function') return data.listViewRange(index);
    throw new Error('Expected an Arrow list view');
  }
  const start = data.valueOffset(index);
  return { start, size: data.valueOffset(index + 1) - start };
}
