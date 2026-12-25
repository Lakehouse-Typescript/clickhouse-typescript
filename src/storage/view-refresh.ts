/** Months and years have no fixed length, all other units are seconds. */
export interface RefreshInterval {
  readonly months: number;
  readonly seconds: number;
}

/** When a materialized view runs its whole query again. */
export interface ViewRefresh {
  /** `DEPENDS` refreshes a view after its dependencies, without a time of its own. */
  readonly kind: 'EVERY' | 'AFTER' | 'DEPENDS';
  readonly period: RefreshInterval;
  readonly offset?: RefreshInterval;
  readonly randomize?: RefreshInterval;
  readonly dependsOn?: readonly { readonly database: string; readonly name: string }[];
  /** The values are written as in the statement. */
  readonly settings?: readonly { readonly name: string; readonly value: string }[];
  /** The rows of a refresh are added instead of replacing the old ones. */
  readonly append?: true;
}

function isInterval(value: unknown): value is RefreshInterval {
  const { months, seconds } = value as Partial<RefreshInterval> ?? {};
  return [months, seconds].every((part) => typeof part === 'number' && Number.isSafeInteger(part) && part >= 0);
}

function isPairList(value: unknown, names: readonly string[]): boolean {
  return Array.isArray(value) && value.every((item: Readonly<Record<string, unknown>> | null) =>
    names.every((name) => typeof item?.[name] === 'string'));
}

/** Checks a refresh strategy that was read from a metadata file. */
export function validateViewRefresh(value: unknown): ViewRefresh | undefined {
  if (value === undefined) return undefined;
  const refresh = value as Partial<ViewRefresh> | null;
  if (typeof refresh !== 'object' || refresh === null || !['EVERY', 'AFTER', 'DEPENDS'].includes(refresh.kind!) ||
      !isInterval(refresh.period) || refresh.offset !== undefined && !isInterval(refresh.offset) ||
      refresh.randomize !== undefined && !isInterval(refresh.randomize) ||
      refresh.dependsOn !== undefined && !isPairList(refresh.dependsOn, ['database', 'name']) ||
      refresh.settings !== undefined && !isPairList(refresh.settings, ['name', 'value']) ||
      refresh.append !== undefined && refresh.append !== true) {
    throw new Error('Invalid view metadata: refresh');
  }
  return refresh as ViewRefresh;
}
