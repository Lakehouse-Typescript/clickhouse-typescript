import type { DataType } from '../storage/types.js';

const columns: readonly (readonly [string, DataType])[] = [
  ['entry', 'String'], ['entry_version', 'Nullable(UInt8)'],
  ['initiator_host', 'Nullable(String)'], ['initiator_port', 'Nullable(UInt16)'],
  ['cluster', 'String'], ['query', 'String'], ['settings', 'Map(String, String)'], ['query_create_time', 'DateTime'],
  ['host', 'Nullable(String)'], ['port', 'Nullable(UInt16)'],
  ['status', "Nullable(Enum8('Inactive' = 0, 'Active' = 1, 'Finished' = 2, 'Removing' = 3, 'Unknown' = 4))"],
  ['exception_code', 'Nullable(UInt16)'], ['exception_text', 'Nullable(String)'],
  ['query_finish_time', 'Nullable(DateTime)'], ['query_duration_ms', 'Nullable(UInt64)'],
];

export const SYSTEM_DISTRIBUTED_DDL_QUEUE_SCHEMA = columns.map(([name, type]) => ({ name, type }));
