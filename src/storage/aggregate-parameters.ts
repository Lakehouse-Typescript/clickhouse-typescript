import { decodeByteString } from './byte-string.js';
import { decimalToScaledInteger, formatDecimalText } from './decimal.js';
import { quoteClickHouseString } from './text-escaping.js';

export interface AggregateDecimalParameter {
  readonly decimal: string;
  readonly width: 32 | 64;
  readonly scale: number;
}

export type AggregateFunctionParameter = bigint | number | string | boolean | null | Uint8Array |
  readonly AggregateFunctionParameter[] | { readonly tuple: readonly AggregateFunctionParameter[] } | AggregateDecimalParameter;

export function isAggregateDecimalParameter(value: unknown): value is AggregateDecimalParameter {
  if (typeof value !== 'object' || value === null || !('decimal' in value) ||
      !('width' in value) || !('scale' in value)) return false;
  const { decimal, width, scale } = value;
  if (typeof decimal !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(decimal) ||
      width !== 32 && width !== 64 || typeof scale !== 'number' ||
      !Number.isSafeInteger(scale) || scale < 0 || scale > (width === 32 ? 9 : 18)) return false;
  try {
    decimalToScaledInteger(decimal, scale, width === 32 ? 9 : 18);
    return true;
  } catch { return false; }
}

export function formatAggregateParameter(value: AggregateFunctionParameter): string {
  if (typeof value === 'string') return quoteClickHouseString(value).toString('utf8');
  if (value instanceof Uint8Array) {
    const decoded = decodeByteString(value);
    if (typeof decoded === 'string') return quoteClickHouseString(decoded).toString('utf8');
    return [...quoteClickHouseString(value)].map((byte) =>
      byte >= 128 ? '\\x' + byte.toString(16).padStart(2, '0') : String.fromCharCode(byte)).join('');
  }
  if (Array.isArray(value)) return '[' + value.map(formatAggregateParameter).join(', ') + ']';
  if (isAggregateDecimalParameter(value)) {
    const scaled = decimalToScaledInteger(value.decimal, value.scale, value.width === 32 ? 9 : 18);
    return quoteClickHouseString(formatDecimalText(scaled, value.scale)).toString('utf8') +
      '::Decimal' + value.width + '(' + value.scale + ')';
  }
  if (typeof value === 'object' && value !== null && 'tuple' in value) {
    return '(' + value.tuple.map(formatAggregateParameter).join(', ') + ')';
  }
  return value === null ? 'NULL' : String(value);
}

export function parseAggregateParameterList(source: string): AggregateFunctionParameter[] | undefined {
  let offset = 0;
  const whitespace = (): void => { while (/\s/.test(source[offset] ?? '') && offset < source.length) offset++; };
  const list = (end: string): AggregateFunctionParameter[] | undefined => {
    const values: AggregateFunctionParameter[] = [];
    whitespace();
    if (source[offset] === end) { offset++; return values; }
    while (offset < source.length) {
      const value = parse();
      if (value === undefined) return undefined;
      values.push(value);
      whitespace();
      if (source[offset] === end) { offset++; return values; }
      if (source[offset++] !== ',') return undefined;
    }
    return end === '' ? values : undefined;
  };
  const parse = (): AggregateFunctionParameter | undefined => {
    whitespace();
    const first = source[offset];
    if (first === '[' || first === '(') {
      offset++;
      const values = list(first === '[' ? ']' : ')');
      return values === undefined ? undefined : first === '[' ? values : { tuple: values };
    }
    if (first === "'") {
      offset++;
      let value = '';
      const bytes: Buffer[] = [];
      while (offset < source.length) {
        const char = source[offset++]!;
        if (char === "'") {
          if (source[offset] !== "'") {
            const decoded = bytes.length === 0 ? value : decodeByteString(Buffer.concat([...bytes, Buffer.from(value)]));
            const cast = /^\s*::\s*Decimal(32|64)\s*\(\s*(\d+)\s*\)/i.exec(source.slice(offset));
            if (cast === null) return decoded;
            if (typeof decoded !== 'string') return undefined;
            const decimal = { decimal: decoded, width: Number(cast[1]) as 32 | 64, scale: Number(cast[2]) };
            if (!isAggregateDecimalParameter(decimal)) return undefined;
            offset += cast[0].length;
            return decimal;
          }
          offset++; value += "'";
        } else if (char === '\\') {
          const escaped = source[offset++];
          if (escaped === undefined) return undefined;
          if (escaped === 'x') {
            const hex = source.slice(offset, offset + 2);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
            bytes.push(Buffer.from(value), Buffer.from([Number.parseInt(hex, 16)]));
            value = '';
            offset += 2;
          } else {
            value += ({ n: '\n', r: '\r', t: '\t', '0': '\0', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b' } as Record<string, string>)[escaped] ?? escaped;
          }
        } else value += char;
      }
      return undefined;
    }
    const word = /^(NULL|true|false)\b/i.exec(source.slice(offset));
    if (word !== null) {
      offset += word[0].length;
      return word[0].toLowerCase() === 'null' ? null : word[0].toLowerCase() === 'true';
    }
    const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(offset));
    if (number === null) return undefined;
    offset += number[0].length;
    const value = /[.eE]/.test(number[0]) ? Number(number[0]) : BigInt(number[0]);
    return typeof value === 'number' && !Number.isFinite(value) ? undefined : value;
  };
  const values: AggregateFunctionParameter[] = [];
  whitespace();
  if (offset === source.length) return values;
  while (offset < source.length) {
    const value = parse();
    if (value === undefined) return undefined;
    values.push(value);
    whitespace();
    if (offset === source.length) return values;
    if (source[offset++] !== ',') return undefined;
    whitespace();
    if (offset === source.length) return undefined;
  }
  return undefined;
}
