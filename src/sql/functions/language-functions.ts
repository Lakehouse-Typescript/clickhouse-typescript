import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import { ANY_COUNT, type ArgumentRule, checkArguments, STRING_RULE, wrongArgument } from './argument-errors.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { stemWord } from './stemmer.js';
import { bytesOf, integerType, stringFromBytes } from './support.js';

/** The Snowball algorithms with the other names that the library knows. */
const STEMMERS: Readonly<Record<string, string>> = {
  arabic: 'ar ara', armenian: 'hy hye arm', basque: 'eu eus baq', catalan: 'ca cat', danish: 'da dan',
  dutch: 'nl dut nld kraaij_pohlmann',
  dutch_porter: '', english: 'en eng', esperanto: 'eo epo', estonian: 'et est', finnish: 'fi fin', french: 'fr fre fra',
  german: 'de ger deu', greek: 'el gre ell', hindi: 'hi hin', hungarian: 'hu hun', indonesian: 'id ind', irish: 'ga gle',
  italian: 'it ita', lithuanian: 'lt lit', nepali: 'ne nep', norwegian: 'no nor', porter: '', portuguese: 'pt por',
  romanian: 'ro rum ron', russian: 'ru rus', serbian: 'sr srp', spanish: 'es esl spa', swedish: 'sv swe', tamil: 'ta tam',
  turkish: 'tr tur', yiddish: 'yi yid',
};

const ALGORITHMS = new Map(Object.entries(STEMMERS).flatMap(([name, others]) =>
  [name, ...others.split(' ')].filter((code) => code !== '').map((code) => [code, name] as const)));

const WORD_TYPE =
  /^(?:Array\((?:Nullable\((?:String|FixedString\(\d+\))\)|String|FixedString\(\d+\))\)|String|FixedString\(\d+\))$/;

/** One UTF-8 sequence, or a byte that cannot start one. */
const CHARACTERS = /[\0-\xbf]|[\xc0-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2}|[\xf0-\xf7][\x80-\xbf]{3}|[^]/g;

/**
 * The algorithms count characters. A character outside the basic plane, and a byte that is not part of a character, becomes
 * one half of a surrogate pair, which cannot occur alone in a word.
 */
function stemBytes(bytes: Uint8Array, algorithm: string): Uint8Array {
  const others: string[] = [];
  const word = Buffer.from(bytes).toString('latin1').replace(CHARACTERS, (sequence) => {
    if (sequence.length === 1 && sequence > '\xbf') {
      throw new ClickHouseError('NOT_IMPLEMENTED', 'Function stem does not support words that are not valid UTF-8');
    }
    if (sequence < '\x80') return sequence;
    const character = Buffer.from(sequence, 'latin1').toString('utf8');
    if (character.length === 1 && character !== '\ufffd') return character;
    if (!others.includes(sequence)) others.push(sequence);
    return String.fromCharCode(0xd800 + others.indexOf(sequence));
  });
  const parts = stemWord(word, algorithm).split(/([\ud800-\udfff])/);
  return Buffer.concat(parts.map((part, index) =>
    index % 2 === 0 ? Buffer.from(part) : Buffer.from(others[part.charCodeAt(0) - 0xd800]!, 'latin1')));
}

function stemValue(value: unknown, algorithm: string, name: string, isFixed: boolean): unknown {
  let word = value as string | Uint8Array;
  if (isFixed) {
    const bytes = bytesOf(word);
    let length = bytes.length;
    while (length > 0 && bytes[length - 1] === 0) length -= 1;
    word = stringFromBytes(bytes.subarray(0, length)) as string | Uint8Array;
  }
  const isText = typeof word === 'string';
  if (isText ? /[ \t-\r]/.test(word as string) : bytesOf(word).some((byte) => byte === 32 || byte >= 9 && byte <= 13)) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `Function ${name} requires each input to be a single word without whitespace, but got: ` +
      `'${isText ? word as string : Buffer.from(bytesOf(word)).toString('utf8')}'`);
  }
  if (isText && !/[\ud800-\udfff]/.test(word as string)) return stemWord(word as string, algorithm);
  return stringFromBytes(stemBytes(bytesOf(word), algorithm));
}

const plainElement = (type: DataType): DataType =>
  type.replace(/LowCardinality\(((?:Nullable\()?\w+(?:\(\d+\))?\)?)\)/, '$1') as DataType;

const stem: ScalarFunction = {
  name: 'stem', arguments: 2,
  result: (args, context) => {
    const type = plainElement(args[0]!.type);
    if (!WORD_TYPE.test(type)) {
      throw wrongArgument(args, 0, 'word', 'String, FixedString, Array(String), Array(FixedString), Array(Nullable(String)), ' +
        'or Array(Nullable(FixedString))', context);
    }
    const [, language] = args;
    if (language!.type !== 'String') throw wrongArgument(args, 1, 'language', 'const String', context);
    if (!language!.constant) throw wrongArgument(args, 1, 'language', 'const String', context, 'ILLEGAL_COLUMN');
    return type.replace(/FixedString\(\d+\)/, 'String') as DataType;
  },
  prepare: (args, { name }) => {
    const language = String(args[1]!.value);
    const algorithm = ALGORITHMS.get(language);
    if (algorithm === undefined) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Language '${language}' is not supported for function ${name}`);
    }
    const isFixed = args[0]!.type.includes('FixedString');
    const one = (value: unknown): unknown => value === null ? null : stemValue(value, algorithm, name, isFixed);
    return args[0]!.type.startsWith('Array(') ? ([values]) => (values as readonly unknown[]).map(one) : ([value]) => one(value);
  },
};

/** A function that the server only offers with a setting. */
function experimental(
  name: string, count: number | undefined, check: (args: readonly FunctionArgument[], context: FunctionContext) => DataType,
): ScalarFunction {
  return {
    name, arguments: ANY_COUNT, nulls: 'custom',
    result: (args, context) => {
      if (context.setting('allow_experimental_nlp_functions') !== true) {
        throw new ClickHouseError('SUPPORT_IS_DISABLED', `Natural language processing function '${name}' is experimental. ` +
          'Set `allow_experimental_nlp_functions` setting to enable it');
      }
      if (count !== undefined && args.length !== count) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
          `Number of arguments for function ${name} doesn't match: passed ${args.length}, should be ${count}`);
      }
      return count !== undefined && args.some(({ type }) => type === 'Nullable(Nothing)') ? 'Nullable(Nothing)' as DataType
        : check(args, context);
    },
    prepare: () => () => null,
  };
}

const plainType = ({ type }: FunctionArgument): string => type.replace(/^Nullable\((.*)\)$/, '$1');

/** The server reads its models from files that are part of the server's binary. */
function detectFunction(name: string): ScalarFunction {
  return experimental(name, 1, ([text]) => {
    if (plainType(text!) !== 'String') {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${text!.declaredType} of argument of function ${name}. Must be String`);
    }
    throw new ClickHouseError('NOT_IMPLEMENTED',
      `Function ${name} is not supported, because its language model is not available`);
  });
}

/** A server without lemmatizers in its configuration. */
const lemmatize = experimental('lemmatize', 2, (args) => {
  for (const argument of args) {
    if (plainType(argument) !== 'String') {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${argument.declaredType} of argument of function lemmatize`);
    }
  }
  if (!args[0]!.constant) {
    throw new ClickHouseError('ILLEGAL_COLUMN', 'Argument at index 0 for function lemmatize must be constant');
  }
  throw new ClickHouseError('INVALID_CONFIG_PARAMETER',
    `Lemmatizer with the name '${String(args[0]!.value)}' was not found in the configuration`);
});

const synonyms = experimental('synonyms', undefined, () => {
  throw new ClickHouseError('INVALID_CONFIG_PARAMETER',
    "No synonims extensions specified in server config on prefix 'synonyms_extensions'");
});

function classifier(name: string): ScalarFunction {
  return {
    name, arguments: 2, nulls: 'custom',
    result: (args, context) => {
      const [dictionary, text] = args;
      if (dictionary!.type !== 'String') throw wrongArgument(args, 0, 'dictionary_name', 'const String', context);
      if (!dictionary!.constant) throw wrongArgument(args, 0, 'dictionary_name', 'const String', context, 'ILLEGAL_COLUMN');
      if (!/^(?:String|Nullable\((?:String|Nothing)\))$/.test(text!.type)) {
        throw wrongArgument(args, 1, 'input_text', 'String or Nullable(String)', context);
      }
      throw new ClickHouseError('NOT_IMPLEMENTED',
        `Function ${name} is not supported, because there are no dictionaries with the layout NAIVE_BAYES`);
    },
    prepare: () => () => null,
  };
}

const MAXIMUM_NGRAM = 1024n;
const LARGEST_TOKEN: Readonly<Record<string, number>> = { byte: 0xff, codepoint: 0x10ffff };

const CONSTANT_STRING = { ...STRING_RULE, constant: true } as const;
const NGRAM_ARGUMENTS: readonly ArgumentRule[] = [
  { name: 'text', ...STRING_RULE },
  {
    name: 'n', expected: 'UInt', constant: true,
    accepts: (type) => integerType(type)?.signed === false && integerType(type)!.bits <= 64,
  },
  { name: 'mode', ...CONSTANT_STRING },
];
const NGRAM_OPTIONS: readonly ArgumentRule[] = [{ name: 'start_token', ...CONSTANT_STRING },
  { name: 'end_token', ...CONSTANT_STRING }];

/** The bytes of a token that fills the borders. */
function borderToken(text: string, mode: string, name: string): Buffer | undefined {
  if (text === '') return undefined;
  const reject = (reason: string): ClickHouseError =>
    new ClickHouseError('BAD_ARGUMENTS', `NaiveBayes: ${name} for '${mode}' mode must ${reason}, got '${text}'`);
  if (mode === 'token') {
    if (/[ \t-\r]/.test(text)) throw reject('not contain whitespace');
    return Buffer.from(text);
  }
  const largest = LARGEST_TOKEN[mode]!;
  const value = /^(?:0x[0-9a-f]+|\d+)$/i.test(text) ? Number(/^0x/i.test(text) ? text : text.replace(/^0+(?=\d)/, '')) : Infinity;
  if (value > largest) throw reject(`be an integer between 0 and ${largest} (decimal or 0x hex)`);
  if (mode === 'byte') return Buffer.of(value);
  if (value >= 0xd800 && value <= 0xdfff) throw reject('not be a UTF-16 surrogate (0xD800-0xDFFF)');
  return Buffer.from(String.fromCodePoint(value));
}

/** Splits like the server: the first byte of a character says how many bytes it has. */
function splitText(bytes: Buffer, mode: string): Buffer[] {
  const units: Buffer[] = [];
  if (mode === 'token') {
    let begin = -1;
    for (let index = 0; index <= bytes.length; index += 1) {
      const byte = bytes[index] ?? 32;
      const isSpace = byte === 32 || byte >= 9 && byte <= 13;
      if (!isSpace && begin < 0) begin = index;
      if (isSpace && begin >= 0) {
        units.push(bytes.subarray(begin, index));
        begin = -1;
      }
    }
    return units;
  }
  for (let index = 0; index < bytes.length;) {
    const byte = bytes[index]!;
    const length = mode === 'byte' || byte < 0xc0 || byte >= 0xf8 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
    units.push(bytes.subarray(index, index + length));
    index += length;
  }
  return units;
}

const naiveBayesNgrams: ScalarFunction = {
  name: 'naiveBayesNgrams', arguments: ANY_COUNT,
  result: (args, context) => {
    checkArguments(args, context, NGRAM_ARGUMENTS, NGRAM_OPTIONS);
    return 'Array(String)' as DataType;
  },
  prepare: (args, { name }) => {
    const size = BigInt(args[1]!.value as number | bigint | boolean);
    if (size < 1n || size > MAXIMUM_NGRAM) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Function ${name}: n must be in range [1, ${MAXIMUM_NGRAM}], got ${size}`);
    }
    const mode = String(args[2]!.value);
    if (!/^(?:byte|codepoint|token)$/.test(mode)) {
      throw new ClickHouseError('BAD_ARGUMENTS', `NaiveBayes: mode must be 'byte', 'codepoint', or 'token', got '${mode}'`);
    }
    const count = Number(size);
    const border = (index: number, option: string): Buffer[] => {
      const token = args[index] === undefined ? undefined : borderToken(String(args[index].value), mode, option);
      return token === undefined ? [] : new Array<Buffer>(count - 1).fill(token);
    };
    const before = border(3, 'start_token');
    const after = border(4, 'end_token');
    const separator = Buffer.from(mode === 'token' ? ' ' : '');
    return ([text]) => {
      const units = [...before, ...splitText(Buffer.from(bytesOf(text)), mode), ...after];
      const result: unknown[] = [];
      for (let index = 0; index + count <= units.length; index += 1) {
        const parts = units.slice(index, index + count).flatMap((unit, position) => position === 0 ? [unit] : [separator, unit]);
        result.push(stringFromBytes(Buffer.concat(parts)));
      }
      return result;
    };
  },
};

export const LANGUAGE_FUNCTIONS: readonly ScalarFunction[] = [
  stem,
  lemmatize,
  synonyms,
  detectFunction('detectCharset'),
  detectFunction('detectLanguage'),
  detectFunction('detectLanguageMixed'),
  detectFunction('detectLanguageUnknown'),
  classifier('naiveBayesClassifier'),
  classifier('naiveBayesClassifierWithProb'),
  classifier('naiveBayesClassifierWithAllProbs'),
  naiveBayesNgrams,
];
