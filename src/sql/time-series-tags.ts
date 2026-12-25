import { ClickHouseError } from '../error-definitions.js';

/** A tag name and its value. Both hold one character for each byte, so that they sort like bytes. */
export type Tag = readonly [name: string, value: string];
export type TagGroup = readonly Tag[];

function badArgument(message: string): ClickHouseError { return new ClickHouseError('BAD_ARGUMENTS', message); }

/** Sorts tags by name and drops the ones without a value. */
export function sortedTags(tags: readonly Tag[], name: string, quote: (text: string) => string): TagGroup {
  const sorted = tags.filter(([, value]) => value !== '').sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return sorted.filter(([tag, value], index) => {
    const previous = sorted[index - 1];
    if (previous === undefined || previous[0] !== tag) return true;
    if (previous[1] === value) return false;
    throw badArgument(`Found two tags with the same name ${quote(tag)} but different values ${quote(previous[1])} and ` +
      `${quote(value)} while executing function ${name}`);
  });
}

/** The groups of tags and the identifiers of time series that one query has seen. */
export class TimeSeriesTags {
  private readonly groups: TagGroup[] = [[]];
  private readonly numbers = new Map<string, number>();
  private readonly identifiers = new Map<string, number>();

  /** The number of a group. The tags must be sorted by name; no tags are always group 0. */
  add(tags: TagGroup): number {
    if (tags.length === 0) return 0;
    const key = tags.map(([name, value]) => `${name.length}:${name}${value.length}:${value}`).join('');
    let group = this.numbers.get(key);
    if (group === undefined) {
      group = this.groups.length;
      this.groups.push(tags);
      this.numbers.set(key, group);
    }
    return group;
  }

  tags(group: bigint): TagGroup {
    const tags = group < BigInt(this.groups.length) ? this.groups[Number(group)] : undefined;
    if (tags === undefined) throw badArgument(`Group ${group} is out of bounds, must be between 0 and ${this.groups.length - 1}`);
    return tags;
  }

  store(key: string, tags: TagGroup, shownIdentifier: () => string, shownTags: (tags: TagGroup) => string): void {
    const group = this.add(tags);
    const known = this.identifiers.get(key);
    if (known === undefined) this.identifiers.set(key, group);
    else if (known !== group) {
      throw badArgument(`Cannot add identifier ${shownIdentifier()} with tags ${shownTags(tags)} because it was added ` +
        `before with tags ${shownTags(this.groups[known]!)}`);
    }
  }

  find(key: string, shownIdentifier: () => string): number {
    const group = this.identifiers.get(key);
    if (group === undefined) throw badArgument(`Unknown identifier ${shownIdentifier()}`);
    return group;
  }
}

export function tagValue(tags: TagGroup, name: string): string {
  return tags.find((tag) => tag[0] === name)?.[1] ?? '';
}

/** Sets one tag. An empty value removes it. */
export function withTag(tags: TagGroup, name: string, value: string): TagGroup {
  const result = tags.filter((tag) => tag[0] !== name);
  if (value === '') return result;
  const position = result.findIndex((tag) => tag[0] > name);
  result.splice(position < 0 ? result.length : position, 0, [name, value]);
  return result;
}
