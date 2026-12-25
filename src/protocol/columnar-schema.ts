import * as arrow from 'apache-arrow';
import { readParquet } from 'parquet-wasm';
import { parseDataType } from '../sql/parser.js';
import { isDataType, type ColumnDefinition, type DataType } from '../storage/types.js';
import './arrow-ipc.js';

function fieldType(field: arrow.Field, nullable = field.nullable): DataType {
  const type = field.type;
  const extension = field.metadata.get('ARROW:extension:name');
  const extensionType = field.metadata.get('ARROW:extension:metadata');
  if (extension === 'clickhouse.opaque' && extensionType === 'Nothing') return 'Nullable(String)';
  if (extension === 'clickhouse.opaque' && extensionType !== undefined && isDataType(extensionType)) return extensionType;
  if (extension === 'arrow.uuid') return nullable ? 'Nullable(UUID)' : 'UUID';
  let name: string;
  if (arrow.DataType.isInt(type)) name = (type.isSigned ? 'Int' : 'UInt') + type.bitWidth;
  else if (arrow.DataType.isFloat(type)) name = type.precision === arrow.Precision.DOUBLE ? 'Float64' : 'Float32';
  else if (arrow.DataType.isBool(type)) name = 'Bool';
  else if (arrow.DataType.isUtf8(type) || arrow.DataType.isLargeUtf8(type) || arrow.DataType.isBinary(type) ||
      arrow.DataType.isLargeBinary(type) || arrow.DataType.isBinaryView(type)) name = 'String';
  else if (arrow.DataType.isFixedSizeBinary(type)) name = 'FixedString(' + type.byteWidth + ')';
  else if (arrow.DataType.isDecimal(type)) name = 'Decimal(' + type.precision + ', ' + type.scale + ')';
  else if (arrow.DataType.isDate(type)) name = 'Date32';
  else if (arrow.DataType.isTimestamp(type)) {
    const precision = type.unit * 3;
    const zone = type.timezone ? ", '" + type.timezone.replaceAll("'", "\\'") + "'" : '';
    name = 'DateTime64(' + precision + zone + ')';
  } else if (arrow.DataType.isTime(type)) name = type.unit === 0 ? 'Time' : 'Time64(' + type.unit * 3 + ')';
  else if (arrow.DataType.isList(type) || arrow.DataType.isLargeList(type) || arrow.DataType.isFixedSizeList(type)) {
    return parseDataType('Array(' + fieldType(type.children[0]!) + ')');
  } else if (arrow.DataType.isMap(type)) {
    const children = type.childType.children;
    return parseDataType('Map(' + fieldType(children[0]!, false) + ', ' + fieldType(children[1]!) + ')');
  } else if (arrow.DataType.isStruct(type)) {
    const fields = type.children.map((child) => '`' + child.name.replaceAll('`', '\\`') + '` ' + fieldType(child));
    return parseDataType('Tuple(' + fields.join(', ') + ')');
  } else if (arrow.DataType.isDictionary(type)) {
    const value = fieldType(new arrow.Field('value', type.dictionary, false), false);
    return parseDataType('LowCardinality(' + (nullable ? 'Nullable(' + value + ')' : value) + ')');
  } else if (arrow.DataType.isNull(type)) return 'Nullable(String)';
  else throw new Error('Unsupported Arrow schema type ' + type);
  return parseDataType(nullable ? 'Nullable(' + name + ')' : name);
}

export function columnarFileSchema(data: Buffer, format: string): readonly ColumnDefinition[] {
  let table: arrow.Table;
  try {
    const ipc = format === 'PARQUET' ? readParquet(data).intoIPCStream() : data;
    table = arrow.tableFromIPC(Uint8Array.from(ipc));
  } catch (error) {
    throw new Error('Invalid ' + format + ' input: ' + (error instanceof Error ? error.message : String(error)));
  }
  return table.schema.fields.map((field) => ({ name: field.name, type: fieldType(field) }));
}
