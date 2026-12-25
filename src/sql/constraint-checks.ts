import { ClickHouseError } from '../error-definitions.js';
import { formatClickHouseText } from '../storage/clickhouse-text.js';
import { textBytes } from '../storage/text-tokenizer.js';
import {
  arrayElementDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  mapKeyValueDataTypes, tupleFields, type ColumnValue, type DataType, type TableMetadata,
} from '../storage/types.js';
import type { Expression } from './ast.js';
import { expressionText, forceQuoteName } from './definition-text.js';
import type { ExpressionTools } from './table-definition.js';

type StoredRow = Readonly<Record<string, ColumnValue>>;

export interface ConstraintTools extends ExpressionTools {
  evaluate(expression: Expression, row: StoredRow, types: ReadonlyMap<string, DataType>): unknown;
}

const PLAIN_NUMBER = /^(?:U?Int(?:8|16|32|64)|Float32|Float64|BFloat16)$/;

/** A value as the messages of the server show it. */
function valueText(value: unknown, type: DataType): string {
  if (value === null || value === undefined) return 'NULL';
  if (isLowCardinalityDataType(type)) return valueText(value, type.slice('LowCardinality('.length, -1) as DataType);
  if (isNullableDataType(type)) return valueText(value, type.slice('Nullable('.length, -1) as DataType);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (isArrayDataType(type) && Array.isArray(value)) {
    return `[${value.map((item) => valueText(item, arrayElementDataType(type))).join(', ')}]`;
  }
  if (isTupleDataType(type) && Array.isArray(value)) {
    return `(${tupleFields(type).map((field, index) => valueText(value[index], field.type)).join(', ')})`;
  }
  if (isMapDataType(type) && Array.isArray(value)) {
    const [key, item] = mapKeyValueDataTypes(type);
    return `[${(value as readonly (readonly unknown[])[]).map((pair) => `(${valueText(pair[0], key)}, ${valueText(pair[1], item)})`).join(', ')}]`;
  }
  // Dates and enums are numbers in the messages, everything that needs more than 64 bits or a scale is quoted text.
  if (typeof value === 'number' || PLAIN_NUMBER.test(type)) return String(value);
  if (typeof value === 'string' || value instanceof Uint8Array) return `'${textBytes(value).toString('utf8')}'`;
  return `'${formatClickHouseText(value, type, false).toString('utf8')}'`;
}

/** Checks the CHECK constraints of a table for rows that an INSERT is about to write. */
export function checkRowConstraints(metadata: TableMetadata, rows: readonly StoredRow[], tools: ConstraintTools): void {
  const constraints = metadata.description?.constraints?.filter(({ kind }) => kind === 'CHECK') ?? [];
  if (constraints.length === 0 || rows.length === 0) return;
  const types = new Map(metadata.columns.map((column) => [column.name, column.type]));
  for (const { name, expression: sql } of constraints) {
    const expression = tools.parse(sql);
    const type = tools.type(expression, types);
    const plain = type?.replace(/^LowCardinality\((.*)\)$/, '$1').replace(/^Nullable\((.*)\)$/, '$1');
    if (plain !== 'UInt8' && plain !== 'Bool') {
      throw new ClickHouseError('UNSUPPORTED_METHOD', `Constraint ${forceQuoteName(name)} does not return a value of type UInt8`);
    }
    const violated = () => `Constraint ${forceQuoteName(name)} for table ${metadata.database}.${metadata.name} ` +
      `${metadata.description?.uuid === undefined ? '' : `(${metadata.description.uuid}) `}is violated`;
    const values = rows.map((row) => tools.evaluate(expression, row, types));
    if (values.includes(null)) {
      throw new ClickHouseError('VIOLATED_CONSTRAINT',
        `${violated()}. Expression: (${expressionText(sql)}).Constraint expression returns nullable column that contains null value`);
    }
    const index = values.findIndex((value) => Number(value) !== 1);
    if (index < 0) continue;
    const read = new Set(tools.columns(expression, types));
    const shown = metadata.columns.filter((column) => read.has(column.name))
      .map((column) => `${column.name} = ${valueText(rows[index]![column.name], column.type)}`);
    throw new ClickHouseError('VIOLATED_CONSTRAINT', `${violated()} at row ${index + 1}. Expression: (${expressionText(sql)}).` +
      (shown.length === 0 ? '' : ` Column values: ${shown.join(', ')}`));
  }
}
