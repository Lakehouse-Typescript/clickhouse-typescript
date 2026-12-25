import type { Expression } from './ast.js';

/** The names that an expression reads, without the parameters of its lambda functions. */
export function referencedColumns(expression: Expression): string[] {
  const names = new Set<string>();
  const visit = (value: unknown, bound: ReadonlySet<string>): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, bound);
      return;
    }
    if (typeof value !== 'object' || value === null || value instanceof Uint8Array) return;
    const node = value as Expression;
    if (node.kind === 'identifier') {
      if (!bound.has(node.name)) names.add(node.name);
    } else if (node.kind === 'lambda') visit(node.body, new Set([...bound, ...node.parameters]));
    else for (const item of Object.values(node)) visit(item, bound);
  };
  visit(expression, new Set());
  return [...names];
}
