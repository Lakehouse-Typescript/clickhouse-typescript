import type { DataType } from '../storage/types.js';

const tier: DataType = "Enum8('Production' = 0, 'Obsolete' = 4, 'Experimental' = 8, 'Beta' = 12, 'PrivatePreview' = 16)";

export const SYSTEM_MERGE_TREE_SETTINGS_SCHEMA: readonly { name: string; type: DataType }[] = [
  { name: 'name', type: 'String' }, { name: 'value', type: 'String' }, { name: 'default', type: 'String' },
  { name: 'changed', type: 'UInt8' }, { name: 'description', type: 'String' },
  { name: 'min', type: 'Nullable(String)' }, { name: 'max', type: 'Nullable(String)' },
  { name: 'disallowed_values', type: 'Array(String)' }, { name: 'readonly', type: 'UInt8' },
  { name: 'type', type: 'String' }, { name: 'is_obsolete', type: 'UInt8' }, { name: 'tier', type: tier },
];

export const SYSTEM_SERVER_SETTINGS_SCHEMA: readonly { name: string; type: DataType }[] = [
  { name: 'name', type: 'String' }, { name: 'value', type: 'String' }, { name: 'default', type: 'String' },
  { name: 'changed', type: 'UInt8' }, { name: 'description', type: 'String' }, { name: 'type', type: 'String' },
  { name: 'changeable_without_restart', type: "Enum8('No' = 0, 'IncreaseOnly' = 1, 'DecreaseOnly' = 2, 'Yes' = 3)" },
  { name: 'is_obsolete', type: 'UInt8' },
];

export const SETTING_TIERS: Readonly<Record<string, number>> = {
  Production: 0, Obsolete: 4, Experimental: 8, Beta: 12, PrivatePreview: 16,
};
