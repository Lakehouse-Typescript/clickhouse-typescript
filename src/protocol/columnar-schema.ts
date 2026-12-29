import { decimalLayout, runValueField } from './arrow-layout.js';
import * as arrow from 'arrow-typescript';
import { parseDataType } from '../sql/parser.js';
import { isDataType, type ColumnDefinition, type DataType } from '../storage/types.js';

function fieldType(field: arrow.Field, nullable = field.nullable): DataType {
  const type = field.type;
  const run = runValueField(type);
  if (run) return fieldType(run, nullable || run.nullable);
  const extension = field.metadata['ARROW:extension:name'];
  const extensionType = field.metadata['ARROW:extension:metadata'];
  if (extension === 'clickhouse.opaque' && extensionType === 'Nothing') return 'Nullable(String)';
  if (extension === 'clickhouse.opaque' && extensionType !== undefined && isDataType(extensionType)) return extensionType;
  if (extension === 'arrow.uuid') return nullable ? 'Nullable(UUID)' : 'UUID';
  let name: string;
  if (typeof type === 'string') {
    if (/^u?int/.test(type)) name = type.replace(/^uint/, 'UInt').replace(/^int/, 'Int');
    else if (type.startsWith('float')) name = type === 'float64' ? 'Float64' : 'Float32';
    else if (type === 'bool') name = 'Bool';
    else if (type === 'null') return 'Nullable(String)';
    else if (type === 'date32' || type === 'date64') name = 'Date32';
    else name = 'String';
  } else if (type.kind === 'fixedSizeBinary') name = 'FixedString(' + type.byteWidth + ')';
  else if (type.kind === 'decimal') {
    const { precision, scale } = decimalLayout(type);
    name = 'Decimal(' + precision + ', ' + scale + ')';
  } else if (type.kind === 'timestamp') {
    const precision = ({ s: 0, ms: 3, us: 6, ns: 9 })[type.unit];
    const zone = type.timezone ? ", '" + type.timezone.replaceAll("'", "\\'") + "'" : '';
    name = 'DateTime64(' + precision + zone + ')';
  } else if (type.kind === 'time') {
    name = type.unit === 's' ? 'Time' : 'Time64(' + ({ ms: 3, us: 6, ns: 9 })[type.unit] + ')';
  } else if (type.kind === 'map') {
    const entries = type.child.type;
    if (typeof entries !== 'object' || entries.kind !== 'struct') throw new Error('Invalid map entries');
    return parseDataType('Map(' + fieldType(entries.fields[0]!, false) + ', ' + fieldType(entries.fields[1]!) + ')');
  } else if ('child' in type) {
    return parseDataType('Array(' + fieldType(type.child) + ')');
  } else if (type.kind === 'struct') {
    const fields = type.fields.map((child) => '`' + child.name.replaceAll('`', '\\`') + '` ' + fieldType(child));
    name = 'Tuple(' + fields.join(', ') + ')';
  } else throw new Error('Unsupported Arrow schema type ' + type.kind);
  return parseDataType(nullable ? 'Nullable(' + name + ')' : name);
}

export function columnarFileSchema(data: Buffer, format: string): readonly ColumnDefinition[] {
  let table: arrow.Table;
  try {
    table = arrow.tableFromIPC(Uint8Array.from(data));
  } catch (error) {
    throw new Error('Invalid ' + format + ' input: ' + (error instanceof Error ? error.message : String(error)));
  }
  return columnarTableSchema(table);
}

export function columnarTableSchema(table: arrow.Table): readonly ColumnDefinition[] {
  return table.schema.fields.map((field, i) => {
    const type = table.batches[0]?.columns[i] instanceof arrow.DictionaryVector
      ? parseDataType('LowCardinality(' + fieldType(field) + ')') : fieldType(field);
    return { name: field.name, type };
  });
}
