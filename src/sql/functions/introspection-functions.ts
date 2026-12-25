import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import { ANY_COUNT, checkArguments, STRING_RULE, type ArgumentRule } from './argument-errors.js';
import { demangleSymbol } from './demangler.js';
import { nullable, withoutNullable, type FunctionArgument, type FunctionContext, type ScalarFunction } from './registry.js';

function checkAllowed(context: FunctionContext): void {
  if (context.setting('allow_introspection_functions') !== true) {
    throw new ClickHouseError('FUNCTION_NOT_ALLOWED',
      `${context.user}: Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0`);
  }
}

/** The functions check the permission before the arguments, also for NULL. */
function introspectionFunction(
  name: string, check: (args: readonly FunctionArgument[], context: FunctionContext) => void, result: DataType,
  evaluate: (value: unknown) => unknown,
): ScalarFunction {
  return {
    name, arguments: ANY_COUNT, nulls: 'custom',
    result: (args, context) => {
      checkAllowed(context);
      if (args.length !== 1) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
          `Number of arguments for function ${context.name} doesn't match: passed ${args.length}, should be 1`);
      }
      const { type } = args[0]!;
      if (type === 'Nullable(Nothing)') return type;
      const plain = withoutNullable(type);
      check([{ ...args[0]!, type: plain }], context);
      return plain === type ? result : nullable(result);
    },
    prepare: () => ([value]) => value === null ? null : evaluate(value),
  };
}

function checkAddress(args: readonly FunctionArgument[], context: FunctionContext): void {
  if (args[0]!.type !== 'UInt64') {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `The only argument for function ${context.name} must be UInt64. Found ${args[0]!.declaredType} instead`);
  }
}

const ADDRESS_RULE: ArgumentRule = {
  name: 'address_of_binary_instruction', expected: 'UInt64', accepts: (type) => type === 'UInt64',
};

/*
 * The server runs as JavaScript, so no address belongs to a symbol or a source line. The functions then return what
 * ClickHouse returns for such an address: no symbol, and the path of the executable instead of a line.
 */
export const INTROSPECTION_FUNCTIONS: readonly ScalarFunction[] = [
  introspectionFunction('addressToSymbol', (args, context) => { checkArguments(args, context, [ADDRESS_RULE]); }, 'String',
    () => ''),
  introspectionFunction('addressToLine', checkAddress, 'String', () => process.execPath),
  introspectionFunction('addressToLineWithInlines', checkAddress, 'Array(String)', () => [process.execPath]),
  introspectionFunction('demangle', (args, context) => {
    checkArguments(args, context, [{ ...STRING_RULE, name: 'symbol' }]);
  }, 'String', (value) => typeof value === 'string' ? demangleSymbol(value) : value),
];
