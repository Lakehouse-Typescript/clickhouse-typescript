import type { DefaultColumnResolver, TableTtlRuleEvaluator } from './merge-tree.js';
import { hasRowTtl } from './ttl-groups.js';
import type { ColumnValue, TableMetadata } from './types.js';

type StoredRow = Readonly<Record<string, ColumnValue>>;

export interface ColumnTtlTools {
  readonly evaluator: TableTtlRuleEvaluator;
  readonly defaults: DefaultColumnResolver | undefined;
  readonly equal: (left: ColumnValue, right: ColumnValue) => boolean;
  readonly emptyValue: (type: TableMetadata['columns'][number]['type']) => ColumnValue;
}

/** Whether rows or column values of a table expire. */
export function hasTtl(metadata: Pick<TableMetadata, 'columns' | 'ttlRules' | 'description'>): boolean {
  return hasRowTtl(metadata) || hasColumnTtl(metadata);
}

export function hasColumnTtl(metadata: Pick<TableMetadata, 'columns'>): boolean {
  return metadata.columns.some((column) => column.ttlExpression !== undefined);
}

/**
 * The default values for the columns with a TTL whose value is not the default already, with the time when each expires.
 * Leaving out the others means that a part whose values have all been replaced needs no further merge.
 */
function* replaceableValues(metadata: TableMetadata, row: StoredRow, now: number, tools: ColumnTtlTools): Generator<{ name: string; value: ColumnValue; expiresAt?: number }> {
  for (const { name, type, ttlExpression } of metadata.columns) {
    if (ttlExpression === undefined) continue;
    const rule = { expression: ttlExpression };
    const expiresAt = tools.evaluator.expiresAt?.(rule, metadata.columns, row, now);
    if (tools.evaluator.expiresAt === undefined ? !tools.evaluator.isExpired(rule, metadata.columns, row, now) : expiresAt === undefined) continue;
    const copy: Record<string, ColumnValue> = { ...row, [name]: tools.emptyValue(type) };
    tools.defaults?.resolve(metadata.columns, copy, [name]);
    const value = copy[name]!;
    if (!tools.equal(row[name] ?? tools.emptyValue(type), value)) yield { name, value, ...(expiresAt === undefined ? {} : { expiresAt }) };
  }
}

const dependents = new WeakMap<TableMetadata['columns'], Map<string, readonly string[]>>();

/** The MATERIALIZED and ALIAS columns, also those of keys and indexes, whose values depend on the changed columns. */
export function dependentColumns(columns: TableMetadata['columns'], changed: readonly string[], defaults: DefaultColumnResolver | undefined): readonly string[] {
  if (defaults === undefined) return [];
  let known = dependents.get(columns);
  if (known === undefined) dependents.set(columns, known = new Map());
  const key = JSON.stringify(changed);
  let names = known.get(key);
  if (names === undefined) {
    const affected = new Set(changed);
    for (let size = 0; size !== affected.size;) {
      size = affected.size;
      for (const { name, defaultKind, defaultExpression } of columns) {
        if (defaultKind !== 'MATERIALIZED' && defaultKind !== 'ALIAS' || defaultExpression === undefined || affected.has(name)) continue;
        if (defaults.expressionColumns(defaultExpression, columns).some((column) => affected.has(column))) affected.add(name);
      }
    }
    known.set(key, names = [...affected].slice(changed.length));
  }
  return names;
}

/** A copy of the row in which expired values are replaced by the defaults of their columns, or undefined if none has to be replaced. */
export function withoutExpiredValues(metadata: TableMetadata, row: StoredRow, now: number, tools: ColumnTtlTools): Record<string, ColumnValue> | undefined {
  let result: Record<string, ColumnValue> | undefined;
  const changed: string[] = [];
  for (const { name, value } of replaceableValues(metadata, row, now, tools)) {
    const rule = { expression: metadata.columns.find((column) => column.name === name)!.ttlExpression! };
    if (!tools.evaluator.isExpired(rule, metadata.columns, row, now)) continue;
    (result ??= { ...row })[name] = value;
    changed.push(name);
  }
  if (result !== undefined) tools.defaults?.resolve(metadata.columns, result, dependentColumns(metadata.columns, changed, tools.defaults));
  return result;
}

/** The time when the first value of a row expires. */
export function firstValueExpiry(metadata: TableMetadata, row: StoredRow, now: number, tools: ColumnTtlTools): number | undefined {
  let first: number | undefined;
  for (const { expiresAt } of replaceableValues(metadata, row, now, tools)) {
    if (expiresAt !== undefined) first = Math.min(first ?? expiresAt, expiresAt);
  }
  return first;
}
