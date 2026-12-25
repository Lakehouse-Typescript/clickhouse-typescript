import type { CommonTableExpression, SelectStatement } from './ast.js';
import { currentQuery } from './query-control.js';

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
  const names = new Set<string>();
  const dependencies: { readonly name: string; readonly local: Map<string, T>; readonly previous: T | undefined }[] = [];
  for (const definition of definitions) {
    const { name } = definition;
    if (names.has(name) && currentQuery().settings.get('analyzer_compatibility_allow_cte_redefinition') !== true) {
      throw new Error(`Duplicate CTE name ${name}`);
    }
    names.add(name);
    const local = new Map<string, T>();
    // Within its own query the name still means what it meant before.
    dependencies.push({ name, local, previous: scope.get(name) });
    scope.set(name, create(definition, local));
  }
  for (const { name, local, previous } of dependencies) {
    for (const [otherName, binding] of scope) {
      if (otherName !== name) local.set(otherName, binding);
    }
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
