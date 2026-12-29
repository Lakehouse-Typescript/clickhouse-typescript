import * as arrow from 'arrow-typescript';
import {
  parquetThrift, type parquetTypes, parquetWriteByte, parquetWriteCompression, parquetWriteFile, parquetWriteFragments,
} from 'parquet-typescript/internal';
import type { ColumnarOutputSettings } from './columnar.js';

type Element = parquetTypes.SchemaElement;
type Conversion = (value: unknown) => unknown;
interface ColumnPlan {
  schema: Element[];
  encode: Conversion;
}

const codecs = new Map([
  ['none', 'uncompressed'], ['snappy', 'snappy'], ['gzip', 'gzip'], ['brotli', 'brotli'],
  ['lz4', 'lz4_raw'], ['zstd', 'zstd'],
]);

function plan(field: arrow.Field): ColumnPlan {
  const { name, type } = field;
  const base: Element = { name, repetition_type: field.nullable || type === 'null' ? 'OPTIONAL' : 'REQUIRED' };
  const column = (element: Omit<Element, 'name'>, convert?: Conversion, children: Element[] = []): ColumnPlan => ({
    schema: [{ ...base, ...element }, ...children],
    encode: convert ? value => value == null ? null : convert(value) : value => value,
  });

  if (typeof type === 'string') {
    return primitiveColumn(type, column);
  }
  switch (type.kind) {
    case 'fixedSizeBinary': return column({ type: 'FIXED_LEN_BYTE_ARRAY', type_length: type.byteWidth });
    case 'timestamp': {
      const unit = ({ s: 'MILLIS', ms: 'MILLIS', us: 'MICROS', ns: 'NANOS' } as const)[type.unit];
      return column({
        type: 'INT64', logical_type: { type: 'TIMESTAMP', unit, isAdjustedToUTC: !!type.timezone },
        ...(unit === 'NANOS' || !type.timezone ? {} : { converted_type: unit === 'MICROS' ? 'TIMESTAMP_MICROS' : 'TIMESTAMP_MILLIS' }),
      }, type.unit === 's' ? value => (value as bigint) * 1000n : undefined);
    }
    case 'decimal': {
      const { precision, scale } = type;
      // Include the sign bit and use the smallest legal two's-complement byte width.
      const width = Math.ceil(((10n ** BigInt(precision) - 1n).toString(2).length + 1) / 8);
      return column({
        type: 'FIXED_LEN_BYTE_ARRAY', type_length: width, precision, scale,
        logical_type: { type: 'DECIMAL', precision, scale }, converted_type: 'DECIMAL',
      });
    }
    case 'list': case 'largeList': case 'fixedSizeList': {
      const item = plan({ ...type.child, name: 'element' });
      return column({ num_children: 1, logical_type: { type: 'LIST' }, converted_type: 'LIST' },
        value => (value as unknown[]).map(item.encode),
        [{ name: 'list', repetition_type: 'REPEATED', num_children: 1 }, ...item.schema]);
    }
    case 'struct': {
      const parts = type.fields.map(child => ({ name: child.name, ...plan(child) }));
      return column({ num_children: parts.length },
        value => Object.fromEntries(parts.map(p => [p.name, p.encode((value as Record<string, unknown>)[p.name])])),
        parts.flatMap(p => p.schema));
    }
    case 'map': {
      const pair = type.child.type;
      if (typeof pair !== 'object' || pair.kind !== 'struct' || pair.fields.length !== 2) { throw new Error('Invalid Arrow map'); }
      const key = plan({ ...pair.fields[0]!, name: 'key', nullable: false });
      const item = plan({ ...pair.fields[1]!, name: 'value' });
      return column({ num_children: 1, logical_type: { type: 'MAP' }, converted_type: 'MAP' },
        value => (value as [unknown, unknown][]).map(([k, v]) => ({ key: key.encode(k), value: item.encode(v) })),
        [{ name: 'key_value', repetition_type: 'REPEATED', num_children: 2 }, ...key.schema, ...item.schema]);
    }
  }
  throw new Error('Unsupported Parquet output type for ' + name);
}

type PrimitiveColumn = (element: Omit<Element, 'name'>, convert?: Conversion) => ColumnPlan;

function primitiveColumn(type: arrow.Primitive, column: PrimitiveColumn): ColumnPlan {
  const int = /^(u?)int(8|16|32|64)$/.exec(type);
  if (int) {
    const bitWidth = Number(int[2]) as 8 | 16 | 32 | 64;
    const isSigned = int[1] !== 'u';
    // The physical INT32 and INT64 encoders take signed two's-complement words.
    let convert: Conversion | undefined;
    if (!isSigned && bitWidth === 64) { convert = value => BigInt.asIntN(64, value as bigint); }
    if (!isSigned && bitWidth === 32) { convert = value => Number(value) | 0; }
    return column({
      type: bitWidth === 64 ? 'INT64' : 'INT32',
      logical_type: { type: 'INTEGER', bitWidth, isSigned },
      converted_type: `${isSigned ? 'INT' : 'UINT'}_${bitWidth}`,
    }, convert);
  }
  switch (type) {
    case 'null': return column({ type: 'INT32', logical_type: { type: 'NULL' } });
    case 'bool': return column({ type: 'BOOLEAN' });
    case 'float32': return column({ type: 'FLOAT' });
    case 'float64': return column({ type: 'DOUBLE' });
    case 'binary': case 'largeBinary': return column({ type: 'BYTE_ARRAY' });
    case 'utf8': case 'largeUtf8':
      return column({ type: 'BYTE_ARRAY', logical_type: { type: 'STRING' }, converted_type: 'UTF8' },
        value => Buffer.from(value as string));
    case 'date32':
      return column({ type: 'INT32', logical_type: { type: 'DATE' }, converted_type: 'DATE' });
  }
  throw new Error('Unsupported Parquet output type ' + type);
}

// The original 0.4.0 writer tags an empty row_groups list as list<byte>.
// Locate it relative to our first key, so arbitrary bytes in column names are safe.
function checkEmptyFooter(data: Buffer): void {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const offset = data.length - 8 - data.readUInt32LE(data.length - 8);
  const footer = parquetThrift.readCompactStruct({ view, offset });
  const key = parquetThrift.wireStructures(footer.field_5, 'key_value_metadata')[0]?.field_1;
  if (!(key instanceof Uint8Array) || footer.field_3 !== 0n || parquetThrift.wireList(footer.field_4)?.length !== 0) { return; }
  const end = key.byteOffset - data.byteOffset;
  // num_rows = 0, row_groups = [], key_value_metadata = [{key: "ARROW:schema", ...}]
  if (data.subarray(end - 8, end).equals(Buffer.from([0x16, 0, 0x19, 3, 0x19, 0x1c, 0x18, 12]))) {
    data[end - 5] = 12; // Compact Protocol struct
  }
}

export function writeTable(table: arrow.Table, settings: ColumnarOutputSettings): Buffer {
  const codec = codecs.get(settings.compression ?? 'zstd');
  if (!codec) { throw new Error('Invalid Parquet compression method ' + settings.compression); }
  const properties: Record<string, string> = { 'write.parquet.compression-codec': codec };
  if (settings.dataPageSize && settings.dataPageSize > 0) { properties['write.parquet.page-size-bytes'] = String(settings.dataPageSize); }
  const plans = table.schema.fields.map(plan);
  const schema: Element[] = [{ name: 'schema', num_children: plans.length }, ...plans.flatMap(p => p.schema)];
  const leaves = schema.filter(element => element.type);
  const output = new parquetWriteByte.ByteWriter();
  // The standard Arrow schema message preserves timezone names absent from Parquet timestamps.
  const message = arrow.tableToIPC(new arrow.Table(table.schema, []), 'stream').subarray(0, -8);
  const writer = new parquetWriteFile.ParquetWriter({
    writer: output, schema, ...parquetWriteCompression.parquetWriteCompression(properties, false).file,
    kvMetadata: [{ key: 'ARROW:schema', value: Buffer.from(message).toString('base64') }],
  });
  for (const batch of table.batches) {
    const groupSize = settings.rowGroupSize && settings.rowGroupSize > 0 ? settings.rowGroupSize : batch.numRows;
    for (let start = 0; start < batch.numRows; start += groupSize) {
      const count = Math.min(groupSize, batch.numRows - start);
      const columns = batch.columns.map((vector, i) => {
        const { encode } = plans[i]!;
        const data = new Array<unknown>(count);
        for (let j = 0; j < count; j++) { data[j] = encode(vector.get(start + j)); }
        return { name: table.schema.fields[i]!.name, data };
      });
      const group = parquetWriteFragments.encodeColumnFragment({ schema, columns, count, properties });
      // Older writers compare signed words. An inverted unsigned range would
      // cause predicate pushdown to skip matching rows. Keep the null count.
      group.group.columns.forEach(({ meta_data }, i) => {
        const type = leaves[i]!.logical_type;
        const stats = meta_data.statistics;
        if (type?.type !== 'INTEGER' || type.isSigned || !stats) { return; }
        const { min_value: min, max_value: max } = stats;
        if ((typeof min === 'bigint' || typeof min === 'number') && min < 0 &&
            (typeof max === 'bigint' || typeof max === 'number') && max >= 0) {
          meta_data.statistics = { null_count: stats.null_count };
        }
      });
      parquetWriteFragments.appendColumnFragments(writer, [group], count, BigInt(group.bytes.length), false);
    }
  }
  parquetWriteFragments.finishParquetFile(writer, [], properties);
  const data = Buffer.from(output.takeBuffer());
  if (!table.numRows) { checkEmptyFooter(data); }
  return data;
}
