type Parse = typeof import('@clickhouse/parser').parse;
type Parsed = Parameters<typeof import('@clickhouse/parser').formatExplain>[0];
const parseWithoutLocations = (sql: string, parse: Parse): Parsed => parse(sql, { locations: false });

export function parseExplainSql(sql: string, parse: Parse, markMaterialized = false): Parsed {
  if (!/\bMATERIALIZED\b/i.test(sql)) return parseWithoutLocations(sql, parse);
  const tokens: { readonly text: string; readonly position: number }[] = [];
  const lexemes = /'(?:\\[\s\S]|''|[^'])*'|"(?:\\[\s\S]|""|[^"])*"|`(?:\\[\s\S]|``|[^`])*`|--[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?\*\/|\$([A-Za-z_][A-Za-z0-9_]*|)\$[\s\S]*?\$\1\$|[A-Za-z_][A-Za-z0-9_]*|[^\s]/g;
  for (const match of sql.matchAll(lexemes)) {
    const token = match[0];
    if (token.startsWith('--') || token.startsWith('#') || token.startsWith('/*')) continue;
    tokens.push({ text: token, position: match.index });
  }
  const names = new Set<number>();
  const removals: number[] = [];
  for (let index = 1; index + 2 < tokens.length; index += 1) {
    const name = tokens[index - 1]!;
    if (!/^(?:[A-Za-z_][A-Za-z0-9_]*|`|")/.test(name.text) ||
        tokens[index]!.text.toUpperCase() !== 'AS' ||
        tokens[index + 1]!.text.toUpperCase() !== 'MATERIALIZED' || tokens[index + 2]!.text !== '(') continue;
    names.add(name.position);
    removals.push(tokens[index + 1]!.position);
  }
  if (removals.length === 0) return parseWithoutLocations(sql, parse);
  let normalized = sql;
  for (const position of removals) {
    normalized = normalized.slice(0, position) + ' '.repeat('MATERIALIZED'.length) +
      normalized.slice(position + 'MATERIALIZED'.length);
  }
  if (!markMaterialized) return parseWithoutLocations(normalized, parse);
  const restore = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(restore);
    if (value === null || typeof value !== 'object') return value;
    const node = value as Record<string, unknown>;
    const location = node.location as { readonly start?: { readonly offset?: number } } | undefined;
    const result = Object.fromEntries(Object.entries(node).filter(([key]) => key !== 'location')
      .map(([key, child]) => [key, restore(child)]));
    if (node.type === 'WithElement' && location?.start?.offset !== undefined && names.has(location.start.offset)) {
      result.materialized = true;
    }
    return result;
  };
  return restore(parse(normalized, { locations: true })) as Parsed;
}
