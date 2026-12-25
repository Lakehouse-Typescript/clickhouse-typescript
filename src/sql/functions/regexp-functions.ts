import { ClickHouseError } from '../../error-definitions.js';
import { enumLabelForValue, isEnumDataType } from '../../storage/enums.js';
import { arrayElementDataType, isArrayDataType, type DataType } from '../../storage/types.js';
import { MultiPatternMatcher } from '../regex-matcher.js';
import { isRegexSyntaxError, minimumLength, parseRegex, type RegexNode } from '../regex-syntax.js';
import { wrongArgument } from './argument-errors.js';
import { likeMatcher, similarToRegexp, type TextMatcher } from './like-pattern.js';
import { tokensForLikePattern } from './like-tokens.js';
import { cached, Pattern } from './regexp-support.js';
import type { FunctionArgument, FunctionContext, FunctionEvaluator, ScalarFunction } from './registry.js';
import { bytesOf, integerType, isStringLike, plainBigInt, plainNumber, stringFromBytes, textOf } from './support.js';

function patternArgumentError(args: readonly FunctionArgument[], index: number, context: FunctionContext): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Illegal type ${args[index]!.declaredType} of argument of function ${context.name}`);
}

/** Reads a haystack column. ClickHouse compares the names of Enum values. */
function haystackReader(type: DataType): (value: unknown) => unknown {
  return isEnumDataType(type) ? (value) => enumLabelForValue(type, value) : (value) => value;
}

/** Prepares a matcher once for a constant pattern, and remembers the last ones for a column of patterns. */
function patternEvaluator(
  args: readonly FunctionArgument[], negated: boolean, create: (pattern: unknown) => TextMatcher,
): FunctionEvaluator {
  const read = haystackReader(args[0]!.type);
  if (args[1]!.constant) {
    const matches = create(args[1]!.value);
    return ([value]) => Number(matches(read(value)) !== negated);
  }
  const matcher = cached(create);
  return ([value, pattern]) => {
    const matches = typeof pattern === 'string' ? matcher(pattern) : create(pattern);
    return Number(matches(read(value)) !== negated);
  };
}

function checkPatternTypes(args: readonly FunctionArgument[], context: FunctionContext): void {
  if (!isStringLike(args[0]!.type) && !isEnumDataType(args[0]!.type)) throw patternArgumentError(args, 0, context);
  if (!isStringLike(args[1]!.type)) throw patternArgumentError(args, 1, context);
}

function likeFunction(
  name: string, negated: boolean, create: (escape: string) => (pattern: unknown) => TextMatcher,
): ScalarFunction {
  return {
    name, arguments: [2, 3], constants: [2],
    result: (args, context) => {
      checkPatternTypes(args, context);
      const escape = args[2];
      if (escape !== undefined) {
        if (!isStringLike(escape.type)) {
          throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
            `Illegal type ${escape.declaredType} of the ESCAPE argument of function ${context.name}`);
        }
        const text = textOf(escape.value);
        if (text.length !== 1 || text > '\x7f') {
          throw new ClickHouseError('BAD_ARGUMENTS',
            `The ESCAPE argument of function ${context.name} must be a single ASCII character, got '${text}'`);
        }
      }
      return 'UInt8';
    },
    prepare: (args) => patternEvaluator(args, negated, create(args[2] === undefined ? '\\' : textOf(args[2].value))),
  };
}

function matchFunction(name: string, negated: boolean, ignoreCase: boolean): ScalarFunction {
  return {
    name, arguments: 2,
    result: (args, context) => { checkPatternTypes(args, context); return 'UInt8'; },
    prepare: (args) => patternEvaluator(args, negated, (source) => {
      const pattern = new Pattern(source, { ignoreCase });
      return (value) => pattern.test(value);
    }),
  };
}

const like = (ignoreCase: boolean) => (escape: string) => (pattern: unknown) => likeMatcher(pattern, escape, ignoreCase);
const similar = (escape: string) => (source: unknown) => {
  const pattern = new Pattern(similarToRegexp(textOf(source), escape));
  return (value: unknown) => pattern.test(value);
};

type MultiResult = 'any' | 'index' | 'all';

interface MultiLimits {
  readonly rejectExpensive: boolean;
  readonly length: number;
  readonly totalLength: number;
}

const TOO_SLOW_REPEAT = /\{(\d+)\}|\{(\d+),(\d*)\}/g;

function compilePatterns(needles: readonly unknown[], distance: number | undefined,
  limits: MultiLimits): MultiPatternMatcher | undefined {
  if (needles.length === 0) return undefined;
  let total = 0;
  const patterns = needles.map((needle) => {
    // Hyperscan reads a pattern as a C string.
    const bytes = bytesOf(needle);
    if (limits.length > 0 && bytes.length > limits.length) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Regexp length too large (${bytes.length} > ${limits.length})`);
    }
    total += bytes.length;
    const end = bytes.indexOf(0);
    return end < 0 ? bytes : bytes.subarray(0, end);
  });
  if (limits.totalLength > 0 && total > limits.totalLength) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Total regexp lengths too large (${total} > ${limits.totalLength})`);
  }
  if (limits.rejectExpensive) {
    for (const pattern of patterns) {
      for (const match of pattern.toString('latin1').matchAll(TOO_SLOW_REPEAT)) {
        if (match.slice(1).some((count) => Number(count ?? 0) > 50)) {
          throw new ClickHouseError('HYPERSCAN_CANNOT_SCAN_TEXT',
            'Regular expression evaluation in vectorscan will be too slow. ' +
            "To ignore this error, disable setting 'reject_expensive_hyperscan_regexps'");
        }
      }
    }
  }
  const utf8 = distance === undefined;
  const nodes = patterns.map((bytes): RegexNode => {
    const fail = (reason: string): never => {
      throw new ClickHouseError('BAD_ARGUMENTS', `Pattern '${bytes.toString('utf8')}' failed with error '${reason}'`);
    };
    if (utf8 && typeof stringFromBytes(bytes) !== 'string') fail('Expression is not valid UTF-8.');
    let node: RegexNode;
    try {
      node = parseRegex(bytes.toString(utf8 ? 'utf8' : 'latin1'), { dialect: 'hyperscan', utf8, dotAll: true }).node;
    } catch (error) {
      if (isRegexSyntaxError(error)) return fail(error.message);
      throw error;
    }
    if (distance !== undefined && distance > 0) {
      if (distance > 16) fail('Edit distance is too big.');
      if (hasWordAssertion(node)) fail('Zero-width assertions are disallowed for approximate matching.');
      if (minimumLength(node) <= distance) fail('Approximate matching patterns that reduce to vacuous patterns are disallowed.');
    }
    return node;
  });
  try {
    return new MultiPatternMatcher(nodes, utf8, distance);
  } catch (error) {
    if (error instanceof RangeError) throw new ClickHouseError('BAD_ARGUMENTS', 'Pattern is too large.');
    throw error;
  }
}

function hasWordAssertion(node: RegexNode): boolean {
  return node.kind === 'assert' ? node.type === 'word' || node.type === 'notWord' :
    'items' in node ? node.items.some(hasWordAssertion) : 'item' in node && hasWordAssertion(node.item);
}

function multiMatchFunction(name: string, kind: MultiResult, fuzzy: boolean): ScalarFunction {
  const needleIndex = fuzzy ? 2 : 1;
  return {
    name, arguments: needleIndex + 1,
    result: (args, context) => {
      if (context.setting('allow_hyperscan') === false) {
        throw new ClickHouseError('FUNCTION_NOT_ALLOWED',
          "Hyperscan functions are disabled, because setting 'allow_hyperscan' is set to 0");
      }
      if (args[0]!.type !== 'String') throw patternArgumentError(args, 0, context);
      if (fuzzy) {
        const distance = integerType(args[1]!.type);
        if (distance === undefined || distance.signed || distance.bits > 64) throw patternArgumentError(args, 1, context);
      }
      const needles = args[needleIndex]!;
      if (!isArrayDataType(needles.type) || arrayElementDataType(needles.type) !== 'String') {
        throw patternArgumentError(args, needleIndex, context);
      }
      return kind === 'any' ? 'UInt8' : kind === 'index' ? 'UInt64' : 'Array(UInt64)' as DataType;
    },
    prepare: (args, context) => {
      let distance: number | undefined;
      if (fuzzy) {
        const argument = args[1]!;
        if (!argument.constant) {
          throw new ClickHouseError('ILLEGAL_COLUMN', `Argument at index 1 for function ${context.name} must be constant`);
        }
        if (integerType(argument.type)!.bits > 32) {
          throw new ClickHouseError('ILLEGAL_COLUMN',
            `Illegal column Const(${argument.declaredType}). The number is not const or does not fit in UInt32`);
        }
        distance = plainNumber(argument.value);
      }
      const limit = (setting: string): number => Number(context.setting(setting) ?? 0);
      const limits: MultiLimits = {
        rejectExpensive: context.setting('reject_expensive_hyperscan_regexps') !== false,
        length: limit('max_hyperscan_regexp_length'), totalLength: limit('max_hyperscan_regexp_total_length'),
      };
      const search = (matcher: MultiPatternMatcher | undefined, value: unknown): unknown => {
        const text = value as string | Uint8Array;
        if (kind === 'all') return matcher?.all(text).map(BigInt) ?? [];
        const first = matcher?.first(text) ?? 0;
        return kind === 'any' ? Number(first > 0) : BigInt(first);
      };
      const needles = args[needleIndex]!;
      if (needles.constant) {
        const matcher = compilePatterns(needles.value as readonly unknown[], distance, limits);
        return ([value]) => search(matcher, value);
      }
      if (args[0]!.constant) {
        throw new ClickHouseError('ILLEGAL_COLUMN',
          `Function '${context.name}' doesn't support search with non-constant needles in constant haystack`);
      }
      const matchers = new Map<string, MultiPatternMatcher | undefined>();
      return (values) => {
        const patterns = values[needleIndex] as readonly unknown[];
        const key = patterns.map((pattern) => bytesOf(pattern).toString('latin1')).join('\0');
        let matcher = matchers.get(key);
        if (matcher === undefined) {
          matcher = compilePatterns(patterns, distance, limits);
          if (matchers.size >= 64) matchers.clear();
          matchers.set(key, matcher);
        }
        return search(matcher, values[0]);
      };
    },
  };
}

function groupsFunction(name: string, type: DataType,
  collect: (pattern: Pattern) => (value: unknown) => unknown): ScalarFunction {
  return {
    name, arguments: 2,
    result: (args, context) => {
      if (!isStringLike(args[0]!.type)) {
        throw wrongArgument(args, 0, 'haystack', 'const String or const FixedString', context);
      }
      if (!isStringLike(args[1]!.type)) throw wrongArgument(args, 1, 'needle', 'const String or const FixedString', context);
      if (!args[1]!.constant) {
        throw wrongArgument(args, 1, 'needle', 'const String or const FixedString', context, 'ILLEGAL_COLUMN');
      }
      return type;
    },
    prepare: (args) => {
      const pattern = new Pattern(args[1]!.value);
      if (pattern.groupCount === 0) {
        throw new ClickHouseError('BAD_ARGUMENTS', `There are no groups in regexp: ${textOf(args[1]!.value)}`);
      }
      const evaluate = collect(pattern);
      return ([value]) => evaluate(value);
    },
  };
}

/** `extract` and `regexpPosition` treat an empty match like a missing one, unless the pattern is plain text. */
function firstGroup(pattern: Pattern, value: unknown, index: number): unknown {
  let result: unknown = '';
  pattern.forEachMatch(value, (groups) => { result = groups[index] ?? ''; return true; });
  return result;
}

function quoteMeta(value: unknown): unknown {
  const quote = (text: string): string => text.replace(/[\\|()^$.[\]?*+{:\-\0]/g, '\\$&');
  return typeof value === 'string' ? quote(value)
    : stringFromBytes(Buffer.from(quote(bytesOf(value).toString('latin1')), 'latin1'));
}

const POSITION_ARGUMENTS = ['haystack', 'pattern', 'position', 'occurrence', 'return_option', 'flags', 'subexpression'];

const regexpPosition: ScalarFunction = {
  name: 'regexpPosition', arguments: [2, 7],
  result: (args, context) => {
    if (args[0]!.type !== 'String') throw wrongArgument(args, 0, 'haystack', 'String', context);
    args.forEach((argument, index) => {
      if (index === 1 || index === 5) {
        if (argument.type !== 'String') throw wrongArgument(args, index, POSITION_ARGUMENTS[index]!, 'const String', context);
        if (!argument.constant) {
          throw wrongArgument(args, index, POSITION_ARGUMENTS[index]!, 'const String', context, 'ILLEGAL_COLUMN');
        }
      } else if (index > 0 && integerType(argument.type) === undefined) {
        throw wrongArgument(args, index, POSITION_ARGUMENTS[index]!, 'Integer', context);
      }
    });
    return 'UInt64';
  },
  prepare: (args, context) => {
    let ignoreCase = false;
    let multiline = false;
    let dotAll = false;
    for (const flag of args[5] === undefined ? '' : textOf(args[5].value)) {
      if (flag === 'i') ignoreCase = true;
      else if (flag === 'c') ignoreCase = false;
      else if (flag === 'm' || flag === 'n') multiline = true;
      else if (flag === 's') dotAll = true;
      else {
        throw new ClickHouseError('BAD_ARGUMENTS',
          `Unknown regex flag '${flag}' for function ${context.name}. Supported flags are 'i', 'c', 'm', 'n', 's'`);
      }
    }
    const source = textOf(args[1]!.value);
    const pattern = new Pattern(args[1]!.value, { ignoreCase, multiline, dotAll });
    const plain = source === '' || !/[\\^$.[|()?*+{]/.test(source);
    const integer = (values: readonly unknown[], index: number, missing: number): number =>
      args[index] === undefined ? missing : Number(BigInt.asIntN(64, plainBigInt(values[index])));
    const atLeastOne = (name: string, value: number): number => {
      if (value < 1) {
        throw new ClickHouseError('BAD_ARGUMENTS', `Argument '${name}' for function ${context.name} must be >= 1, got ${value}`);
      }
      return value;
    };
    return (values) => {
      const start = atLeastOne('position', integer(values, 2, 1)) - 1;
      const occurrence = atLeastOne('occurrence', integer(values, 3, 1));
      const option = integer(values, 4, 0);
      if (option !== 0 && option !== 1) {
        throw new ClickHouseError('BAD_ARGUMENTS',
          `Argument 'return_option' for function ${context.name} must be 0 or 1, got ${option}`);
      }
      const group = integer(values, 6, 0);
      if (group < 0 || group > pattern.groupCount) {
        throw new ClickHouseError('INDEX_OF_POSITIONAL_ARGUMENT_IS_OUT_OF_RANGE',
          `Argument 'subexpression' value ${group} for regexp pattern \`${source}\` in function ${context.name} is ` +
          `out-of-range, should be in [0, ${pattern.groupCount}]`);
      }
      const bytes = bytesOf(values[0]);
      let position = start;
      for (let count = 1; position <= bytes.length; count += 1) {
        const match = pattern.locate(bytes, position);
        if (match === undefined || match[0] === match[1] && !plain) return 0n;
        if (count === occurrence) {
          const from = match[group * 2]!;
          const to = match[group * 2 + 1]!;
          if (from < 0 || from === to && !plain) return 0n;
          return BigInt((option === 0 ? from : to) + 1);
        }
        position = Math.max(match[1]!, match[0]! + 1);
      }
      return 0n;
    };
  },
};

export const REGEXP_FUNCTIONS: readonly ScalarFunction[] = [
  likeFunction('like', false, like(false)),
  likeFunction('notLike', true, like(false)),
  likeFunction('ilike', false, like(true)),
  likeFunction('notILike', true, like(true)),
  likeFunction('similarTo', false, similar),
  likeFunction('notSimilarTo', true, similar),
  matchFunction('notMatch', true, false),
  matchFunction('matchCaseInsensitive', false, true),
  matchFunction('notMatchCaseInsensitive', true, true),
  multiMatchFunction('multiMatchAny', 'any', false),
  multiMatchFunction('multiMatchAnyIndex', 'index', false),
  multiMatchFunction('multiMatchAllIndices', 'all', false),
  multiMatchFunction('multiFuzzyMatchAny', 'any', true),
  multiMatchFunction('multiFuzzyMatchAnyIndex', 'index', true),
  multiMatchFunction('multiFuzzyMatchAllIndices', 'all', true),
  groupsFunction('extractGroups', 'Array(String)', (pattern) => (value) => {
    let result: readonly unknown[] = [];
    pattern.forEachMatch(value, (groups) => { result = groups.slice(1); return true; });
    return result;
  }),
  groupsFunction('extractAllGroupsVertical', 'Array(Array(String))', (pattern) => (value) => {
    const result: unknown[] = [];
    if (value !== '') pattern.forEachMatch(value, (groups) => { result.push(groups.slice(1)); });
    return result;
  }),
  groupsFunction('extractAllGroupsHorizontal', 'Array(Array(String))', (pattern) => (value) => {
    const result: unknown[][] = Array.from({ length: pattern.groupCount }, () => []);
    if (value !== '') {
      pattern.forEachMatch(value, (groups) => { result.forEach((column, index) => column.push(groups[index + 1])); });
    }
    return result;
  }),
  {
    name: 'regexpExtract', arguments: [2, 3],
    result: (args, context) => {
      if (args[0]!.type !== 'String') throw wrongArgument(args, 0, 'haystack', 'String', context);
      if (args[1]!.type !== 'String') throw wrongArgument(args, 1, 'pattern', 'const String', context);
      if (args[2] !== undefined && integerType(args[2].type) === undefined) {
        throw wrongArgument(args, 2, 'index', 'Integer', context);
      }
      if (!args[1]!.constant) throw wrongArgument(args, 1, 'pattern', 'const String', context, 'ILLEGAL_COLUMN');
      return 'String';
    },
    prepare: (args, context) => {
      const pattern = new Pattern(args[1]!.value);
      const source = textOf(args[1]!.value);
      const missing = Math.min(pattern.groupCount, 1);
      return ([value, , position]) => {
        const index = args[2] === undefined ? missing : plainNumber(position);
        if (index < 0 || index > pattern.groupCount) {
          throw new ClickHouseError('INDEX_OF_POSITIONAL_ARGUMENT_IS_OUT_OF_RANGE',
            `Index value ${index} for regexp pattern \`${source}\` in function ${context.name} is out-of-range, ` +
            `should be in [0, ${pattern.groupCount + 1})`);
        }
        return firstGroup(pattern, value, index);
      };
    },
  },
  regexpPosition,
  tokensForLikePattern,
  {
    name: 'regexpQuoteMeta', arguments: 1,
    result: (args, context) => {
      if (args[0]!.type !== 'String') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Illegal type ${args[0]!.declaredType} of 1 argument of function ${context.name}. Must be String`);
      }
      return 'String';
    },
    prepare: () => ([value]) => quoteMeta(value),
  },
];
