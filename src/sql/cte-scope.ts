import type { CommonTableExpression, SelectStatement } from './ast.js';

export interface ScopedCteBinding {
  readonly query: SelectStatement;
  readonly definition: CommonTableExpression;
  readonly recursive?: true;
  readonly scope: ReadonlyMap<string, ScopedCteBinding>;
}

const origins = new WeakMap<CommonTableExpression, CommonTableExpression>();

export function cteIdentity(definition: CommonTableExpression): CommonTableExpression {
  return origins.get(definition) ?? definition;
}

export function preserveCteIdentity<T extends CommonTableExpression>(expanded: T, original: CommonTableExpression): T {
  origins.set(expanded, cteIdentity(original));
  return expanded;
}

export function extendCteBindings<T>(
  definitions: readonly CommonTableExpression[],
  inherited: ReadonlyMap<string, T>,
  create: (definition: CommonTableExpression, scope: ReadonlyMap<string, T>) => T,
): ReadonlyMap<string, T> {
  if (definitions.length === 0) return inherited;
  const scope = new Map(inherited);
  const dependencies = new Map<string, Map<string, T>>();
  for (const definition of definitions) {
    if (dependencies.has(definition.name)) throw new Error(`Duplicate CTE name ${definition.name}`);
    const local = new Map<string, T>();
    dependencies.set(definition.name, local);
    scope.set(definition.name, create(definition, local));
  }
  for (const [name, local] of dependencies) {
    for (const [otherName, binding] of scope) {
      if (otherName !== name) local.set(otherName, binding);
    }
    const previous = inherited.get(name);
    if (previous !== undefined) local.set(name, previous);
  }
  return scope;
}

export function cteReferenceScope<T extends { readonly scope: ReadonlyMap<string, T> }>(
  visible: ReadonlyMap<string, T>, name: string, binding: T,
): ReadonlyMap<string, T> {
  const scope = new Map(visible);
  const previous = binding.scope.get(name);
  if (previous === undefined) scope.delete(name);
  else scope.set(name, previous);
  return scope;
}
