import { ClickHouseError } from '../../error-definitions.js';
import { isClickHouseTimeZone, type DataType } from '../../storage/types.js';
import type { FunctionArgument, FunctionContext } from './registry.js';
import { isStringLike, textOf } from './support.js';

/** One argument in the signature of a function that checks its arguments by name. */
export interface ArgumentRule {
  readonly name: string;
  /** The accepted types, as the error message shows them. */
  readonly expected: string;
  readonly accepts: (type: DataType) => boolean;
  /** Whether the argument must be constant, and whether the error message says so. */
  readonly constant?: true | 'unmentioned';
}

const ORDINALS = ['th', 'st', 'nd', 'rd'];

export function ordinal(position: number): string {
  const tens = position % 100;
  return `${position}${tens >= 11 && tens <= 13 ? 'th' : ORDINALS[position % 10] ?? 'th'}`;
}

function counted(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** Checks argument count, types and constness with ClickHouse's messages. */
export function checkArguments(
  args: readonly FunctionArgument[], context: FunctionContext, mandatory: readonly ArgumentRule[],
  optional: readonly ArgumentRule[] = [],
): void {
  if (args.length < mandatory.length || args.length > mandatory.length + optional.length) {
    const expected = optional.length === 0 ? counted(mandatory.length, 'argument') :
      `${counted(mandatory.length, 'mandatory argument')} and ${counted(optional.length, 'optional argument')}`;
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
      `An incorrect number of arguments was specified for function '${context.name}'. Expected ${expected}, ` +
      `got ${counted(args.length, 'argument')}`);
  }
  args.forEach((argument, index) => {
    const rule = mandatory[index] ?? optional[index - mandatory.length]!;
    const valid = rule.accepts(argument.type);
    if (valid && (rule.constant === undefined || argument.constant)) return;
    throw new ClickHouseError(valid ? 'ILLEGAL_COLUMN' : 'ILLEGAL_TYPE_OF_ARGUMENT',
      `A value of illegal type was provided as ${ordinal(index + 1)} argument '${rule.name}' to function '${context.name}'. ` +
      `Expected: ${rule.constant === true ? 'const ' : ''}${rule.expected}, got: ${argument.declaredType}`);
  });
}

export function wrongArgumentCount(context: FunctionContext, count: number, expected: string): ClickHouseError {
  return new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
    `Number of arguments for function ${context.name} doesn't match: passed ${count}, should be ${expected}`);
}

export function requireConstantArgument(args: readonly FunctionArgument[], index: number, context: FunctionContext): unknown {
  const argument = args[index]!;
  if (!argument.constant) {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Argument at index ${index} for function ${context.name} must be constant`);
  }
  return argument.value;
}

export const unknownTimeZone = (zone: string): ClickHouseError => new ClickHouseError('BAD_ARGUMENTS',
  `Time zone ${zone} is not supported. Use a name from \`system.time_zones\`, or a fixed UTC offset spelled \`Fixed/UTC±HH:MM:SS\`, ` +
  'which has to be a whole number of quarters of an hour, no further from UTC than 14 hours');

export function requireTimeZone(zone: string): string {
  if (!isClickHouseTimeZone(zone)) throw unknownTimeZone(zone);
  return zone;
}

/** The time zone in an optional constant argument. An empty name means the default time zone. */
export function timeZoneArgument(args: readonly FunctionArgument[], index: number, context: FunctionContext): string | undefined {
  if (args[index] === undefined) return undefined;
  const zone = textOf(requireConstantArgument(args, index, context));
  return zone === '' ? undefined : requireTimeZone(zone);
}

export const TIME_ZONE_RULE: ArgumentRule = { name: 'timezone', expected: 'String', accepts: isStringLike, constant: true };
