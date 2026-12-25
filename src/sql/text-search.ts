import { isUtf8 } from 'node:buffer';
import { ClickHouseError } from '../error-definitions.js';
import type { DataType } from '../storage/types.js';
import {
  isWordByte, parseTextTokenizer, sparseGramTokens, splitNonAlpha, textBytes, tokenizeText, type TextTokenizer,
} from '../storage/text-tokenizer.js';

const searchFunctions = new Set([
  'hastoken', 'hastokenornull', 'hastokencaseinsensitive', 'hastokencaseinsensitiveornull',
  'hasanytokens', 'hasanytoken', 'hasalltokens', 'hasalltoken', 'hasphrase', 'matchphrase',
]);
const tokenFunctions = new Set(['tokens', 'ngrams', 'splitbynonalpha', 'sparsegrams', 'sparsegramsutf8']);

export function isPhraseSearch(name: string): boolean {
  return name === 'hasphrase' || name === 'matchphrase';
}

export function supportsPhraseTokenizer(tokenizer: TextTokenizer): boolean {
  return tokenizer.kind !== 'sparseGrams' && tokenizer.kind !== 'chinese' && tokenizer.kind !== 'japanese';
}

export function isTextSearchFunction(name: string): boolean {
  return searchFunctions.has(name) || tokenFunctions.has(name);
}

function unwrapType(type: DataType | undefined): string | undefined {
  let result: string | undefined = type;
  while (result !== undefined) {
    const match = /^(?:Nullable|LowCardinality)\((.*)\)$/.exec(result);
    if (match === null) break;
    result = match[1];
  }
  return result;
}

function isTextType(type: DataType | undefined): boolean {
  const base = unwrapType(type);
  return base === 'String' || base === 'Nothing' || base !== undefined && /^FixedString\(\d+\)$/.test(base);
}

function isTextArrayType(type: DataType | undefined, nullableElements: boolean): boolean {
  const base = unwrapType(type);
  if (base === undefined || !base.startsWith('Array(') || !base.endsWith(')')) return false;
  const element = base.slice(6, -1) as DataType;
  return (nullableElements || !element.startsWith('Nullable(')) && isTextType(element);
}

export function textSearchFunctionType(
  name: string, types: readonly (DataType | undefined)[], hasParameters: boolean,
): DataType | undefined {
  if (name === 'matchphrase') name = 'hasphrase';
  if (hasParameters || types[0] === undefined) return undefined;
  if (name === 'ngrams') {
    if (types.length !== 2) return undefined;
    if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
    const size = unwrapType(types[1]);
    return isTextType(types[0]) && size !== undefined && /^(?:Bool|UInt(?:8|16|32|64))$/.test(size)
      ? 'Array(String)' : undefined;
  }
  if (name === 'splitbynonalpha') {
    if (!(types.length === 1 || types.length === 2) || !isTextType(types[0]) ||
        types.length === 2 && !/^(?:Nullable\()?U?Int(?:8|16|32|64|128|256)\)?$|^Nullable\(Nothing\)$/.test(types[1] ?? '')) {
      return undefined;
    }
    return types.includes('Nullable(Nothing)') ? 'Nullable(Nothing)' : 'Array(String)';
  }
  if (name === 'sparsegrams' || name === 'sparsegramsutf8') {
    if (types.length < 1 || types.length > 4 || !isTextType(types[0]) ||
        types.slice(1).some((type) => type === undefined || !/^U?Int(?:8|16|32|64)$/.test(type))) return undefined;
    return types[0] === 'Nullable(Nothing)' ? 'Nullable(Nothing)' : 'Array(String)';
  }
  if (name === 'tokens') {
    if (types[1] === 'Nullable(Nothing)' && types[0] !== 'Nullable(Nothing)') {
      throw new ClickHouseError('NOT_IMPLEMENTED', 'Method getDataAt is not supported for Nullable(Nothing) in case if value is NULL');
    }
    if (types.length < 1 || types.length > 5 || !isTextType(types[0]) ||
        types.length > 1 && !isTextType(types[1])) return undefined;
    return types[0] === 'Nullable(Nothing)' ? 'Nullable(Nothing)' : 'Array(String)';
  }
  if (!searchFunctions.has(name)) return undefined;
  const legacy = name.startsWith('hastoken');
  if (legacy ? types.length !== 2 || !isTextType(types[0]) || !isTextType(types[1]) :
      types.length < 2 || types.length > 3 || !(isTextType(types[0]) || isTextArrayType(types[0], true)) ||
        !(isTextType(types[1]) || isTextArrayType(types[1], false)) ||
        types.length === 3 && !isTextType(types[2])) return undefined;
  if (types[0] === 'Nullable(Nothing)' || types[1] === 'Nullable(Nothing)') return 'Nullable(Nothing)';
  const nullable = name.endsWith('ornull') || types.slice(0, 2).some((type) => type?.startsWith('Nullable('));
  return nullable ? 'Nullable(UInt8)' : 'UInt8';
}

function sqlString(value: Buffer): string | Buffer {
  return isUtf8(value) ? value.toString('utf8') : value;
}

function asciiLower(value: Buffer): Buffer {
  const result = Buffer.from(value);
  for (let i = 0; i < result.length; i++) {
    const byte = result[i]!;
    if (byte >= 65 && byte <= 90) result[i] = byte + 32;
  }
  return result;
}

function textValues(value: unknown): Buffer[] {
  if (Array.isArray(value)) return value.filter((item: unknown) => item !== null).map(textBytes);
  return [textBytes(value)];
}

export interface IndexedTextSearch {
  readonly tokenizer: TextTokenizer;
  readonly transform?: (phase: 'preprocessor' | 'postprocessor', value: unknown) => unknown;
  readonly hasPostprocessor: boolean;
}

function transformText(value: unknown, phase: 'preprocessor' | 'postprocessor', index?: IndexedTextSearch): unknown {
  return index?.transform === undefined ? value : index.transform(phase, value);
}

export function textSearchNeedles(
  value: unknown, tokenizer: TextTokenizer, index?: IndexedTextSearch,
): Buffer[] {
  const tokens = Array.isArray(value) ? value.map(textBytes) :
    tokenizeText(textBytes(transformText(value, 'preprocessor', index)), tokenizer);
  return tokens.map((token) => transformText(token, 'postprocessor', index))
    .filter((token) => token !== null)
    .map(textBytes)
    .filter((token) => !index?.hasPostprocessor || token.length > 0);
}

export function evaluateTextSearch(
  name: string, values: readonly unknown[], includeRemainder = false, types: readonly (DataType | undefined)[] = [],
  index?: IndexedTextSearch,
): unknown {
  if (name === 'matchphrase') name = 'hasphrase';
  if (name === 'ngrams') {
    if (types.includes('Nullable(Nothing)')) return null;
    const value = values[1];
    const size = value === null ? 0n : typeof value === 'boolean' ? BigInt(Number(value)) : BigInt(value as number | bigint);
    if (size < 1n) throw new Error('ngrams requires a positive size');
    if (values[0] === null) return [];
    const input = textBytes(values[0]);
    if (size > BigInt(input.length)) return [];
    return tokenizeText(input, { kind: 'ngrams', size: Number(size) }).map(sqlString);
  }
  if (name === 'splitbynonalpha') {
    if (types.includes('Nullable(Nothing)')) return null;
    if (values[0] === null) return [];
    const input = textBytes(values[0]);
    const parts = splitNonAlpha(input);
    const maximum = values.length > 1 ? Number(values[1]) : 0;
    if (maximum > 0 && parts.length >= maximum) {
      const selected = parts.slice(0, maximum).map((part) => part.token);
      if (includeRemainder) selected[maximum - 1] = input.subarray(parts[maximum - 1]!.start);
      return selected.map(sqlString);
    }
    return parts.map((part) => sqlString(part.token));
  }
  if (name === 'sparsegrams' || name === 'sparsegramsutf8') {
    const tokenizer = parseTextTokenizer('sparseGrams', values.slice(1));
    if (tokenizer.kind !== 'sparseGrams') throw new Error('Invalid sparseGrams tokenizer');
    if (types[0] === 'Nullable(Nothing)') return null;
    if (values[0] === null) return [];
    return sparseGramTokens(textBytes(values[0]), tokenizer.min, tokenizer.max, tokenizer.cutoff,
      name === 'sparsegramsutf8').map(sqlString);
  }
  if (name === 'tokens') {
    if (values[1] !== undefined && typeof values[1] !== 'string') throw new Error('Tokenizer must be a String');
    const tokenizer = parseTextTokenizer(values[1] as string | undefined, values.slice(2));
    if (types[0] === 'Nullable(Nothing)') return null;
    if (values[0] === null) return [];
    return tokenizeText(textBytes(values[0]), tokenizer).map(sqlString);
  }
  if (name === 'hasphrase') {
    const tokenizer = values[2] === undefined ? index?.tokenizer : parseTextTokenizer(values[2] as string);
    if (tokenizer !== undefined && !supportsPhraseTokenizer(tokenizer)) {
      if (values[2] !== undefined) throw new Error('hasPhrase does not support the ' + tokenizer.kind + ' tokenizer');
    }
    if (index !== undefined && !supportsPhraseTokenizer(index.tokenizer)) index = undefined;
  }
  if (values[0] === null || values[1] === null) return null;
  if (name.startsWith('hastoken')) {
    const needle = textBytes(transformText(values[1], 'preprocessor', index));
    const insensitive = name.includes('caseinsensitive');
    if (needle.length === 0) return 0;
    if ([...needle].some((byte) => !isWordByte(byte))) {
      if (name.endsWith('ornull')) return null;
      throw new Error('Needle must not contain whitespace or separator characters');
    }
    const transformed = transformText(needle, 'postprocessor', index);
    if (transformed === null) return 0;
    const target = insensitive ? asciiLower(textBytes(transformed)) : textBytes(transformed);
    if (target.length === 0) return 0;
    const input = transformText(values[0], 'preprocessor', index);
    return Number(splitNonAlpha(textBytes(input)).some(({ token }) => {
      const result = transformText(token, 'postprocessor', index);
      return result !== null && (insensitive ? asciiLower(textBytes(result)) : textBytes(result)).equals(target);
    }));
  }
  const tokenizer = values[2] === undefined ? index?.tokenizer ?? parseTextTokenizer() :
    parseTextTokenizer(values[2] as string);
  const inputs = textValues(values[0]).flatMap((value) => {
    const input = transformText(value, 'preprocessor', index);
    if (input === null) return [];
    return tokenizeText(textBytes(input), tokenizer).map((token) => transformText(token, 'postprocessor', index))
      .filter((token) => token !== null).map(textBytes).filter((token) => token.length > 0);
  });
  const needles = textSearchNeedles(values[1], tokenizer, index);
  if (name === 'hasphrase') {
    const phrase = needles.filter((token) => token.length > 0);
    if (phrase.length === 0) return 0;
    return Number(inputs.some((_, position) => position + phrase.length <= inputs.length &&
      phrase.every((token, offset) => token.equals(inputs[position + offset]!))));
  }
  if (needles.length === 0) return 0;
  const dictionary = new Set(inputs.map((token) => token.toString('hex')));
  return Number(name === 'hasalltokens' || name === 'hasalltoken'
    ? needles.every((token) => dictionary.has(token.toString('hex')))
    : needles.some((token) => dictionary.has(token.toString('hex'))));
}
