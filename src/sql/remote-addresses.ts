import { ClickHouseError } from '../error-definitions.js';

/**
 * Reads the first argument of remote(). A comma separates shards and `|` separates the replicas of one shard. Both also work
 * in braces, as in `host{1,2}`, and `{01..03}` counts. More than `maximum` addresses are an error.
 */
export function remoteShardAddresses(text: string, maximum: number): string[][] {
  return expand(text, ',', maximum).map((shard) => expand(shard, '|', maximum));
}

function expand(text: string, separator: ',' | '|', maximum: number): string[] {
  const result = splitOutsideBraces(text, separator).flatMap((part) => expandBraces(part.trim(), separator, maximum)).filter((part) => part !== '');
  if (result.length > maximum) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Table function 'remote': first argument generates too many result addresses, max: ${maximum}`);
  }
  return result;
}

function splitOutsideBraces(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '{') depth += 1;
    else if (character === '}') depth -= 1;
    else if (character === separator && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
    if (depth < 0) break;
  }
  if (depth !== 0) throw new ClickHouseError('BAD_ARGUMENTS', "Table function 'remote': incorrect brace sequence in first argument");
  parts.push(text.slice(start));
  return parts;
}

function expandBraces(text: string, separator: ',' | '|', maximum: number): string[] {
  const open = text.indexOf('{');
  if (open < 0) return [text];
  let close = open;
  for (let depth = 0; close < text.length; close += 1) {
    if (text[close] === '{') depth += 1;
    else if (text[close] === '}' && (depth -= 1) === 0) break;
  }
  const before = text.slice(0, open);
  const inner = text.slice(open + 1, close);
  const rest = expandBraces(text.slice(close + 1), separator, maximum);
  const choices = braceChoices(inner, separator, maximum);
  if (choices.length * rest.length > maximum) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Table function 'remote': first argument generates too many result addresses, max: ${maximum}`);
  }
  return choices.flatMap((choice) => rest.map((tail) => before + choice + tail));
}

function braceChoices(inner: string, separator: ',' | '|', maximum: number): string[] {
  const range = /^(\d+)\.\.(\d+)$/.exec(inner);
  if (range !== null) {
    const [, from = '', to = ''] = range;
    const first = Number(from);
    const last = Number(to);
    if (last < first || last - first >= maximum) {
      throw new ClickHouseError('BAD_ARGUMENTS', "Table function 'remote': incorrect number range in first argument");
    }
    const width = from.startsWith('0') || to.startsWith('0') ? from.length : 0;
    return Array.from({ length: last - first + 1 }, (_, index) => String(first + index).padStart(width, '0'));
  }
  const parts = splitOutsideBraces(inner, separator);
  // The other separator in braces belongs to the next step, which needs the braces.
  return parts.length > 1 ? parts.flatMap((part) => expandBraces(part, separator, maximum)) : [`{${inner}}`];
}
