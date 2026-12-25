import type { ColumnValue, DataType, PartMetadata } from './types.js';

export const PART_VIRTUAL_COLUMNS = {
  _part: 'LowCardinality(String)',
  _part_index: 'UInt64',
  _part_starting_offset: 'UInt64',
  _part_uuid: 'UUID',
  _partition_id: 'LowCardinality(String)',
  _partition_value: 'Tuple()',
  _part_offset: 'UInt64',
  _part_granule_offset: 'UInt64',
  _part_data_version: 'UInt64',
  _row_exists: 'UInt8',
  _block_number: 'UInt64',
  _block_offset: 'UInt64',
} as const satisfies Readonly<Record<string, DataType>>;

export type PartVirtualColumn = keyof typeof PART_VIRTUAL_COLUMNS;

export function isPartVirtualColumn(name: string): name is PartVirtualColumn {
  return Object.hasOwn(PART_VIRTUAL_COLUMNS, name);
}

export interface PartVirtualContext {
  readonly part: PartMetadata;
  readonly partitionId: string;
  readonly partitionValue: readonly ColumnValue[];
  readonly partIndex: number;
  readonly startingOffset: bigint;
  readonly granularity: number;
}

/** The value for the row at `offset`, which `exists` unless DELETE FROM removed it. */
export function partVirtualValue(name: PartVirtualColumn, context: PartVirtualContext, offset: number, exists: boolean): ColumnValue {
  const { part } = context;
  switch (name) {
    case '_part': return part.name;
    case '_part_offset': return BigInt(offset);
    case '_part_index': return BigInt(context.partIndex);
    case '_part_starting_offset': return context.startingOffset;
    case '_part_granule_offset': return BigInt(Math.floor(offset / context.granularity));
    case '_part_data_version': return BigInt(part.dataVersion || part.minBlockNumber || 0);
    case '_part_uuid': return 0n;
    case '_partition_id': return context.partitionId;
    case '_partition_value': return context.partitionValue;
    case '_row_exists': return exists ? 1 : 0;
    case '_block_number': return BigInt(part.minBlockNumber || 0);
    case '_block_offset': return BigInt(offset);
  }
}
