import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import type { FunctionArgument, FunctionContext } from './registry.js';
import { integerType } from './support.js';

// The messages of ClickHouse's shared argument validator (validateFunctionArguments).

const ORDINALS = ['1st', '2nd', '3rd', '4th', '5th'];

export interface ArgumentRule {
  readonly name: string;
  readonly description: string;
  readonly accepts: (type: DataType) => boolean;
  readonly constant?: true;
}

const counted = (count: number, word: string): string => `${count} ${word}argument${count === 1 ? '' : 's'}`;

function expectedCounts(mandatory: number, optional: number): string {
  const parts = [counted(mandatory, 'mandatory '), counted(optional, 'optional ')];
  return parts.filter((_, index) => (index === 0 ? mandatory : optional) > 0).join(' and ');
}

/** Checks the argument count and types. The first `required` rules are mandatory. */
export function checkArguments(
  args: readonly FunctionArgument[], rules: readonly ArgumentRule[], required: number, context: FunctionContext,
): void {
  if (args.length < required || args.length > rules.length) {
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
      `An incorrect number of arguments was specified for function '${context.name}'. Expected ` +
      `${expectedCounts(required, rules.length - required)}, got ${counted(args.length, '')}`);
  }
  args.forEach((argument, index) => {
    const rule = rules[index]!;
    const valid = rule.accepts(argument.type);
    if (valid && (rule.constant !== true || argument.constant)) return;
    throw new ClickHouseError(valid ? 'ILLEGAL_COLUMN' : 'ILLEGAL_TYPE_OF_ARGUMENT',
      `A value of illegal type was provided as ${ORDINALS[index] ?? `${index + 1}th`} argument '${rule.name}' to function ` +
      `'${context.name}'. Expected: ${rule.description}, got: ${argument.declaredType}`);
  });
}

/** The short form that most functions use. */
export function illegalArgument(argument: FunctionArgument, context: FunctionContext): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Illegal type ${argument.declaredType} of argument of function ${context.name}`);
}

/** UInt8 to UInt64 and Bool. */
export function isNativeUnsigned(type: DataType): boolean {
  const layout = integerType(type);
  return layout !== undefined && !layout.signed && layout.bits <= 64;
}
