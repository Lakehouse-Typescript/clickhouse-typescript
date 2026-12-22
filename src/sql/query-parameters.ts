import { tokenize } from './lexer.js';
import { parseExpression } from './parser.js';
import {
  baseDataType,
  exactNumericLiteral,
  isArrayDataType,
  isDataType,
  isDynamicIntegerType,
  isLowCardinalityDataType,
  isMapDataType,
  isNullableDataType,
  isNullableValueType,
  isTupleDataType,
  lowCardinalityElementDataType,
  normalizeValue,
  type ColumnValue,
  type DataType,
} from '../storage/types.js';
import type { Expression } from './ast.js';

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
    if (value === undefined) throw new Error(`Missing value for query parameter '${name.text}'`);
    if (value.length === 0 || value.includes('\0')) {
      throw new Error(`Invalid identifier value for query parameter '${name.text}'`);
    }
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

export function parseQueryParameterValue(
  name: string,
  type: DataType,
  input: string,
): ColumnValue {
  try {
    return normalizeValue(type, parameterValue(type, input));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Value for query parameter '${name}' cannot be parsed as ${type}: ${reason}`);
  }
}

function parameterValue(type: DataType, input: string): unknown {
  if (input === '\\N') {
    if (isNullableValueType(type) || type === 'Nothing') return null;
    throw new Error(`${type} does not accept NULL`);
  }
  if (isNullableDataType(type)) {
    const nestedType = type.slice('Nullable('.length, -1);
    if (!isDataType(nestedType)) throw new Error(`Invalid nested type for ${type}`);
    return parameterValue(nestedType, input);
  }
  if (isLowCardinalityDataType(type)) {
    return parameterValue(lowCardinalityElementDataType(type), input);
  }
  if (isArrayDataType(type) || isMapDataType(type) || isTupleDataType(type)) {
    const value = expressionParameterValue(parseExpression(input));
    if (isArrayDataType(type) && !Array.isArray(value)) throw new Error(`Expected an array for ${type}`);
    if (isMapDataType(type) && !Array.isArray(value)) throw new Error(`Expected key/value pairs for ${type}`);
    if (isTupleDataType(type) && !Array.isArray(value)) throw new Error(`Expected a tuple for ${type}`);
    return value;
  }

  const baseType = baseDataType(type);
  if (baseType === 'String' || baseType === 'Enum8' || baseType === 'Enum16' ||
      baseType === 'Date' || baseType === 'Date32' || baseType === 'DateTime' || baseType === 'DateTime64' ||
      baseType === 'UUID' || baseType === 'IPv4' || baseType === 'IPv6') {
    return decodeEscapedText(input);
  }
  if (baseType === 'Bool') {
    const normalized = input.toLowerCase();
    if (normalized === '1' || normalized === 'true') return true;
    if (normalized === '0' || normalized === 'false') return false;
    throw new Error(`Expected Bool, received ${input}`);
  }
  if (baseType === 'UInt64' || baseType === 'Int64' || isDynamicIntegerType(baseType) ||
      baseType.startsWith('Decimal')) {
    return input;
  }
  if (type === 'Nothing') return null;
  if (baseType === 'Float32' || baseType === 'Float64' || baseType === 'BFloat16' ||
      baseType === 'UInt8' || baseType === 'UInt16' || baseType === 'UInt32' ||
      baseType === 'Int8' || baseType === 'Int16' || baseType === 'Int32') {
    const value = expressionParameterValue(parseExpression(input));
    return value;
  }
  return normalizeValue(type, decodeEscapedText(input));
}

function expressionParameterValue(expression: Expression): unknown {
  switch (expression.kind) {
    case 'literal':
      if (expression.numericText !== undefined && /[.eE]/.test(expression.numericText)) {
        return exactNumericLiteral(expression.numericText);
      }
      return expression.value;
    case 'tuple':
      return expression.elements.map(expressionParameterValue);
    case 'unary': {
      if (expression.operator !== '-' && expression.operator !== '+') {
        throw new Error('Query parameter values only accept numeric unary operators');
      }
      const operand = expressionParameterValue(expression.operand);
      if (expression.operator === '+') return operand;
      if (typeof operand === 'bigint') return -operand;
      if (typeof operand === 'number') return -operand;
      if (typeof operand === 'object' && operand !== null && 'text' in operand && typeof operand.text === 'string') {
        return exactNumericLiteral(`-${operand.text}`);
      }
      throw new Error('Query parameter unary sign requires a number');
    }
    case 'function': {
      const name = expression.name.toLowerCase();
      if (name === 'array' || name === 'tuple') return expression.arguments.map(expressionParameterValue);
      if (name === 'map') {
        if (expression.arguments.length % 2 !== 0) throw new Error('Map parameter requires key/value pairs');
        const entries: unknown[][] = [];
        for (let index = 0; index < expression.arguments.length; index += 2) {
          entries.push([
            expressionParameterValue(expression.arguments[index]!),
            expressionParameterValue(expression.arguments[index + 1]!),
          ]);
        }
        return entries;
      }
      throw new Error('Query parameter values accept literal, array, map, and tuple forms');
    }
    default:
      throw new Error('Query parameter values accept literal, array, map, and tuple forms');
  }
}

function decodeEscapedText(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character !== '\\') {
      result += character;
      continue;
    }
    const escaped = value[index + 1];
    if (escaped === undefined) throw new Error('Unterminated escaped value');
    if (escaped === 'x') {
      const hex = value.slice(index + 2, index + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        result += String.fromCharCode(Number.parseInt(hex, 16));
        index += 3;
        continue;
      }
    }
    const escapes: Readonly<Record<string, string>> = {
      '0': '\0',
      a: '\x07',
      b: '\b',
      e: '\x1b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
      v: '\v',
      '\\': '\\',
      "'": "'",
      '"': '"',
    };
    result += escapes[escaped] ?? escaped;
    index += 1;
  }
  return result;
}
