type Node = Record<string, unknown>;

export async function expandExplainAstFunctions(
  statements: unknown[], definitions: ReadonlyMap<string, { readonly sql: string }>,
): Promise<unknown[]> {
  if (definitions.size === 0) return statements;
  const { parse } = await import('@clickhouse/parser');
  const lambdas = new Map<string, { readonly parameters: readonly string[]; readonly body: unknown }>();
  const used = new Set<string>();
  collectIdentifiers(statements, used);
  const lambda = (name: string): { readonly parameters: readonly string[]; readonly body: unknown } => {
    const cached = lambdas.get(name);
    if (cached !== undefined) return cached;
    const statement = parse('SELECT ' + definitions.get(name)!.sql, { locations: false })[0] as unknown;
    const query = isNode(statement) && Array.isArray(statement.selects) ? statement.selects[0] : undefined;
    const expression = isNode(query) && Array.isArray(query.select) ? query.select[0] : undefined;
    if (!isNode(expression) || expression.type !== 'Function' || expression.name !== 'lambda' ||
        !Array.isArray(expression.arguments)) throw new Error(`Invalid SQL function ${name}`);
    const tuple = expression.arguments[0];
    if (!isNode(tuple) || !Array.isArray(tuple.arguments)) throw new Error(`Invalid SQL function ${name}`);
    const parameters = tuple.arguments.map((item) => {
      if (!isNode(item) || item.type !== 'Identifier' || typeof item.name !== 'string') {
        throw new Error(`Invalid SQL function ${name}`);
      }
      return item.name;
    });
    const result = { parameters, body: expression.arguments[1] };
    collectIdentifiers(result.body, used);
    lambdas.set(name, result);
    return result;
  };
  let expansions = 0;
  let fresh = 0;
  const substitute = (value: unknown, bindings: ReadonlyMap<string, unknown>): unknown => {
    if (Array.isArray(value)) return value.map((item) => substitute(item, bindings));
    if (!isNode(value)) return value;
    if (value.type === 'Identifier' && typeof value.name === 'string' && bindings.has(value.name)) {
      const replacement = structuredClone(bindings.get(value.name));
      return isNode(replacement) && typeof value.alias === 'string' ? { ...replacement, alias: value.alias } : replacement;
    }
    if (value.type === 'Function' && value.name === 'lambda' && Array.isArray(value.arguments)) {
      const tuple = value.arguments[0];
      if (isNode(tuple) && Array.isArray(tuple.arguments)) {
        const inner = new Map(bindings);
        const names = tuple.arguments.filter(isNode).flatMap((item) => typeof item.name === 'string' ? [item.name] : []);
        for (const name of names) inner.delete(name);
        const free = new Set<string>();
        for (const replacement of inner.values()) collectIdentifiers(replacement, free);
        const parameters = tuple.arguments.map((item) => {
          if (!isNode(item) || typeof item.name !== 'string' || !free.has(item.name)) return item;
          let name: string;
          do name = `__sql_function_${++fresh}`; while (used.has(name));
          used.add(name);
          inner.set(item.name, { type: 'Identifier', name });
          return { ...item, name };
        });
        return { ...value, arguments: [{ ...tuple, arguments: parameters }, substitute(value.arguments[1], inner)] };
      }
    }
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, substitute(child, bindings)]));
  };
  const expand = (value: unknown, stack: readonly string[]): unknown => {
    if (Array.isArray(value)) return value.map((item) => expand(item, stack));
    if (!isNode(value) || value.type === 'CreateFunctionQuery') return value;
    if (value.type === 'Function' && typeof value.name === 'string' && Array.isArray(value.arguments) &&
        definitions.has(value.name)) {
      const name = value.name;
      if (stack.includes(name)) throw new Error(`Recursive lambda ${name}`);
      if (++expansions > 10_000 || stack.length >= 100) throw new Error('SQL function expansion limit exceeded');
      const definition = lambda(name);
      if (definition.parameters.length !== value.arguments.length) throw new Error(`Invalid argument count for ${name}`);
      const args = value.arguments.map((argument) => expand(argument, stack));
      const bindings = new Map(definition.parameters.map((parameter, index) => [parameter, args[index]]));
      const body = substitute(definition.body, bindings);
      const expanded = expand(body, [...stack, name]);
      return isNode(expanded) && typeof value.alias === 'string' ? { ...expanded, alias: value.alias } : expanded;
    }
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, expand(child, stack)]));
  };
  return expand(statements, []) as unknown[];
}

function isNode(value: unknown): value is Node {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectIdentifiers(value: unknown, names: Set<string>): void {
  if (Array.isArray(value)) { value.forEach((item) => collectIdentifiers(item, names)); return; }
  if (!isNode(value)) return;
  if (value.type === 'Identifier' && typeof value.name === 'string') names.add(value.name);
  Object.values(value).forEach((child) => collectIdentifiers(child, names));
}
