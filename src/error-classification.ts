import { ERROR_CODES, type ErrorName } from './error-codes.js';
import { ClickHouseError, RowBinaryIncompleteError } from './error-definitions.js';

/** The version that error messages and the version() function report. */
export const SERVER_VERSION = '26.10.2.103';

const namesByCode = new Map<number, ErrorName>(
  (Object.entries(ERROR_CODES) as [ErrorName, number][]).map(([name, code]) => [code, name]),
);

export function errorNameOfCode(code: number): ErrorName | undefined {
  return namesByCode.get(code);
}

/**
 * ClickHouse error names for messages of errors that carry no code of their own. The first match wins, so specific
 * patterns come before general ones.
 */
const MESSAGE_RULES: readonly (readonly [RegExp, ErrorName])[] = [
  [/\bnot (?:been )?(?:allowed|granted)\b.*privilege|privilege is required|not enough privileges|access denied/i, 'ACCESS_DENIED'],
  [/^Authentication failed/i, 'AUTHENTICATION_FAILED'],
  [/readonly mode|read-only (?:query|session|mode)/i, 'READONLY'],
  [/^Unknown setting/i, 'UNKNOWN_SETTING'],
  [/^Invalid arguments for |^Cannot apply |^Expected a number, received |^Illegal types? /, 'ILLEGAL_TYPE_OF_ARGUMENT'],
  [/^Array type .* does not have a scalar base type/, 'ILLEGAL_TYPE_OF_ARGUMENT'],
  [/^Unsupported window function/, 'UNKNOWN_AGGREGATE_FUNCTION'],
  [/^Expected ALL or DISTINCT after UNION/, 'EXPECTED_ALL_OR_DISTINCT'],
  [/^(?:Unknown|Unsupported) function|function .* does not exist/i, 'UNKNOWN_FUNCTION'],
  [/^Unknown aggregate function/i, 'UNKNOWN_AGGREGATE_FUNCTION'],
  [/^(?:Unknown|Missing) (?:column|identifier|expression)|column .* (?:does not exist|not found)|^There is no column/i, 'UNKNOWN_IDENTIFIER'],
  [/^(?:Column|Identifier) .* is ambiguous|^Ambiguous/i, 'AMBIGUOUS_IDENTIFIER'],
  [/^Database .* does not exist|unknown database/i, 'UNKNOWN_DATABASE'],
  [/^Database .* already exists/i, 'DATABASE_ALREADY_EXISTS'],
  [/^(?:Table|View|Dictionary|Temporary table) .* already exists/i, 'TABLE_ALREADY_EXISTS'],
  [/^(?:Table|View|Dictionary|Temporary table|Unknown table).*(?:does not exist|not found)?$/i, 'UNKNOWN_TABLE'],
  [/\btable\b.* does not exist/i, 'UNKNOWN_TABLE'],
  [/^User .* (?:does not exist|not found)/i, 'UNKNOWN_USER'],
  [/^Role .* (?:does not exist|not found)/i, 'UNKNOWN_ROLE'],
  [/unknown (?:data )?type|^(?:Unsupported|Invalid) data type/i, 'UNKNOWN_TYPE'],
  [/^(?:Unknown|Unsupported) (?:output |input )?format/i, 'UNKNOWN_FORMAT'],
  [/^(?:Unknown|Unsupported) (?:table )?engine/i, 'UNKNOWN_STORAGE'],
  [/parameter '?[\w]+'? .*(?:not set|missing)|^Missing value for query parameter|^Query parameter/i, 'UNKNOWN_QUERY_PARAMETER'],
  [/division by zero/i, 'ILLEGAL_DIVISION'],
  [/^Aggregate function .* (?:inside|is not allowed|nested)/i, 'ILLEGAL_AGGREGATION'],
  [/must (?:appear|be) (?:in|under) .*(?:GROUP BY|aggregate)|not under aggregate function/i, 'NOT_AN_AGGREGATE'],
  [/scalar subquery returned more than one/i, 'INCORRECT_RESULT_OF_SCALAR_SUBQUERY'],
  [/decimal.*overflow|overflow.*decimal/i, 'DECIMAL_OVERFLOW'],
  [/memory limit/i, 'MEMORY_LIMIT_EXCEEDED'],
  [/timeout|timed out/i, 'TIMEOUT_EXCEEDED'],
  [/larger than|exceeds the (?:maximum|limit)|too large|too many elements/i, 'TOO_LARGE_ARRAY_SIZE'],
  [/array sizes? (?:do|are|must)|equal length|different sizes/i, 'SIZES_OF_ARRAYS_DONT_MATCH'],
  [/accepts? (?:exactly |at (?:least|most) |between |only )?(?:zero|no|one|two|three|four|\d+)|number of arguments|invalid argument count|expects? (?:exactly |at (?:least|most) |between |only )?(?:zero|no|one|two|three|four|five|\d+)(?: (?:to|or) \w+)? (?:\w+ )?arguments?/i, 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH'],
  [/no (?:common )?supertype|no lossless common type|no common (?:\w+ )?type|incompatible types/i, 'NO_COMMON_TYPE'],
  [/^(?:Cannot|Could not) parse .*uuid|invalid uuid/i, 'CANNOT_PARSE_UUID'],
  [/^(?:Cannot|Could not) parse .*ipv4|invalid ipv4/i, 'CANNOT_PARSE_IPV4'],
  [/^(?:Cannot|Could not) parse .*ipv6|invalid ipv6/i, 'CANNOT_PARSE_IPV6'],
  [/^(?:Cannot|Could not) parse .*date\s?time|invalid date\s?time/i, 'CANNOT_PARSE_DATETIME'],
  [/^(?:Cannot|Could not) parse .*date|invalid date/i, 'CANNOT_PARSE_DATE'],
  [/invalid regular expression|cannot compile/i, 'CANNOT_COMPILE_REGEXP'],
  [/out of (?:its )?(?:range|bounds?)|outside (?:its|the)/i, 'ARGUMENT_OUT_OF_BOUND'],
  [/^(?:Cannot|Could not) (?:parse|read)|^Invalid (?:\w+ )?(?:value|input|literal|number|integer)/i, 'CANNOT_PARSE_INPUT_ASSERTION_FAILED'],
  [/\bcannot (?:process|accept|use|be used)\b|expects? (?:an? |constant |the )?\w+|illegal type|must (?:be|have) (?:an? )?\w+/i, 'ILLEGAL_TYPE_OF_ARGUMENT'],
  [/not (?:yet )?(?:supported|implemented)|^Unsupported/i, 'NOT_IMPLEMENTED'],
];

export interface ErrorDescription {
  readonly code: number;
  readonly name: ErrorName;
  readonly message: string;
}

/** The limits of JavaScript itself. */
const ENGINE_LIMITS: readonly (readonly [RegExp, ErrorName, string])[] = [
  [/maximum size exceeded$|^Invalid (?:array|string|typed array) length|^Array buffer allocation failed/, 'MEMORY_LIMIT_EXCEEDED',
    'Memory limit exceeded: the query needs a table, an array or a string that is larger than JavaScript allows'],
  [/^Maximum call stack size exceeded/, 'TOO_DEEP_RECURSION', 'Stack size too large'],
];

export function describeError(error: unknown): ErrorDescription {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ClickHouseError) {
    return { code: error.code, name: namesByCode.get(error.code) ?? 'UNKNOWN_EXCEPTION', message };
  }
  if (error instanceof RangeError) {
    const limit = ENGINE_LIMITS.find(([pattern]) => pattern.test(message));
    if (limit !== undefined) return { code: ERROR_CODES[limit[1]], name: limit[1], message: limit[2] };
  }
  const name = error instanceof SyntaxError ? 'SYNTAX_ERROR' :
    error instanceof RowBinaryIncompleteError ? 'CANNOT_READ_ALL_DATA' :
      MESSAGE_RULES.find(([pattern]) => pattern.test(message))?.[1] ?? 'BAD_ARGUMENTS';
  return { code: ERROR_CODES[name], name, message };
}

/** Error text in the layout of the ClickHouse HTTP interface. */
export function errorText({ code, name, message }: ErrorDescription, withVersion = true): string {
  const separator = /[.!?]$/.test(message) ? ' ' : '. ';
  return `Code: ${code}. DB::Exception: ${message}${separator}(${name})` +
    `${withVersion ? ` (version ${SERVER_VERSION} (official build))` : ''}\n`;
}

const STATUS_BY_NAME: Partial<Record<ErrorName, number>> = {
  REQUIRED_PASSWORD: 401,
  UNKNOWN_USER: 403, WRONG_PASSWORD: 403, ACCESS_DENIED: 403, SET_NON_GRANTED_ROLE: 403, AUTHENTICATION_FAILED: 403,
  REQUIRED_SECOND_FACTOR: 403,
  UNKNOWN_FUNCTION: 404, UNKNOWN_IDENTIFIER: 404, UNKNOWN_TYPE: 404, UNKNOWN_STORAGE: 404, UNKNOWN_TABLE: 404,
  UNKNOWN_AGGREGATE_FUNCTION: 404, UNKNOWN_FORMAT: 404, UNKNOWN_TYPE_OF_QUERY: 404, UNKNOWN_DATABASE: 404,
  UNKNOWN_SETTING: 404, UNKNOWN_DIRECTION_OF_SORTING: 404, UNKNOWN_DATABASE_ENGINE: 404, UNKNOWN_ROLE: 404,
  TIMEOUT_EXCEEDED: 408, HTTP_LENGTH_REQUIRED: 411, QUERY_IS_TOO_LARGE: 413, UNSUPPORTED_MEDIA_TYPE: 415, NOT_IMPLEMENTED: 501,
  CANNOT_OPEN_FILE: 503, SOCKET_TIMEOUT: 503, CANNOT_SCHEDULE_TASK: 503, ASYNC_INSERT_FLUSH_TIMEOUT: 503,
  ...Object.fromEntries((['CANNOT_PARSE_TEXT', 'THERE_IS_NO_COLUMN', 'DUPLICATE_COLUMN', 'CANNOT_PARSE_ESCAPE_SEQUENCE',
    'CANNOT_PARSE_INPUT_ASSERTION_FAILED', 'CANNOT_PARSE_QUOTED_STRING', 'BAD_ARGUMENTS', 'UNKNOWN_ELEMENT_IN_AST',
    'CANNOT_PARSE_DATE', 'CANNOT_PARSE_DATETIME', 'ILLEGAL_COLUMN', 'TYPE_MISMATCH', 'SYNTAX_ERROR', 'CANNOT_PARSE_NUMBER',
    'INCORRECT_DATA', 'UNKNOWN_TYPE_OF_AST_NODE', 'TOO_DEEP_AST', 'TOO_BIG_AST', 'UNEXPECTED_AST_STRUCTURE',
    'VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE', 'CANNOT_PARSE_UUID', 'CANNOT_COMPILE_REGEXP', 'CANNOT_PARSE_DOMAIN_VALUE_FROM_STRING',
    'CANNOT_PARSE_IPV4', 'CANNOT_PARSE_IPV6'] as const).map((name) => [name, 400])),
};

/** The HTTP status that ClickHouse returns for an error that happens before the first result row. */
export function httpStatusForError(error: ErrorDescription): number {
  return STATUS_BY_NAME[error.name] ?? 500;
}
