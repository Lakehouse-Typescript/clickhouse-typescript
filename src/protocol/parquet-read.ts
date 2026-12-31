import * as arrow from 'arrow-typescript';
import { readParquetLayout, type ParquetFileLayout } from 'parquet-typescript';
import { parquetReadBuffer, parquetReadChunks, parquetSchema, type parquetTypes } from 'parquet-typescript/internal';

type Node = ParquetFileLayout['tree'];
interface Plan {
  field: arrow.Field;
  decode(value: unknown): unknown;
}

function decimalCoefficient(value: unknown): bigint {
  if (!(value instanceof Uint8Array)) { return BigInt(value as number | bigint); }
  if (value.length === 0) { throw new Error('Empty Parquet decimal'); }
  let result = value[0]! & 128 ? -1n : 0n;
  for (const byte of value) { result = (result << 8n) | BigInt(byte); }
  return result;
}

function mapDecoder(group: string, key: Plan, value: Plan): Plan['decode'] {
  const pair = (k: unknown, v: unknown) => {
    if (k == null || v === undefined || v === null && !value.field.nullable) {
      throw new Error('Incomplete Parquet map entry');
    }
    return [key.decode(k), value.decode(v)];
  };
  const entry = (item: unknown) => {
    if (Array.isArray(item)) { return pair(item[0], item[1]); }
    if (!item || typeof item !== 'object') { throw new Error('Invalid Parquet map entry'); }
    const row = item as Record<string, unknown>;
    return pair(row[key.field.name], row[value.field.name]);
  };
  return data => {
    if (data instanceof Map) { return Array.from(data, entry); }
    if (Array.isArray(data)) { return data.map(entry); }
    if (!data || typeof data !== 'object') { throw new Error('Invalid Parquet map'); }

    // Nested maps use a repeated group of records. Keep entry order and duplicate keys.
    const record = data as Record<string, unknown>;
    const entries = record[group];
    if (Array.isArray(entries) && (group !== 'pairs' || !entries.length || Object.hasOwn(entries[0], key.field.name))) {
      return entries.map(entry);
    }
    // Primitive columns can instead supply alternating keys and values.
    const flat = record.pairs;
    if (!Array.isArray(flat)) { throw new Error('Invalid Parquet map'); }
    if (flat.length % 2 !== 0) { throw new Error('Incomplete Parquet map entry'); }
    return Array.from({ length: flat.length / 2 }, (_, i) => pair(flat[2 * i], flat[2 * i + 1]));
  };
}

const identity = (value: unknown) => value;

type FieldPlan = (type: arrow.DataType, convert?: (value: unknown) => unknown, metadata?: arrow.Field['metadata']) => Plan;

function column(node: Node, hint?: arrow.Field): Plan {
  const { element, children } = node;
  const { name, type, logical_type: logical, converted_type: converted } = element;
  const annotation = logical?.type ?? converted;
  const nullable = element.repetition_type === 'OPTIONAL';
  const field: FieldPlan = (type, convert, metadata) => ({
    field: arrow.field(name, type, nullable, metadata),
    decode: convert ? value => value == null ? null : convert(value) : identity,
  });
  const original = typeof hint?.type === 'object' ? hint.type : undefined;
  if (annotation === 'LIST') {
    const child = parquetSchema.parquetListElement(node);
    if (!child) { throw new Error('Invalid Parquet list'); }
    const item = column(child, original && 'child' in original ? original.child : undefined);
    return field({ kind: 'list', child: item.field }, value => (value as unknown[]).map(item.decode));
  }
  if (annotation === 'MAP') {
    const group = children[0];
    const [key, value] = group?.children ?? [];
    if (!group || !key || !value) { throw new Error('Invalid Parquet map'); }
    const entry = original?.kind === 'map' ? original.child.type : undefined;
    const hints = typeof entry === 'object' && entry.kind === 'struct' ? entry.fields : [];
    const k = column(key, hints[0]);
    const v = column(value, hints[1]);
    return field({
      kind: 'map', keysSorted: false,
      child: arrow.field('entries', arrow.struct([k.field, v.field]), false),
    }, mapDecoder(group.element.name, k, v));
  }
  if (type === undefined) {
    const fields = children.map(child => column(child, original?.kind === 'struct' ?
      original.fields.find(f => f.name === child.element.name) : undefined));
    return field(arrow.struct(fields.map(p => p.field)), value =>
      Object.fromEntries(fields.map(p => [p.field.name, p.decode((value as Record<string, unknown>)[p.field.name])])));
  }
  return annotatedColumn(element, field) ?? temporalColumn(element, field, hint) ?? physicalColumn(element, field, hint);
}

function annotatedColumn(element: Node['element'], field: FieldPlan): Plan | undefined {
  const logical = element.logical_type;
  const annotation = logical?.type ?? element.converted_type;
  if (annotation === 'DECIMAL') {
    const decimal = logical?.type === 'DECIMAL' ? logical : element;
    const { precision, scale } = decimal;
    if (precision === undefined || scale === undefined) { throw new Error('Missing Parquet decimal precision or scale'); }
    return field(arrow.decimal(precision, scale, precision > 38 ? 256 : 128), decimalCoefficient);
  }
  if (annotation === 'DATE') { return field('date32'); }
  if (annotation === 'NULL') { return field('null'); }
  if (annotation === 'FLOAT16') { return field('float16'); }
  if (annotation === 'STRING' || annotation === 'UTF8' || annotation === 'JSON') { return field('utf8'); }
  if (annotation === 'UUID') {
    return field({ kind: 'fixedSizeBinary', byteWidth: 16 },
      value => value instanceof Uint8Array ? value : Buffer.from(String(value).replaceAll('-', ''), 'hex'),
      { 'ARROW:extension:name': 'arrow.uuid', 'ARROW:extension:metadata': '' });
  }
  return undefined;
}

const timeUnits = { NANOS: 'ns', MICROS: 'us', MILLIS: 'ms' } as const;

// INT96 has no timezone or precision metadata of its own.
function int96Column(field: FieldPlan, original: arrow.DataType | undefined): Plan {
  if (typeof original !== 'object' || original.kind !== 'timestamp') {
    return field(arrow.timestamp('ns'));
  }
  const factor = { s: 1_000_000_000n, ms: 1_000_000n, us: 1_000n, ns: 1n }[original.unit];
  return field(original, factor === 1n ? undefined : value => (value as bigint) / factor);
}

function temporalColumn(element: Node['element'], field: FieldPlan, hint?: arrow.Field): Plan | undefined {
  const { type, converted_type: converted, logical_type: logical } = element;
  const original = hint?.type;
  if (type === 'INT96') { return int96Column(field, original); }
  if (logical?.type === 'TIMESTAMP' || converted === 'TIMESTAMP_MILLIS' || converted === 'TIMESTAMP_MICROS') {
    const legacy = converted === 'TIMESTAMP_MILLIS' ? 'ms' : 'us';
    const unit = logical?.type === 'TIMESTAMP' ? timeUnits[logical.unit] : legacy;
    const utc = logical?.type !== 'TIMESTAMP' || logical.isAdjustedToUTC;
    const zone = typeof original === 'object' && original.kind === 'timestamp' ? original.timezone : undefined;
    return field(arrow.timestamp(unit, utc ? zone ?? 'UTC' : undefined));
  }
  if (logical?.type === 'TIME' || converted === 'TIME_MILLIS' || converted === 'TIME_MICROS') {
    const legacy = converted === 'TIME_MILLIS' ? 'ms' : 'us';
    return field({ kind: 'time', unit: logical?.type === 'TIME' ? timeUnits[logical.unit] : legacy });
  }
  return undefined;
}

function integerType(element: Node['element']): arrow.DataType {
  const { type, logical_type: logical, converted_type: converted } = element;
  const legacy = /^(U?)INT_(8|16|32|64)$/.exec(converted ?? '');
  const width = logical?.type === 'INTEGER' ? logical.bitWidth : Number(legacy?.[2] ?? type?.slice(3));
  const unsigned = logical?.type === 'INTEGER' ? !logical.isSigned : legacy?.[1] === 'U';
  if (![8, 16, 32, 64].includes(width)) { throw new Error('Invalid Parquet integer width'); }
  return ((unsigned ? 'uint' : 'int') + width) as arrow.DataType;
}

function physicalColumn(element: Node['element'], field: FieldPlan, hint?: arrow.Field): Plan {
  const { name, type } = element;
  const original = typeof hint?.type === 'object' ? hint.type : undefined;
  if (type === 'INT32' || type === 'INT64') { return field(integerType(element)); }
  if (type === 'BOOLEAN') { return field('bool'); }
  if (type === 'FLOAT') { return field('float32'); }
  if (type === 'DOUBLE') { return field('float64'); }
  if (type === 'BYTE_ARRAY') { return field('binary', undefined, hint?.type === 'binary' ? hint.metadata : undefined); }
  if (type === 'FIXED_LEN_BYTE_ARRAY' && element.type_length) {
    const compatible = original?.kind === 'fixedSizeBinary' && original.byteWidth === element.type_length;
    return field({ kind: 'fixedSizeBinary', byteWidth: element.type_length }, undefined, compatible ? hint?.metadata : undefined);
  }
  throw new Error('Unsupported Parquet column ' + name);
}

function arrowHints(layout: ParquetFileLayout): ReadonlyMap<string, arrow.Field> {
  const encoded = layout.metadata.key_value_metadata?.find(entry => entry.key === 'ARROW:schema')?.value;
  if (encoded) {
    try {
      const frame = Buffer.from(encoded, 'base64');
      const size = frame.readUInt32LE(0) === 0xffff_ffff ? frame.readUInt32LE(4) + 8 : frame.readUInt32LE(0) + 4;
      if (frame.length === size) {
        return new Map(arrow.tableFromIPC(frame).schema.fields.map(f => [f.name, f]));
      }
    } catch {
      // Optional metadata can use Arrow types outside the local IPC reader's supported set.
    }
  }
  return new Map();
}

function recordBatches(
  schema: arrow.Schema, plans: Plan[], columns: parquetTypes.ColumnData[][], count: number,
): arrow.RecordBatch[] {
  const first = columns[0]!;
  let aligned = true;
  for (const [i, parts] of columns.entries()) {
    let end = 0;
    for (const [j, chunk] of parts.entries()) {
      if (chunk.rowStart !== end || chunk.rowEnd - end !== chunk.columnData.length) {
        throw new Error('Invalid Parquet column boundaries for ' + plans[i]!.field.name);
      }
      end = chunk.rowEnd;
      if (end !== first[j]?.rowEnd) { aligned = false; }
    }
    if (end !== count) { throw new Error('Incomplete Parquet column ' + plans[i]!.field.name); }
    if (parts.length !== first.length) { aligned = false; }
  }
  // Keep aligned groups as batches so Arrow can reuse primitive typed arrays.
  if (aligned) {
    return first.map(({ rowStart, rowEnd }, j) => {
      const vectors = plans.map(({ field, decode }, i) => {
        const data = columns[i]![j]!.columnData;
        return arrow.vectorFromArray(decode === identity ? data : Array.from<unknown, unknown>(data, decode), field.type);
      });
      return new arrow.RecordBatch(schema, vectors, rowEnd - rowStart);
    });
  }
  // Page boundaries can differ across columns within a row group.
  const vectors = plans.map(({ field, decode }, i) => {
    const values: unknown[] = [];
    for (const chunk of columns[i]!) {
      for (const value of chunk.columnData) { values.push(decode(value)); }
    }
    return arrow.vectorFromArray(values, field.type);
  });
  return [new arrow.RecordBatch(schema, vectors, count)];
}

interface ReadOptions {
  schemaOnly?: boolean;
  columns?: readonly string[];
  caseInsensitiveColumnMatching?: boolean | undefined;
}

export async function readTable(input: Uint8Array, options: ReadOptions = {}): Promise<arrow.Table> {
  if (!input.byteLength) { throw new Error('Invalid Parquet input: empty file'); }
  try {
    const layout = await readParquetLayout(input);
    const hints = arrowHints(layout);
    const normalize = (name: string) => options.caseInsensitiveColumnMatching ? name.toLowerCase() : name;
    const selected = options.columns && new Set(options.columns.map(normalize));
    const plans = layout.tree.children
      .filter(node => !selected || selected.has(normalize(node.element.name)))
      .map(node => column(node, hints.get(node.element.name)));
    const schema = arrow.schema(plans.map(p => p.field));
    if (options.schemaOnly || !layout.metadata.num_rows) { return new arrow.Table(schema, []); }
    const count = Number(layout.metadata.num_rows);
    if (!Number.isSafeInteger(count) || count < 0) { throw new Error('Invalid Parquet row count'); }
    if (!plans.length) { return new arrow.Table(schema, [new arrow.RecordBatch(schema, [], count)]); }
    const chunks = await parquetReadChunks.readParquetChunks({
      columns: plans.map(({ field }) => field.name),
      file: parquetReadBuffer.parquetBytesBuffer(input), metadata: layout.metadata,
    });
    const columns = plans.map(({ field }) => chunks.get(field.name) ?? []);
    return new arrow.Table(schema, recordBatches(schema, plans, columns, count));
  } catch (error) {
    throw new Error('Invalid Parquet input: ' + (error instanceof Error ? error.message : String(error)));
  }
}
