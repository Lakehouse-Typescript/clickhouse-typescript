/** Words that are valid names but still get quotes. */
const QUOTED_WORDS = new Set([
  'all', 'cube', 'distinct', 'false', 'from', 'inf', 'infinity', 'nan', 'null', 'recursive', 'rollup', 'select', 'some', 'table',
  'top', 'true', 'values',
]);

const ESCAPES: Readonly<Record<string, string>> = {
  '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\0': '\\0',
};
const UNESCAPED = new Map(Object.entries(ESCAPES).map(([character, escape]) => [escape[1]!, character]));

/** A name as ClickHouse writes it: in backticks where it needs them. */
export function quoteName(name: string): string {
  if (/^[A-Za-z_]\w*$/.test(name) && !QUOTED_WORDS.has(name.toLowerCase())) return name;
  return forceQuoteName(name);
}

export function forceQuoteName(name: string): string {
  return `\`${name.replace(/[\\\b\f\n\r\t\0`]/g, (character) => ESCAPES[character] ?? '\\`')}\``;
}

export function quoteText(text: string): string {
  return `'${text.replace(/[\\\b\f\n\r\t\0']/g, (character) => ESCAPES[character] ?? "\\'")}'`;
}

/** Reads the quoted name at the start of a text. Undefined if the quote does not end or the name is empty. */
export function readQuotedName(source: string): { readonly name: string; readonly length: number } | undefined {
  const quote = source[0];
  let name = '';
  for (let index = 1; index < source.length; index += 1) {
    const character = source[index]!;
    if (character === quote && source[index + 1] !== quote) return name === '' ? undefined : { name, length: index + 1 };
    if (character === '\\' && index + 1 < source.length) name += UNESCAPED.get(source[index + 1]!) ?? source[index + 1]!;
    else name += character;
    if (character === quote || character === '\\') index += 1;
  }
  return undefined;
}
