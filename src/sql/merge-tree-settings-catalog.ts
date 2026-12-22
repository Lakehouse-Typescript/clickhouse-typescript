import type { DataType } from '../storage/types.js';

const tier: DataType = "Enum8('Production' = 0, 'Obsolete' = 4, 'Experimental' = 8, 'Beta' = 12, 'PrivatePreview' = 16)";

export const SYSTEM_MERGE_TREE_SETTINGS_SCHEMA: readonly { name: string; type: DataType }[] = [
  { name: 'name', type: 'String' }, { name: 'value', type: 'String' }, { name: 'default', type: 'String' },
  { name: 'changed', type: 'UInt8' }, { name: 'description', type: 'String' },
  { name: 'min', type: 'Nullable(String)' }, { name: 'max', type: 'Nullable(String)' },
  { name: 'disallowed_values', type: 'Array(String)' }, { name: 'readonly', type: 'UInt8' },
  { name: 'type', type: 'String' }, { name: 'is_obsolete', type: 'UInt8' }, { name: 'tier', type: tier },
];

export const MERGE_TREE_SETTINGS = [
  { name: 'index_granularity', value: '8192', type: 'UInt64', readonly: 1,
    description: 'Maximum number of rows between primary index marks.' },
  { name: 'materialize_ttl_recalculate_only', value: '0', type: 'Bool', readonly: 0,
    description: 'Refreshes TTL information during materialization without deleting rows.' },
  { name: 'merge_with_ttl_timeout', value: '14400', type: 'Int64', readonly: 0,
    description: 'Minimum delay in seconds between delete-TTL merges in a partition.' },
  { name: 'non_replicated_deduplication_window', value: '0', type: 'UInt64', readonly: 0,
    description: 'Number of recent insert blocks retained for deduplication in non-replicated tables.' },
  { name: 'ttl_only_drop_parts', value: '0', type: 'Bool', readonly: 0,
    description: 'Schedules TTL deletion when all rows in a part have expired.' },
] as const;
