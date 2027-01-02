import { ARRAY_TRANSFORMS } from './array-transforms.js';
import { ClickHouseError } from '../../error-definitions.js';
import { arrayElementDataType, isArrayDataType, type DataType } from '../../storage/types.js';
import { identityKey } from '../../storage/value-identity.js';
import { illegalType, type FunctionArgument, type FunctionContext, type ScalarFunction } from './registry.js';

const MANY = 1000;

/** Gives each value a number: which distinct value it is (`dense`), or how often it has occurred so far. */
class Enumeration {
  private readonly numbers = new Map<unknown, number>();
  constructor(private readonly dense: boolean) {}

  next(value: unknown): number {
    const key = identityKey(value);
    const known = this.numbers.get(key);
    if (this.dense) {
      if (known !== undefined) return known;
      this.numbers.set(key, this.numbers.size + 1);
      return this.numbers.size;
    }
    const count = (known ?? 0) + 1;
    this.numbers.set(key, count);
    return count;
  }
}

function enumerate(name: string, dense: boolean): ScalarFunction {
  return {
    name, arguments: [1, MANY],
    result(args, context) {
      args.forEach((argument, index) => {
        if (!isArrayDataType(argument.type)) throw illegalType(context, argument.type, index, 'Array');
      });
      return 'Array(UInt32)';
    },
    prepare: () => (values) => {
      const arrays = values as readonly (readonly unknown[])[];
      const first = arrays[0]!;
      if (arrays.some((array) => array.length !== first.length)) {
        throw new ClickHouseError('SIZES_OF_ARRAYS_DONT_MATCH', `Lengths of all arrays passed to ${name} must be equal`);
      }
      const numbers = new Enumeration(dense);
      if (arrays.length === 1) return first.map((value) => numbers.next(value));
      return first.map((_, index) => numbers.next(arrays.map((array) => array[index])));
    },
  };
}

interface RankedArguments {
  readonly clearDepth: number;
  readonly maxDepth: number;
  /** The positions of the arrays, and how many of their levels are looked into. */
  readonly arrays: readonly { readonly position: number; readonly depth: number }[];
}

function arrayDepth(type: DataType): number {
  let depth = 0;
  for (let inner = type; isArrayDataType(inner); inner = arrayElementDataType(inner)) depth += 1;
  return depth;
}

/** Reads `([clear_depth,] array [, depth], array [, depth], …)`. */
function rankedArguments(args: readonly FunctionArgument[], context: FunctionContext): RankedArguments {
  const refuse = (message: string): ClickHouseError => new ClickHouseError('BAD_ARGUMENTS', message);
  const positive = ({ type, constant, value }: FunctionArgument): number | undefined =>
    constant && /^U?Int(?:8|16|32|64)$/.test(type) && Number(value) > 0 ? Number(value) : undefined;
  let position = 0;
  let clearDepth = 1;
  if (!isArrayDataType(args[0]!.type)) {
    const depth = positive(args[0]!);
    if (args.length === 1) throw refuse(`Incorrect arguments for function ${context.name}: At least one array should be passed`);
    if (depth === undefined) throw refuse(`First argument of ${context.name} must be a positive integer`);
    clearDepth = depth;
    position = 1;
  }
  const arrays: { position: number; depth: number }[] = [];
  while (position < args.length) {
    const { type } = args[position]!;
    if (!isArrayDataType(type)) {
      throw refuse(`Incorrect argument ${position + 1} type of function ${context.name}. Expected an Array, got ${type}`);
    }
    const array = { position, depth: arrayDepth(type) };
    const next = args[position + 1];
    if (next !== undefined && !isArrayDataType(next.type)) {
      const depth = positive(next);
      if (depth === undefined) throw refuse(`Incorrect argument ${position + 2} of function ${context.name}. Expected a positive integer`);
      if (depth > array.depth) {
        throw refuse(`Incorrect argument ${position + 2} of function ${context.name}. ` +
          `Required depth '${depth}' is larger than the array depth (${array.depth})`);
      }
      array.depth = depth;
      position += 1;
    }
    arrays.push(array);
    position += 1;
  }
  const maxDepth = Math.max(...arrays.map(({ depth }) => depth));
  if (clearDepth > maxDepth) {
    throw refuse(`Incorrect arguments for function ${context.name}: ` +
      `clear_depth (${clearDepth}) can't be larger than max_array_depth (${maxDepth})`);
  }
  return { clearDepth, maxDepth, arrays };
}

function enumerateRanked(name: string, dense: boolean): ScalarFunction {
  return {
    name, arguments: [1, MANY],
    result(args, context) {
      const { maxDepth } = rankedArguments(args, context);
      return `${'Array('.repeat(maxDepth)}UInt32${')'.repeat(maxDepth)}` as DataType;
    },
    prepare(args, context) {
      const { clearDepth, maxDepth, arrays } = rankedArguments(args, context);
      // An array with fewer levels than the deepest one keeps its element for all levels below.
      const level = (values: readonly unknown[], depth: number, inherited: Enumeration | undefined): unknown[] => {
        const numbers = depth === clearDepth ? new Enumeration(dense) : inherited;
        let length: number | undefined;
        arrays.forEach((array, index) => {
          if (array.depth < depth) return;
          const size = (values[index] as readonly unknown[]).length;
          if (length !== undefined && length !== size) {
            throw new ClickHouseError('SIZES_OF_ARRAYS_DONT_MATCH',
              `Lengths and effective depths of all arrays passed to ${name} must be equal`);
          }
          length = size;
        });
        return Array.from({ length: length ?? 0 }, (_, index) => {
          const items = arrays.map((array, which) =>
            array.depth < depth ? values[which] : (values[which] as readonly unknown[])[index]);
          return depth === maxDepth ? numbers!.next(items) : level(items, depth + 1, numbers);
        });
      };
      return (values) => level(arrays.map(({ position }) => values[position]), 1, undefined);
    },
  };
}

export const ARRAY_FUNCTIONS: readonly ScalarFunction[] = [
  ...ARRAY_TRANSFORMS,
  enumerate('arrayEnumerateUniq', false),
  enumerate('arrayEnumerateDense', true),
  enumerateRanked('arrayEnumerateUniqRanked', false),
  enumerateRanked('arrayEnumerateDenseRanked', true),
];
