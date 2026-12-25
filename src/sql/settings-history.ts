import { readFileSync } from 'node:fs';
import { ClickHouseError } from '../error-definitions.js';

type SettingHistoryChange = readonly [name: string, previous: string, next: string, reason: string, mode: 'Apply' | 'Ignore'];
type SettingHistoryEntry = readonly [type: 'Session' | 'MergeTree', version: string, changes: readonly SettingHistoryChange[]];

let entries: readonly SettingHistoryEntry[] | undefined;
const defaultsByVersion = new Map<string, ReadonlyMap<string, string>>();

/** The changes of setting defaults in each ClickHouse version, the newest version first. */
export function settingsHistory(): readonly SettingHistoryEntry[] {
  entries ??= JSON.parse(readFileSync(new URL('./settings-history.json', import.meta.url), 'utf8')) as readonly SettingHistoryEntry[];
  return entries;
}

function versionNumbers(text: string): readonly number[] {
  if (!/^\d+(?:\.\d+)*$/.test(text)) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `Cannot parse ClickHouse version here: ${text}: in attempt to set the value of setting 'compatibility' to '${text}'.`);
  }
  return text.split('.').map(Number);
}

function isNewer(left: readonly number[], right: readonly number[]): boolean {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/** The defaults that a former version had and the current version no longer has, for the setting `compatibility`. */
export function defaultsOfVersion(version: string): ReadonlyMap<string, string> {
  if (version === '') return new Map();
  const wanted = versionNumbers(version);
  let defaults = defaultsByVersion.get(version);
  if (defaults === undefined) {
    const values = new Map<string, string>();
    const fixed = new Set<string>();
    for (const [type, changedIn, changes] of settingsHistory()) {
      if (type !== 'Session' || !isNewer(versionNumbers(changedIn), wanted)) continue;
      for (const [name, previous, , , mode] of changes) {
        if (mode === 'Ignore') fixed.add(name);
        else if (!fixed.has(name)) values.set(name, previous);
      }
    }
    defaults = values;
    defaultsByVersion.set(version, defaults);
  }
  return defaults;
}
