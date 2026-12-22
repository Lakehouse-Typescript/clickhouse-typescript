export const BACKGROUND_ACTIONS = [
  'MERGES', 'TTL MERGES', 'CLEANUP', 'FETCHES', 'REPLICATED SENDS', 'REPLICATION QUEUES',
  'PULLING REPLICATION LOG',
] as const;

export type BackgroundAction = typeof BACKGROUND_ACTIONS[number];

export function isReplicationAction(action: BackgroundAction): boolean {
  return action === 'FETCHES' || action === 'REPLICATED SENDS' ||
    action === 'REPLICATION QUEUES' || action === 'PULLING REPLICATION LOG';
}

export type SyncReplicaMode = 'DEFAULT' | 'STRICT' | 'LIGHTWEIGHT' | 'PULL';
