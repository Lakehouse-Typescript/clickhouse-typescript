import { ClickHouseError } from '../error-definitions.js';
import { aggregateFunctionDisplayName } from '../storage/types.js';
import { functionCatalogRows } from './function-catalog.js';

let functionNames: ReadonlyMap<string, string> | undefined;

/** The name of a function in the letter case of its definition. */
function writtenName(name: string): string {
  functionNames ??= new Map(functionCatalogRows().map((row) => [String(row.name).toLowerCase(), String(row.name)]));
  return functionNames.get(name.toLowerCase()) ?? name;
}

export function nonConstantArgument(name: string, index: number): ClickHouseError {
  return new ClickHouseError('ILLEGAL_COLUMN', `Argument at index ${index} for function ${writtenName(name)} must be constant`);
}

export function nonConstantTimeZone(argument: string): ClickHouseError {
  return new ClickHouseError('ILLEGAL_COLUMN', `Illegal column ${argument} of time zone argument of function, must be a constant string`);
}

export function wrongIntervalSize(name: string): ClickHouseError {
  return new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Value for 2nd argument of function ${writtenName(name)} must be positive`);
}

export function wrongParameterCount(message: string): ClickHouseError {
  return new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', message);
}

export function withoutParameters(name: string): ClickHouseError {
  return new ClickHouseError('AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS',
    `Aggregate function ${aggregateFunctionDisplayName(name)} cannot have parameters`);
}

export function nonConstantParameter(name: string, parameter: string): ClickHouseError {
  return new ClickHouseError('BAD_ARGUMENTS',
    `Parameter for function '${aggregateFunctionDisplayName(name)}' expected to have constant value. Actual: ${parameter}`);
}

function kindOf(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'string' || value instanceof Uint8Array) return 'String';
  return Array.isArray(value) ? 'Array' : 'Object';
}

/** Reads a parameter of an aggregate function that has to be a number. */
export function numericParameter(value: unknown, type: 'double' | 'unsigned long'): number | bigint {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'bigint') return value;
  throw new ClickHouseError('CANNOT_CONVERT_TYPE', `Cannot convert ${kindOf(value)} to ${type}`);
}

export function quantileLevel(value: unknown): number {
  const level = Number(numericParameter(value, 'double'));
  if (!(level >= 0 && level <= 1)) throw new ClickHouseError('PARAMETER_OUT_OF_BOUND', 'Quantile level is out of range [0..1]');
  return level;
}

/** Checks how many levels a quantile function has got, not counting the accuracy that some take first. */
export function checkQuantileParameters(name: string, count: number, accuracy: boolean): void {
  const levels = accuracy ? count - 1 : count;
  if (levels < 0) throw wrongParameterCount(`Aggregate function ${aggregateFunctionDisplayName(name)} requires at least one param`);
  if (!name.startsWith('quantiles')) {
    if (levels <= 1) return;
    throw wrongParameterCount(`Aggregate function ${aggregateFunctionDisplayName(name)} requires one level parameter or less`);
  }
  if (levels === 0) throw wrongParameterCount('Aggregate function for calculation of multiple quantiles require at least one parameter');
}
