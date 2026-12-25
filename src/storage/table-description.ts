/** A setting of a table or column with the text of its value, such as 5, '5' or true. */
export interface TableSetting {
  readonly name: string;
  readonly value: string;
}

export interface TableConstraint {
  readonly name: string;
  readonly kind: 'CHECK' | 'ASSUME';
  readonly expression: string;
}

export interface TableProjection {
  readonly name: string;
  readonly query: string;
  readonly settings?: readonly TableSetting[];
}

/** The key of a TTL rule with GROUP BY and the new values of columns. */
export interface TtlGroup {
  readonly by: string;
  readonly set: readonly { readonly column: string; readonly expression: string }[];
}

/** A rule of the TTL clause of a table. */
export interface TableTtl {
  readonly expression: string;
  /** What happens to the rows, such as `TO DISK 'default'`. Rows without an action are deleted. */
  readonly action?: string;
  /** What GROUP BY says. Its text is the action. */
  readonly group?: TtlGroup;
  readonly condition?: string;
}

/**
 * What a table definition says beyond the part that the storage works with. The texts are SQL as the user wrote it.
 * Tables of older versions have no description. Their definition is shown from the other metadata.
 */
export interface TableDescription {
  readonly uuid?: string;
  readonly comment?: string;
  /** The engine with its arguments. */
  readonly engine?: string;
  readonly partitionBy?: string;
  readonly primaryKey?: string;
  readonly orderBy?: string;
  readonly sampleBy?: string;
  readonly ttl?: readonly TableTtl[];
  readonly settings?: readonly TableSetting[];
  readonly constraints?: readonly TableConstraint[];
  readonly projections?: readonly TableProjection[];
}

const TEXTS = ['uuid', 'comment', 'engine', 'partitionBy', 'primaryKey', 'orderBy', 'sampleBy'] as const;

/** Checks a description that was read from a metadata file. */
export function validateTableDescription(value: unknown): TableDescription | undefined {
  if (value === undefined) return undefined;
  const description = value as Readonly<Record<string, unknown>>;
  const invalid = (what: string) => new Error(`Invalid table metadata: ${what} of the description`);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid('type');
  for (const name of TEXTS) {
    if (description[name] !== undefined && typeof description[name] !== 'string') throw invalid(name);
  }
  const { ttl, settings, constraints, projections } = description;
  if (ttl !== undefined && !(Array.isArray(ttl) && ttl.every((item: Partial<TableTtl> | null) => typeof item?.expression === 'string' &&
    [item.action, item.condition].every((text) => text === undefined || typeof text === 'string') &&
    (item.group === undefined || isTtlGroup(item.group) && item.action !== undefined)))) throw invalid('ttl');
  if (settings !== undefined && !isSettingList(settings)) throw invalid('settings');
  if (constraints !== undefined && !(Array.isArray(constraints) && constraints.every((item: Partial<TableConstraint> | null) =>
    typeof item?.name === 'string' && typeof item.expression === 'string' && (item.kind === 'CHECK' || item.kind === 'ASSUME')))) {
    throw invalid('constraints');
  }
  if (projections !== undefined && !(Array.isArray(projections) && projections.every((item: Partial<TableProjection> | null) =>
    typeof item?.name === 'string' && typeof item.query === 'string' && (item.settings === undefined || isSettingList(item.settings))))) {
    throw invalid('projections');
  }
  return value;
}

function isTtlGroup(value: Partial<TtlGroup> | null): value is TtlGroup {
  return typeof value?.by === 'string' && Array.isArray(value.set) &&
    value.set.every((item: Partial<TtlGroup['set'][number]> | null) => typeof item?.column === 'string' && typeof item.expression === 'string');
}

export function isSettingList(value: unknown): value is readonly TableSetting[] {
  return Array.isArray(value) && value.every((item: Partial<TableSetting> | null) =>
    typeof item?.name === 'string' && typeof item.value === 'string');
}
