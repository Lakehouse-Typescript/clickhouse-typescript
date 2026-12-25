import { parseJsonDataTypeOptions } from '../storage/json-data.js';
import {
  arrayElementDataType, isArrayDataType, isMapDataType, isTupleDataType, isVariantDataType, mapKeyValueDataTypes, tupleFields, variantDataTypes,
  type ColumnDefinition, type DataType,
} from '../storage/types.js';
import { columnCodecText, columnDefaultKind, columnDefaultText } from './create-table-text.js';
import { expressionText, prettyTypeText, quoteName } from './definition-text.js';
import { typeText } from './type-text.js';

export interface DescribedColumn extends ColumnDefinition {
  readonly virtual?: true;
}

interface DescribeResult {
  readonly columns: readonly string[];
  readonly columnTypes: readonly DataType[];
  readonly rows: readonly Readonly<Record<string, string | number>>[];
  readonly kind: 'rows';
}

const VIRTUAL_COLUMN_COMMENTS: Readonly<Record<string, string>> = {
  _part: 'Name of part',
  _part_index: 'Sequential index of the part in the query result',
  _part_starting_offset: 'Cumulative starting row of the part in the query result',
  _part_uuid: 'Unique part identifier (if enabled MergeTree setting assign_part_uuids)',
  _partition_id: 'Name of partition',
  _partition_value: 'Value (a tuple) of a PARTITION BY expression',
  _sample_factor: 'Sample factor (from the query)',
  _part_offset: 'Number of row in the part',
  _part_granule_offset: 'Number of granule in the part',
  _part_data_version: 'Data version of part (either min block number or mutation version)',
  _disk_name: 'Disk name',
  _distance: 'Pre-computed distance for vector search queries',
  _row_exists: 'Persisted mask created by lightweight delete that show whether row exists or is deleted',
  _block_number: 'Persisted original number of block that was assigned at insert',
  _block_offset: 'Persisted original number of row in block that was assigned at insert',
};
const VIRTUAL_COLUMN_CODECS: Readonly<Record<string, string>> = { _block_number: 'Delta, LZ4', _block_offset: 'Delta, LZ4' };

/** The result of DESCRIBE TABLE. `settings` are those of the query. */
export function describeColumns(columns: readonly DescribedColumn[], settings: ReadonlyMap<string, unknown>): DescribeResult {
  const compact = settings.get('describe_compact_output') === true;
  const withSubcolumns = settings.get('describe_include_subcolumns') === true;
  const withVirtual = settings.get('describe_include_virtual_columns') === true;
  const isPretty = settings.get('print_pretty_type_names') !== false;
  const flags = { ...(withSubcolumns ? { is_subcolumn: 0 } : {}), ...(withVirtual ? { is_virtual: 0 } : {}) };
  const row = (column: DescribedColumn, name: string, type: string, extra: Readonly<Record<string, number>>, isSubcolumn: boolean) => ({
    name,
    type: (isPretty ? prettyTypeText(type) : typeText(type)).replace(/\b(max_types|max_dynamic_paths|max_dynamic_types) = /g, '$1='),
    ...(compact ? {} : {
      default_type: isSubcolumn ? '' : columnDefaultKind(column),
      default_expression: isSubcolumn ? '' : columnDefaultText(column),
      comment: isSubcolumn ? '' : column.comment ?? (column.virtual === true ? VIRTUAL_COLUMN_COMMENTS[name] ?? '' : ''),
      codec_expression: column.virtual === true ? VIRTUAL_COLUMN_CODECS[name] ?? '' : columnCodecText(column),
      ttl_expression: column.ttlExpression === undefined ? '' : expressionText(column.ttlExpression),
    }),
    ...flags, ...extra,
  });
  const visible = columns.filter((column) => withVirtual || column.virtual !== true);
  const rows = visible.map((column) => row(column, column.name, column.type, column.virtual === true ? { is_virtual: 1 } : {}, false));
  if (withSubcolumns) {
    for (const column of visible) {
      rows.push(...typeSubcolumns(column.type).map(([name, type]) => row(column, `${column.name}.${name}`, type,
        { is_subcolumn: 1, ...(column.virtual === true ? { is_virtual: 1 } : {}) }, true)));
    }
  }
  const names = ['name', 'type', ...(compact ? [] : ['default_type', 'default_expression', 'comment', 'codec_expression', 'ttl_expression'])];
  return {
    columns: [...names, ...Object.keys(flags)],
    columnTypes: [...names.map(() => 'String' as const), ...Object.keys(flags).map(() => 'UInt8' as const)],
    rows, kind: 'rows',
  };
}

type Subcolumn = readonly [name: string, type: string];

/** The parts of a type that a query can read by name, such as `size0` of an array. */
export function typeSubcolumns(type: DataType, arrays = 0): readonly Subcolumn[] {
  const wrapped = (inner: readonly Subcolumn[], prefix: string, wrap: (type: string) => string): readonly Subcolumn[] =>
    inner.map(([name, subtype]) => [prefix + name, wrap(subtype)]);
  const nullable = /^Nullable\(([\s\S]*)\)$/.exec(type)?.[1];
  if (nullable !== undefined) {
    return [['null', 'UInt8'], ...wrapped(typeSubcolumns(nullable as DataType), '', (inner) => `Nullable(${inner})`)];
  }
  if (type === 'String') return [['size', 'UInt64']];
  if (isArrayDataType(type)) {
    const element = arrayElementDataType(type);
    return [[`size${arrays}`, 'UInt64'], ...wrapped(typeSubcolumns(element, arrays + 1), '', (inner) => `Array(${inner})`)];
  }
  if (isMapDataType(type)) {
    const [key, value] = mapKeyValueDataTypes(type);
    const parts: readonly (readonly [string, DataType])[] = [['keys', key], ['values', value]];
    return [['size0', 'UInt64'], ...parts.flatMap(([name, inner]) => [[name, `Array(${inner})`] as const,
      ...wrapped(typeSubcolumns(inner, 1), name + '.', (subtype) => `Array(${subtype})`)])];
  }
  if (isTupleDataType(type)) {
    return tupleFields(type).flatMap((field, index): readonly Subcolumn[] => {
      const name = field.name === undefined ? String(index + 1) : quoteName(field.name);
      return [[name, field.type], ...wrapped(typeSubcolumns(field.type, arrays), name + '.', (inner) => inner)];
    });
  }
  if (isVariantDataType(type)) {
    const alternatives = variantDataTypes(type);
    return [...alternatives.flatMap((alternative): readonly Subcolumn[] => [[alternative, `Nullable(${alternative})`],
      ...wrapped(typeSubcolumns(alternative), alternative + '.', (inner) => `Nullable(${inner})`)]),
    ...alternatives.map((alternative) => [`${alternative}.null`, 'UInt8'] as const)];
  }
  return parseJsonDataTypeOptions(type)?.typedPaths.map((path) => [path.path, path.type] as const) ?? [];
}
