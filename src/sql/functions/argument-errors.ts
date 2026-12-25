import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import type { FunctionArgument, FunctionContext } from './registry.js';
import { integerType } from './support.js';

function ordinal(position: number): string {
  const suffix = position % 100 >= 11 && position % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][position % 10] ?? 'th';
  return `${position}${suffix}`;
}

/** The error of functions that describe their arguments by name. */
export function wrongArgument(
  args: readonly FunctionArgument[], index: number, name: string, expected: string, context: FunctionContext,
  error: 'ILLEGAL_TYPE_OF_ARGUMENT' | 'ILLEGAL_COLUMN' = 'ILLEGAL_TYPE_OF_ARGUMENT',
): ClickHouseError {
  return new ClickHouseError(error, `A value of illegal type was provided as ${ordinal(index + 1)} argument ` +
    `'${name}' to function '${context.name}'. Expected: ${expected}, got: ${args[index]!.declaredType}`);
}

export interface ArgumentRule {
  readonly name: string;
  /** The accepted types as the error message shows them. */
  readonly expected: string;
  readonly constant?: true;
  accepts(type: DataType): boolean;
}

export const STRING_RULE = { expected: 'String', accepts: (type: DataType): boolean => type === 'String' };
export const NATIVE_INTEGER_RULE = {
  expected: 'Int8/Int16/Int32/Int64/UInt8/UInt16/UInt32/UInt64',
  accepts: (type: DataType): boolean => (integerType(type)?.bits ?? 256) <= 64,
};

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Checks the argument count and types in the order and with the messages of ClickHouse's common validator. */
export function checkArguments(
  args: readonly FunctionArgument[], context: FunctionContext,
  mandatory: readonly ArgumentRule[], optional: readonly ArgumentRule[] = [],
): void {
  if (args.length < mandatory.length || args.length > mandatory.length + optional.length) {
    const expected = optional.length === 0 ? plural(mandatory.length, 'argument') :
      `${plural(mandatory.length, 'mandatory argument')} and ${plural(optional.length, 'optional argument')}`;
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'An incorrect number of arguments was specified for function ' +
      `'${context.name}'. Expected ${expected}, got ${plural(args.length, 'argument')}`);
  }
  args.forEach((argument, index) => {
    const rule = mandatory[index] ?? optional[index - mandatory.length]!;
    const expected = `${rule.constant === true ? 'const ' : ''}${rule.expected}`;
    if (!rule.accepts(argument.type)) throw wrongArgument(args, index, rule.name, expected, context);
    if (rule.constant === true && !argument.constant) {
      throw wrongArgument(args, index, rule.name, expected, context, 'ILLEGAL_COLUMN');
    }
  });
}

/** The range for functions that report a wrong argument count with their own message. */
export const ANY_COUNT = [0, Infinity] as const;
