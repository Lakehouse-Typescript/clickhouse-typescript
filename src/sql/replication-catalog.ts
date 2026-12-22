import type { DataType } from '../storage/types.js';

function columns(entries: readonly (readonly [string, DataType])[]): readonly { name: string; type: DataType }[] {
  return entries.map(([name, type]) => ({ name, type }));
}

export const SYSTEM_REPLICAS_SCHEMA = columns([
  ['database', 'String'], ['table', 'String'], ['uuid', 'UUID'], ['engine', 'String'],
  ['is_leader', 'UInt8'], ['can_become_leader', 'UInt8'], ['is_readonly', 'UInt8'],
  ['readonly_start_time', 'Nullable(DateTime)'], ['is_session_expired', 'UInt8'],
  ['future_parts', 'UInt32'], ['parts_to_check', 'UInt32'], ['zookeeper_name', 'String'],
  ['zookeeper_path', 'String'], ['replica_name', 'String'], ['replica_path', 'String'],
  ['columns_version', 'Int32'], ['queue_size', 'UInt32'], ['inserts_in_queue', 'UInt32'],
  ['merges_in_queue', 'UInt32'], ['part_mutations_in_queue', 'UInt32'], ['queue_oldest_time', 'DateTime'],
  ['inserts_oldest_time', 'DateTime'], ['merges_oldest_time', 'DateTime'],
  ['part_mutations_oldest_time', 'DateTime'], ['oldest_part_to_get', 'String'],
  ['oldest_part_to_merge_to', 'String'], ['oldest_part_to_mutate_to', 'String'],
  ['log_max_index', 'UInt64'], ['log_pointer', 'UInt64'], ['last_queue_update', 'DateTime'],
  ['absolute_delay', 'UInt64'], ['total_replicas', 'UInt32'], ['active_replicas', 'UInt32'],
  ['lost_part_count', 'UInt64'], ['last_queue_update_exception', 'String'], ['zookeeper_exception', 'String'],
  ['replica_is_active', 'Map(String,UInt8)'], ['readonly_duration', 'Nullable(UInt64)'],
]);

export const SYSTEM_REPLICATION_QUEUE_SCHEMA = columns([
  ['database', 'String'], ['table', 'String'], ['replica_name', 'String'], ['position', 'UInt32'],
  ['node_name', 'String'], ['type', 'String'], ['create_time', 'DateTime'], ['required_quorum', 'UInt32'],
  ['source_replica', 'String'], ['new_part_name', 'String'], ['parts_to_merge', 'Array(String)'],
  ['is_detach', 'UInt8'], ['is_currently_executing', 'UInt8'], ['num_tries', 'UInt32'],
  ['last_exception', 'String'], ['last_exception_time', 'DateTime'], ['last_attempt_time', 'DateTime'],
  ['num_postponed', 'UInt32'], ['postpone_reason', 'String'], ['last_postpone_time', 'DateTime'],
  ['merge_type', 'String'],
]);
