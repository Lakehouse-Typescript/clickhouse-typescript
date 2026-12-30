import type { WindowFrameBound } from '../ast.js';

export function windowFrameBoundIndex(
  bound: WindowFrameBound,
  side: 'start' | 'end',
  unit: 'ROWS' | 'RANGE',
  position: number,
  peerStart: number,
  peerEnd: number,
  partitionSize: number,
): number {
  const last = partitionSize - 1;
  if (bound.kind === 'unbounded') return bound.direction === 'PRECEDING' ? 0 : last;
  if (bound.kind === 'currentRow') {
    if (unit === 'RANGE') return side === 'start' ? peerStart : peerEnd;
    return position;
  }
  if (bound.kind === 'interval') throw new Error('INTERVAL offsets require a RANGE frame');
  const index = bound.direction === 'PRECEDING' ? position - bound.offset : position + bound.offset;
  return side === 'start'
    ? Math.max(0, Math.min(partitionSize, index))
    : Math.max(-1, Math.min(last, index));
}

export function ntileBucket(position: number, rowCount: number, bucketCount: number): number {
  const smallerBucketSize = Math.floor(rowCount / bucketCount);
  const largerBucketCount = rowCount % bucketCount;
  const largerBucketSize = smallerBucketSize + 1;
  const largerBucketRows = largerBucketCount * largerBucketSize;
  if (position < largerBucketRows) return Math.floor(position / largerBucketSize) + 1;
  return largerBucketCount + Math.floor((position - largerBucketRows) / smallerBucketSize) + 1;
}
