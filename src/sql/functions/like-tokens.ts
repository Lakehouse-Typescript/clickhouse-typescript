import { ClickHouseError } from '../../error-definitions.js';
import { parseTextTokenizer, splitNonAlpha, tokenizeText, type TextTokenizer } from '../../storage/text-tokenizer.js';
import { wrongArgument } from './argument-errors.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { bytesOf, isStringLike, plainNumber, stringFromBytes, textOf } from './support.js';

const PERCENT = 37;
const BACKSLASH = 92;
const UNDERSCORE = 95;

/** The bytes of a LIKE pattern without escapes. A wildcard becomes a zero byte that is marked in `wildcards`. */
function unescapePattern(pattern: Buffer): { readonly text: Buffer; readonly wildcards: Uint8Array } {
  const text = Buffer.alloc(pattern.length);
  const wildcards = new Uint8Array(pattern.length + 1);
  let length = 0;
  for (let index = 0; index < pattern.length; index += 1) {
    const byte = pattern[index]!;
    if (byte === BACKSLASH) {
      index += 1;
      if (index < pattern.length) text[length++] = pattern[index]!;
    } else if (byte === PERCENT || byte === UNDERSCORE) wildcards[length++] = 1;
    else text[length++] = byte;
  }
  return { text: text.subarray(0, length), wildcards };
}

/** Tokens that every text which matches the pattern contains. */
function likeTokens(pattern: Buffer, tokenizer: TextTokenizer): Buffer[] {
  if (tokenizer.kind === 'sparseGrams') {
    return tokenizeText(pattern, tokenizer)
      .filter((token) => !token.some((byte) => byte === PERCENT || byte === UNDERSCORE || byte === BACKSLASH));
  }
  const { text, wildcards } = unescapePattern(pattern);
  const complete = (start: number, end: number): boolean => wildcards[start - 1] !== 1 && wildcards[end] !== 1;
  if (tokenizer.kind === 'splitByNonAlpha') {
    return splitNonAlpha(text).filter(({ token, start }) => complete(start, start + token.length)).map(({ token }) => token);
  }
  if (tokenizer.kind === 'asciiCJK') {
    return tokenizeText(text, tokenizer).filter((token) => {
      const start = token.byteOffset - text.byteOffset;
      return token[0]! >= 128 || complete(start, start + token.length);
    });
  }
  const result: Buffer[] = [];
  let start = 0;
  for (let index = 0; index <= text.length; index += 1) {
    if (index < text.length && wildcards[index] !== 1) continue;
    result.push(...tokenizeText(text.subarray(start, index), tokenizer));
    start = index + 1;
  }
  return result;
}

const LIKE_TOKENIZERS = new Set(['splitByNonAlpha', 'asciiCJK', 'unicodeWord', 'ngrams', 'sparseGrams']);
const OTHER_TOKENIZERS = new Set(['splitByString', 'splitByRegexp', 'array', 'keyword', 'chinese', 'japanese', 'icu']);
const OPTIONS: Readonly<Record<string, readonly string[]>> = {
  ngrams: ['ngrams'], sparseGrams: ['min_length', 'max_length', 'min_cutoff_length'],
};

function badArguments(message: string): ClickHouseError {
  return new ClickHouseError('BAD_ARGUMENTS', message);
}

function checkSparseGrams([min = 3, max = 100, cutoff]: readonly number[]): void {
  const prefix = "Unexpected parameter of tokenizer 'sparseGrams':";
  if (min < 3) throw badArguments(`${prefix} minimal length must be at least 3, but got ${min}`);
  if (min > max) throw badArguments(`${prefix} minimal length ${min} cannot be larger than maximal length ${max}`);
  if (cutoff === undefined) return;
  if (cutoff < min) throw badArguments(`${prefix} minimal cutoff length ${cutoff} cannot be smaller than minimal length ${min}`);
  if (cutoff > max) throw badArguments(`${prefix} minimal cutoff length ${cutoff} cannot be larger than maximal length ${max}`);
}

function readTokenizer(args: readonly FunctionArgument[], context: FunctionContext): TextTokenizer {
  if (args.length < 2) return { kind: 'splitByNonAlpha' };
  const definition = textOf(args[1]!.value);
  const name = /^\w+/.exec(definition)?.[0];
  if (name === undefined) throw badArguments(`Invalid tokenizer definition: '${definition}'`);
  if (!LIKE_TOKENIZERS.has(name) && !OTHER_TOKENIZERS.has(name)) throw badArguments(`Unknown tokenizer: '${definition}'`);
  if (name === 'icu' && args.length === 2 && definition === name) {
    throw badArguments("Tokenizer 'icu' requires a mandatory locale argument, e.g. icu('en')");
  }
  if (OTHER_TOKENIZERS.has(name)) {
    throw badArguments(`Tokenizer '${name === 'keyword' ? 'array' : name}' does not support LIKE pattern tokenization`);
  }
  if (definition !== name) return parseTextTokenizer(definition);
  const options = OPTIONS[name] ?? [];
  const count = args.length - 2;
  if (count > options.length || name === 'sparseGrams' && count === 1) {
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'An incorrect number of arguments was specified for function ' +
      `'${context.name}'. Expected 1 mandatory argument and 1 optional argument, got ${args.length} arguments`);
  }
  const values = args.slice(2).map((argument, index) => {
    if (argument.type !== 'UInt8') throw wrongArgument(args, index + 2, options[index]!, 'const UInt8', context);
    if (!argument.constant) throw wrongArgument(args, index + 2, options[index]!, 'const UInt8', context, 'ILLEGAL_COLUMN');
    return plainNumber(argument.value);
  });
  if (name === 'ngrams' && values[0] === 0) {
    throw badArguments("Incorrect parameter of tokenizer 'ngrams': ngram length must be at least 1, but got 0");
  }
  if (name === 'sparseGrams') checkSparseGrams(values);
  return parseTextTokenizer(name === 'unicodeWord' ? 'asciiCJK' : name, values);
}

export const tokensForLikePattern: ScalarFunction = {
  name: 'tokensForLikePattern', arguments: [0, Infinity],
  result: (args, context) => {
    if (args.length === 0) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        'An incorrect number of arguments was specified for function ' +
        `'${context.name}'. Expected 1 argument, got 0 arguments`);
    }
    if (!isStringLike(args[0]!.type)) throw wrongArgument(args, 0, 'value', 'String or FixedString', context);
    if (args[1] !== undefined) {
      if (args[1].type !== 'String') throw wrongArgument(args, 1, 'tokenizer', 'const String', context);
      if (!args[1].constant) throw wrongArgument(args, 1, 'tokenizer', 'const String', context, 'ILLEGAL_COLUMN');
    }
    readTokenizer(args, context);
    return 'Array(String)';
  },
  prepare: (args, context) => {
    const tokenizer = readTokenizer(args, context);
    return ([value]) => likeTokens(bytesOf(value), tokenizer).map(stringFromBytes);
  },
};
