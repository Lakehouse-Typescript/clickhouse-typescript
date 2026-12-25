import { ClickHouseError } from '../../error-definitions.js';
import { isArrayDataType, isTupleDataType } from '../../storage/types.js';
import type { ScalarFunction } from './registry.js';

const REGION_FUNCTIONS = [
  'regionHierarchy', 'regionIn', 'regionToArea', 'regionToCity', 'regionToContinent', 'regionToCountry', 'regionToDistrict', 'regionToName',
  'regionToPopulation', 'regionToTopContinent',
];

/** The region functions need files with a geobase, which only the configuration of a server can name. */
function regionFunction(name: string): ScalarFunction {
  const refuse = (): never => {
    throw new ClickHouseError('DICTIONARIES_WAS_NOT_LOADED', 'Embedded dictionaries were not loaded. You need to check configuration file.');
  };
  return { name, arguments: [0, Infinity], nulls: 'custom', result: refuse, prepare: refuse };
}

/** Stand for IN while ClickHouse finds out the types of a query, before it has the set. */
const IGNORE_SET_FUNCTIONS = ['in', 'notIn', 'nullIn', 'notNullIn', 'globalIn', 'globalNotIn', 'globalNullIn', 'globalNotNullIn']
  .map((name): ScalarFunction => ({
    name: `${name}IgnoreSet`, arguments: 2, nulls: 'custom',
    result: (args, context) => {
      if (args[0]!.type === 'Nothing' && !name.includes('ull')) return 'Nullable(Nothing)';
      if (args[0]!.type === 'Dynamic') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type Dynamic of argument of function ${context.name}`);
      }
      const [value, list] = args;
      if ((isArrayDataType(value!.type) || isTupleDataType(value!.type)) && !isArrayDataType(list!.type) && !isTupleDataType(list!.type) && list!.type !== 'Nothing') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Unsupported types for IN. First argument type ${value!.declaredType}. Second argument type ${list!.declaredType}`);
      }
      return 'UInt8';
    },
    prepare: (_args, _context, type) => () => type === 'UInt8' ? 0 : null,
  }));

function notForUsers(name: string): ScalarFunction {
  const refuse = (): never => {
    throw new ClickHouseError('BAD_ARGUMENTS', `Function ${name} is internal and should not be used directly`);
  };
  const result: ScalarFunction['result'] = ([first]) => {
    if (name === '__getScalar' && (!first!.constant || first!.type !== 'String')) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Function ${name} accepts one const string argument`);
    }
    return refuse();
  };
  return { name, arguments: name === '__getScalar' ? 1 : 2, nulls: 'custom', result, prepare: refuse };
}

export const INTERNAL_FUNCTIONS: readonly ScalarFunction[] = [
  ...REGION_FUNCTIONS.map(regionFunction),
  ...IGNORE_SET_FUNCTIONS,
  {
    name: '__scalarSubqueryResult', arguments: 1, nulls: 'custom', lowCardinality: 'keep',
    result: (args) => args[0]!.declaredType,
    prepare: () => ([value]) => value,
  },
  {
    // All values of a Dynamic column are kept with their own type here.
    name: 'isDynamicElementInSharedData', arguments: 1, nulls: 'custom',
    result: (args, context) => {
      if (args[0]!.type !== 'Dynamic') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `A value of illegal type was provided as 1st argument 'dynamic' to function '${context.name}'. ` +
          `Expected: Dynamic, got: ${args[0]!.declaredType}`);
      }
      return 'Bool';
    },
    prepare: () => () => false,
  },
  notForUsers('__getScalar'), notForUsers('__actionName'),
];
