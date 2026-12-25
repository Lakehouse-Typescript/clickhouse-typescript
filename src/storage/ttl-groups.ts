import type { TableTtl, TtlGroup } from './table-description.js';
import type { TableMetadata } from './types.js';

export type GroupTtl = TableTtl & { readonly group: TtlGroup };

/** The TTL that the replicas of a table have in common. */
export interface SharedTtl {
  readonly rules: TableMetadata['ttlRules'];
  readonly groups: readonly TableTtl[] | undefined;
}

type Described = { readonly description?: { readonly ttl?: readonly TableTtl[] | undefined } | undefined };
type RowTtl = Described & { readonly ttlRules?: TableMetadata['ttlRules'] | undefined };

/** The time up to which the expired rows of a part have been grouped, with the rules that did it. */
export interface GroupedTtl {
  readonly rules: string;
  readonly time: number;
}

/** The TTL rules that combine expired rows instead of deleting them. */
export function groupTtls({ description }: Described): readonly GroupTtl[] {
  return description?.ttl?.filter((rule): rule is GroupTtl => rule.group !== undefined) ?? [];
}

/** Whether a table has rules for expired rows. */
export function hasRowTtl(metadata: RowTtl): boolean {
  return (metadata.ttlRules?.length ?? 0) > 0 || groupTtls(metadata).length > 0;
}

/** The rules for expired rows as a text that can be compared. */
export function rowTtlText(metadata: RowTtl): string {
  return JSON.stringify([metadata.ttlRules, groupTtls(metadata)]);
}

/** RENAME COLUMN changes when rules apply only in their text, and MODIFY TTL goes through all parts anyway. */
const rulesText = (rules: readonly GroupTtl[]) => JSON.stringify(rules.map((rule) => rule.action));

/** What a part says after its expired rows have been grouped. */
export function groupedTtl(metadata: RowTtl, time: number): { readonly groupedTtl?: GroupedTtl } {
  const rules = groupTtls(metadata);
  return rules.length === 0 ? {} : { groupedTtl: { rules: rulesText(rules), time } };
}

/** Rows that expired up to this time need no further merge: grouping the same rows again could change them. */
export function groupedUntil(metadata: RowTtl, part: { readonly groupedTtl?: GroupedTtl | undefined }): number {
  const { groupedTtl: grouped } = part;
  return grouped !== undefined && grouped.rules === rulesText(groupTtls(metadata)) ? grouped.time : -Infinity;
}

export function isGroupedTtl(value: unknown): value is GroupedTtl {
  const grouped = value as Partial<GroupedTtl> | null;
  return typeof grouped === 'object' && typeof grouped?.rules === 'string' && Number.isSafeInteger(grouped.time);
}
