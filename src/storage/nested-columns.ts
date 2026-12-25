import { ClickHouseError } from '../error-definitions.js';
import { arrayElementDataType, isArrayDataType, type ColumnDefinition, type ColumnValue, type DataType } from './types.js';

/** The Array columns with the same name before the first dot. They are the fields of one Nested column, so their arrays have the same size. */
export type NestedGroups = ReadonlyMap<string, readonly ColumnDefinition[]>;

export function nestedGroups(columns: readonly ColumnDefinition[]): NestedGroups {
  const groups = new Map<string, ColumnDefinition[]>();
  for (const column of columns) {
    const dot = column.name.indexOf('.');
    if (dot <= 0 || column.defaultKind === 'ALIAS' || !isArrayDataType(column.type)) continue;
    const name = column.name.slice(0, dot);
    groups.set(name, [...groups.get(name) ?? [], column]);
  }
  return new Map([...groups].filter(([, fields]) => fields.length > 1));
}

/** Gives fields without a value and without a default expression as many elements as the other fields of their Nested column have. */
export function fillNestedColumns(
  groups: NestedGroups, row: Record<string, ColumnValue>, missing: readonly string[], defaultValue: (type: DataType) => ColumnValue,
): void {
  for (const fields of groups.values()) {
    const known = fields.find(({ name }) => !missing.includes(name) && Array.isArray(row[name]));
    if (known === undefined) continue;
    const { length } = row[known.name] as readonly unknown[];
    if (length === 0) continue;
    for (const { name, type, defaultExpression } of fields) {
      if (defaultExpression !== undefined || !missing.includes(name) || !isArrayDataType(type)) continue;
      const element = defaultValue(arrayElementDataType(type));
      row[name] = Array.from({ length }, () => element) as ColumnValue;
    }
  }
}

export function checkNestedColumns(groups: NestedGroups, rows: readonly Readonly<Record<string, ColumnValue>>[]): void {
  for (const [nested, fields] of groups) {
    const [first, ...others] = fields;
    for (const row of rows) {
      const { length } = row[first!.name] as readonly unknown[];
      const other = others.find(({ name }) => (row[name] as readonly unknown[]).length !== length);
      if (other === undefined) continue;
      throw new ClickHouseError('SIZES_OF_ARRAYS_DONT_MATCH', `Elements '${first!.name}' and '${other.name}' of Nested data structure ` +
        `'${nested}' (Array columns) have different array sizes`);
    }
  }
}

/** The columns among `names` whose array sizes depend on a field that is not among them, so that they cannot be missing in parts. */
export function sizedByNested(columns: readonly ColumnDefinition[], names: ReadonlySet<string>): ReadonlySet<string> {
  return new Set([...nestedGroups(columns).values()].filter((fields) => fields.some(({ name }) => !names.has(name)))
    .flatMap((fields) => fields.filter(({ name, defaultExpression }) => names.has(name) && defaultExpression === undefined).map(({ name }) => name)));
}
