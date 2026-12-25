import { describeError } from '../error-classification.js';
import { ClickHouseError } from '../error-definitions.js';
import { ByteReader } from '../protocol/formats/input/byte-reader.js';
import { scaledText } from '../protocol/formats/input/numbers.js';
import { plainInputSettings } from '../protocol/formats/input/input-settings.js';
import { createTypeReader } from '../protocol/formats/input/type-input.js';
import { formatClickHouseText } from '../storage/clickhouse-text.js';
import { enumTypeInfo } from '../storage/enums.js';
import { expressionColumnName, stringLiteralName } from './column-names.js';
import { tokenize } from './lexer.js';
import {
  arrayElementDataType, baseDataType, dateTime64PrecisionOf, isArrayDataType, isLowCardinalityDataType, isMapDataType,
  isNullableDataType, isTupleDataType, lowCardinalityElementDataType, mapKeyValueDataTypes, tupleFields,
  type ColumnValue, type DataType,
} from '../storage/types.js';

export function missingQueryParameter(name: string): ClickHouseError {
  return new ClickHouseError('UNKNOWN_QUERY_PARAMETER', `Substitution \`${name}\` is not set`);
}

export function expandIdentifierQueryParameters(
  sql: string,
  parameters: ReadonlyMap<string, string>,
): string {
  const tokens = tokenize(sql);
  const replacements: { readonly start: number; readonly end: number; readonly text: string }[] = [];
  for (let index = 0; index + 4 < tokens.length; index += 1) {
    const opening = tokens[index]!;
    const name = tokens[index + 1]!;
    const colon = tokens[index + 2]!;
    const type = tokens[index + 3]!;
    const closing = tokens[index + 4]!;
    if (
      opening.kind !== 'symbol' || opening.text !== '{' ||
      name.kind !== 'word' || colon.kind !== 'symbol' || colon.text !== ':' ||
      type.kind !== 'word' || type.text.toLowerCase() !== 'identifier' ||
      closing.kind !== 'symbol' || closing.text !== '}'
    ) continue;
    const value = parameters.get(name.text);
    if (value === undefined) throw missingQueryParameter(name.text);
    if (value.length === 0) {
      throw new ClickHouseError('BAD_QUERY_PARAMETER', `Empty Identifier part after parameter \`${name.text}\` substitution`);
    }
    if (value.includes('\0')) throw new Error(`Invalid identifier value for query parameter '${name.text}'`);
    replacements.push({
      start: opening.position,
      end: closing.position + closing.text.length,
      text: `\`${value.replaceAll('`', '``')}\``,
    });
    index += 4;
  }
  if (replacements.length === 0) return sql;
  let result = sql;
  for (const replacement of replacements.reverse()) {
    result = `${result.slice(0, replacement.start)}${replacement.text}${result.slice(replacement.end)}`;
  }
  return result;
}

/** Reads the value of a query parameter as ClickHouse does: as one escaped field of the TSV format. */
export function parseQueryParameterValue(name: string, type: DataType, input: string, typeText?: string): ColumnValue {
  const text = Buffer.from(input, 'utf8');
  const reader = new ByteReader(text);
  let value: unknown;
  let position = 0;
  const shown = typeText ?? type;
  try {
    value = createTypeReader(type, plainInputSettings(), true).escaped(reader);
    position = reader.position;
  } catch (error) {
    const { name: errorName, message } = describeError(error);
    if (NUMBER_ERRORS.has(errorName) && !DATE_TYPE.test(type)) {
      position = 0;
      value = undefined;
    } else {
      throw new ClickHouseError(errorName === 'ATTEMPT_TO_READ_AFTER_EOF' && /Float/.test(type) ? 'CANNOT_PARSE_NUMBER' : errorName, `${message}: value ${input} cannot be parsed as ${shown} for query parameter '${name}'`);
    }
  }
  if (position < text.length || value === undefined) {
    throw new ClickHouseError('BAD_QUERY_PARAMETER', `Value ${input} cannot be parsed as ${shown} for query parameter '${name}' ` +
      `because it isn't parsed completely: only ${position} of ${text.length} bytes was parsed: ${text.subarray(0, position).toString('utf8')}`);
  }
  return value as ColumnValue;
}

const NUMBER_ERRORS: ReadonlySet<string> = new Set(['CANNOT_PARSE_NUMBER', 'CANNOT_PARSE_TEXT', 'CANNOT_PARSE_INPUT_ASSERTION_FAILED']);
const DATE_TYPE = /Float|Date|Time|Array|Tuple|Map|Enum|JSON/;

/** The value of a parameter as ClickHouse prints it in a column name. */
function constantName(value: unknown, type: DataType): string {
  if (value === null) return 'NULL';
  if (isLowCardinalityDataType(type)) return constantName(value, lowCardinalityElementDataType(type));
  if (isNullableDataType(type)) return constantName(value, type.slice('Nullable('.length, -1) as DataType);
  if (isArrayDataType(type) && Array.isArray(value)) {
    return `[${value.map((item) => constantName(item, arrayElementDataType(type))).join(', ')}]`;
  }
  if (isTupleDataType(type) && Array.isArray(value)) {
    const fields = tupleFields(type);
    return `(${value.map((item, index) => constantName(item, fields[index]!.type)).join(', ')})`;
  }
  if (isMapDataType(type) && Array.isArray(value)) {
    const parts = mapKeyValueDataTypes(type);
    return `[${(value as readonly (readonly unknown[])[]).map((entry) =>
      `(${entry.map((item, index) => constantName(item, parts[index]!)).join(', ')})`).join(', ')}]`;
  }
  const info = enumTypeInfo(type);
  if (info !== undefined) return String(typeof value === 'string' ? info.byName.get(value) : value);
  const base = baseDataType(type);
  if (typeof value === 'boolean') return `'${value}'`;
  if (base === 'DateTime64' && typeof value === 'bigint') return `'${scaledText(value, dateTime64PrecisionOf(type) ?? 3)}'`;
  if (typeof value === 'number') return /^(?:Float|BFloat)/.test(base) ? expressionColumnName({ kind: 'literal', value, dataType: 'Float64' }) : String(value);
  if (typeof value === 'bigint' && /^U?Int/.test(base)) return String(value);
  return stringLiteralName(formatClickHouseText(value, type, false).toString('utf8'));
}

/** The column name of a query parameter: `_CAST(value, 'type')`, with the type as it was written. */
export function queryParameterColumnName(value: ColumnValue, type: DataType, typeText: string): string {
  const name = constantName(value, type);
  return type === 'String' ? name : `_CAST(${name}, ${stringLiteralName(typeText)})`;
}
