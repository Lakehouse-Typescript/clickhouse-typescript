import { ClickHouseError } from '../../error-definitions.js';
import {
  isDynamicValue, isLowCardinalityDataType, isVariantDataType, lowCardinalityElementDataType, variantDataTypes, type DataType,
} from '../../storage/types.js';
import {
  canBeNullable, type FunctionArgument, type FunctionContext, type FunctionEvaluator, type ScalarFunction,
} from './registry.js';
import { integerType, isFloat, isStringLike } from './support.js';

const ORDINALS = ['th', 'st', 'nd', 'rd'];

function ordinal(position: number): string {
  return `${position}${position % 100 > 10 && position % 100 < 14 ? 'th' : ORDINALS[position % 10] ?? 'th'}`;
}

/** The type inside LowCardinality, or the type itself. */
export function withoutLowCardinality(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) as DataType : type;
}

/** What ClickHouse's argument descriptions say about one argument. */
export interface ExpectedArgument {
  readonly name: string;
  /** Text after "Expected:" in the error message. */
  readonly expected: string;
  accepts(type: DataType): boolean;
}

export const isUnsignedInteger = (type: DataType): boolean => type !== 'Bool' && integerType(type)?.signed === false;
export const isNativeInteger = (type: DataType): boolean => type !== 'Bool' && integerType(type) !== undefined;

export function expectArgument(name: string, expected: string, accepts: (type: DataType) => boolean): ExpectedArgument {
  return { name, expected, accepts };
}

export function expectType(name: string, type: DataType): ExpectedArgument {
  return { name, expected: type, accepts: (actual) => actual === type };
}

export const expectFloat = (name: string): ExpectedArgument => expectArgument(name, 'Float*', isFloat);
export const expectString = (name: string): ExpectedArgument =>
  expectArgument(name, 'String or FixedString', isStringLike);
export const expectInteger = (name: string): ExpectedArgument => expectArgument(name, '(U)Int*', isNativeInteger);

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Checks argument types, and the argument count of functions with optional arguments, with ClickHouse's messages. */
export function checkArguments(
  args: readonly FunctionArgument[], context: FunctionContext,
  mandatory: readonly ExpectedArgument[], optional: readonly ExpectedArgument[] = [],
): void {
  if (args.length < mandatory.length || args.length > mandatory.length + optional.length) {
    const tail = optional.length === 0 ? '' : ` and ${plural(optional.length, 'optional argument')}`;
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
      `An incorrect number of arguments was specified for function '${context.name}'. Expected ` +
      `${plural(mandatory.length, optional.length === 0 ? 'argument' : 'mandatory argument')}${tail}, ` +
      `got ${plural(args.length, 'argument')}`);
  }
  args.forEach((argument, index) => {
    const expected = mandatory[index] ?? optional[index - mandatory.length]!;
    if (expected.accepts(argument.type)) return;
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `A value of illegal type was provided as ${ordinal(index + 1)} argument '${expected.name}' to function ` +
      `'${context.name}'. Expected: ${expected.expected}, got: ${argument.declaredType}`);
  });
}

/**
 * Lets a function accept Variant arguments, such as Geometry, like ClickHouse does by default: it runs once for each type
 * inside the Variant, and the result is NULL for NULL.
 */
export function withVariants(definition: ScalarFunction): ScalarFunction {
  const variantAt = (args: readonly FunctionArgument[]): number => args.findIndex(({ type }) => isVariantDataType(type));
  const replaced = (args: readonly FunctionArgument[], position: number, type: DataType): readonly FunctionArgument[] =>
    args.map((argument, index) => index !== position ? argument : {
      ...argument, type, declaredType: type,
      ...argument.constant && isDynamicValue(argument.value) ? { value: argument.value.value } : {},
    });

  const result = (args: readonly FunctionArgument[], context: FunctionContext): DataType => {
    const position = variantAt(args);
    if (position < 0) return definition.result(args, context);
    const types: DataType[] = [];
    let failure: unknown;
    for (const type of variantDataTypes(args[position]!.type)) {
      try {
        types.push(result(replaced(args, position, type), context));
      } catch (error) {
        failure ??= error;
      }
    }
    if (types.length === 0) throw failure;
    const type = types.every((candidate) => candidate === types[0]) ? types[0]! : context.commonType(types);
    if (type === undefined) throw failure ?? new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Function ${context.name} has no common result type`);
    return canBeNullable(type) ? `Nullable(${type})` as DataType : type;
  };

  const prepare = (args: readonly FunctionArgument[], context: FunctionContext): FunctionEvaluator => {
    const position = variantAt(args);
    if (position < 0) return definition.prepare(args, context, definition.result(args, context));
    const evaluators = new Map<string, FunctionEvaluator>();
    return (values, row) => {
      const value = values[position];
      if (!isDynamicValue(value)) return null;
      let evaluate = evaluators.get(value.type);
      if (evaluate === undefined) {
        const concrete = replaced(args, position, value.type as DataType);
        if (variantAt(concrete) < 0) definition.result(concrete, context);
        evaluate = prepare(concrete, context);
        evaluators.set(value.type, evaluate);
      }
      const plain = [...values];
      plain[position] = value.value;
      return evaluate(plain, row);
    };
  };
  return { ...definition, result, prepare: (args, context) => prepare(args, context) };
}
