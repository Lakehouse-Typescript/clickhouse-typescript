import { ClickHouseError } from '../error-definitions.js';
import { isEnumDataType } from '../storage/enums.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import { isIntervalDataType } from '../storage/interval.js';
import { arrayElementDataType, isArrayDataType, isJsonDataType, isMapDataType, isTupleDataType, type DataType } from '../storage/types.js';
import { plainType } from './comparison-types.js';

/** The types of the arguments of a call. Undefined: not known before the call runs. */
type Types = readonly (DataType | undefined)[];
type Check = (types: Types, shown: string) => void;

const checks = new Map<string, Check>();

function check(names: string, verify: Check): void {
  for (const name of names.split(' ')) {
    const before = checks.get(name);
    checks.set(name, before === undefined ? verify : (types, shown) => { before(types, shown); verify(types, shown); });
  }
}

const wrongType = (message: string): ClickHouseError => new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', message);
const isMissing = (type: DataType): boolean => type === 'Nothing' || type === 'Nullable(Nothing)';
const isNotArray = (type: DataType | undefined): type is DataType => type !== undefined && !isArrayDataType(type);

/** NULL in place of the array makes the result of these NULL. */
check('arrayslice slice arraypushback arraypushfront arraypopback arraypopfront arrayenumerate', ([array], shown) => {
  if (isNotArray(array) && !isMissing(array)) {
    throw wrongType(`First argument for function ${shown} must be an array but it has type ${array}`);
  }
});

check('arrayslice slice', (types, shown) => {
  types.slice(1).forEach((type, index) => {
    if (type === undefined || isMissing(type) || /^(?:U?Int(?:8|16|32|64|128|256)|Bool|Dynamic|Variant\(.*\))$/s.test(plainType(type))) return;
    throw wrongType(`Argument ${index + 1} for function ${shown} must be integer but it has type ${type}`);
  });
});

check('arrayremove array_remove', ([array], shown) => {
  if (isNotArray(array)) throw wrongType(`First argument for function ${shown} must be an array but it has type ${array}`);
});

check('countequal indexof', ([array], shown) => {
  if (isNotArray(array) && !isMapDataType(plainType(array))) {
    throw wrongType(`First argument for function ${shown} must be an array. Actual ${array}`);
  }
});

check('splitbychar', ([separator, text], shown) => {
  if (separator === undefined || isMissing(separator) || text === undefined || isMissing(text) || /^(?:String|FixedString\(.*)$/.test(plainType(text))) return;
  throw wrongType(`A value of illegal type was provided as 2nd argument 's' to function '${shown}'. Expected: String, got: ${text}`);
});

check('length', ([type], shown) => {
  if (type !== undefined && isTupleDataType(plainType(type))) throw wrongType(`Illegal type ${type} of argument of function ${shown}`);
});

check('tupleelement', ([tuple], shown) => {
  // The NULL of a Dynamic column comes here as a NULL without a type.
  if (tuple === undefined || isMissing(tuple)) return;
  let item = tuple;
  while (isArrayDataType(item)) item = arrayElementDataType(item);
  const type = plainType(item);
  if (isTupleDataType(type) || isJsonDataType(type) || /^(?:Dynamic|Variant\(|Nested\(|Point|Ring|LineString|MultiLineString|Polygon|MultiPolygon|Geometry)/.test(type)) return;
  throw wrongType(`First argument for function ${shown} must be Tuple, Nullable(Tuple), QBit, JSON, Nullable(JSON) or array of these. Actual ${tuple}`);
});

check('arraydistinct', ([array], shown) => {
  if (isNotArray(array) && !isMissing(array)) throw wrongType(`Argument for function ${shown} must be array but it has type ${array}`);
});

check('arrayreverse', ([array], shown) => {
  if (isNotArray(array) && !isMissing(array)) throw wrongType(`Argument for function ${shown} must be array`);
});

check('arrayuniq arrayenumerateuniq arrayenumeratedense', (types, shown) => {
  if (types.some((type) => type !== undefined && isMissing(type))) return;
  const wrong = types.findIndex(isNotArray);
  if (wrong >= 0) throw wrongType(`All arguments for function ${shown} must be arrays but argument ${wrong + 1} has type ${types[wrong]}`);
});

check('arrayzip arrayzipunaligned', (types, shown) => {
  if (types.some((type) => type !== undefined && isMissing(type))) return;
  const wrong = types.findIndex(isNotArray);
  if (wrong >= 0) throw wrongType(`Argument ${wrong + 1} of function ${shown} must be array. Found ${types[wrong]} instead`);
});

check('arraysort arrayreversesort arraymin arraymax arraycount arrayexists arrayall arraycumsum arraycumsumnonnegative arraydifference ' +
  'arraycompact arraysum arrayavg arrayproduct', (types, shown) => {
  const [array] = types;
  if (types.length !== 1 || array === undefined || isMissing(array)) return;
  if (isNotArray(array)) throw wrongType(`The 1st and only argument for function ${shown} must be array. Found ${array} instead`);
  if (!/^array(?:sum|avg|product)$/i.test(shown)) return;
  const element = plainType(arrayElementDataType(array));
  if (/^(?:String|FixedString\(.*\)|UUID|IPv[46])$/.test(element) && /^array(?:avg|product)$/i.test(shown)) {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Unexpected column for arraySum: ${element}`);
  }
  if (!/^(?:U?Int|Float|BFloat|Decimal|Bool|Nothing|Dynamic|Variant|Enum)/.test(element)) {
    throw wrongType(`array aggregation function cannot be performed on type ${arrayElementDataType(array)}`);
  }
});

check('has nothas', ([container]) => {
  if (container === undefined) return;
  const type = plainType(container);
  if (isArrayDataType(type) || isMapDataType(type) || isJsonDataType(type) || type === 'Dynamic' || type.startsWith('Variant(')) return;
  throw wrongType(`First argument for function has must be an array, map or JSON. Actual ${container}`);
});

check('arrayreduce', (types, shown) => {
  const wrong = types.findIndex((type, index) => index > 0 && isNotArray(type));
  if (wrong > 0) throw wrongType(`Argument ${wrong} for function ${shown} must be an array but it has type ${types[wrong]}`);
});

check('substring substringutf8 substr mid', ([text, ...numbers], shown) => {
  if (text !== undefined && !isMissing(text)) {
    const type = plainType(text);
    if (type !== 'String' && !isFixedStringDataType(type) && !isEnumDataType(type) && type !== 'Dynamic' && !type.startsWith('Variant(')) {
      throw wrongType(`Illegal type ${text} of first argument of function ${shown}, expected String, FixedString or Enum`);
    }
  }
  for (const number of numbers) {
    if (number === undefined || isMissing(number)) continue;
    const type = plainType(number);
    if (!/^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|BFloat16|Bool|Dynamic|Variant\(.*\))$/s.test(type)) {
      throw wrongType(`Illegal type ${number} of second argument of function ${shown}, expected (U)Int*`);
    }
  }
});

check('ipv4stringtonum ipv4stringtonumornull ipv4stringtonumordefault ipv6stringtonum ipv6stringtonumornull ipv6stringtonumordefault', ([text], shown) => {
  if (text !== undefined && isMissing(text)) throw wrongType(`Illegal type ${text} of argument of function ${shown}`);
});

check('iszeroornull', ([value]) => {
  if (value === undefined || isMissing(value)) return;
  const type = plainType(value);
  if (/^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|Bool|Dynamic|Variant\(.*\))$/s.test(type)) return;
  throw new ClickHouseError(/^(?:U?Int|BFloat16$|Decimal)/.test(type) && !isIntervalDataType(type) ? 'ILLEGAL_COLUMN' : 'BAD_ARGUMENTS',
    'The argument of function isZeroOrNull must have simple numeric type, possibly Nullable or Null');
});

check('hex bin', ([value], shown) => {
  if (value !== undefined && isIntervalDataType(plainType(value))) throw wrongType(`Illegal type ${value} of argument of function ${shown}`);
  if (value !== undefined && plainType(value).startsWith('DateTime64')) {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal column DateTime64 of argument of function ${shown}`);
  }
});

/** An interval is a number with a unit. These functions only take numbers without one. */
function refuseIntervals(names: string, message: (type: DataType, shown: string) => string): void {
  check(names, (types, shown) => {
    const interval = types.find((type) => type !== undefined && isIntervalDataType(plainType(type)));
    if (interval !== undefined) throw wrongType(message(interval, shown));
  });
}

refuseIntervals('isfinite isnan isinfinite', (_type, shown) => `Argument for function ${shown} must be a number`);
refuseIntervals('char', (type, shown) => `Illegal type ${type} of argument of function ${shown}, must be Int, UInt or Float number`);
refuseIntervals('fromunixtimestamp64second fromunixtimestamp64milli fromunixtimestamp64micro fromunixtimestamp64nano',
  (_type, shown) => `The first argument for function ${shown} must be integer`);
refuseIntervals(['uint8', 'uint16', 'uint32', 'uint64', 'uint128', 'uint256', 'int8', 'int16', 'int32', 'int64', 'int128', 'int256', 'float32',
  'float64', 'bfloat16'].map((name) => `reinterpretas${name}`).join(' '),
(type, shown) => `Cannot reinterpret ${type} as ${shown.slice('reinterpretAs'.length)} because only Numeric, String or FixedString can be ` +
  'reinterpreted in Numeric');

check('range', (types, shown) => {
  if (types.some((type) => type !== undefined && isMissing(type))) return;
  for (const type of types) {
    if (type === undefined) continue;
    const plain = plainType(type);
    if (/^U?Int(?:128|256|512)$/.test(plain)) {
      throw new ClickHouseError('ILLEGAL_COLUMN',
        `Illegal columns of arguments of function ${shown}, the function only implemented for unsigned/signed integers up to 64 bit`);
    }
    if (plain === 'IPv4') throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal column IPv4 of argument of function ${shown}`);
    if (!/^(?:U?Int(?:8|16|32|64)|Bool|Dynamic|Variant\(.*\))$/s.test(plain)) {
      throw wrongType(`Illegal type ${type} of argument of function ${shown}`);
    }
  }
});

/** The check of the argument types of a function that has messages of its own for them. */
export const argumentCheck = (name: string): Check | undefined => checks.get(name);

/** How many numbers a function takes between its lambda and its arrays. */
function countOfNumbers(name: string): number {
  if (/partial|topk|bottomk/.test(name)) return 1;
  return Number(name.startsWith('arraypackbitgroups')) + Number(/^arraypackbit.*tofixedstring$/.test(name));
}

/** How many arrays a function with a lambda takes when it is called with this many arguments. */
export const lambdaArrayCount = (name: string, count: number): number => count - 1 - countOfNumbers(name) - Number(name === 'arrayfold');

/** Checks that the lambda of an array function has a parameter for each array. arrayFold has one more for its result so far. */
export function checkLambdaParameters(name: string, parameters: number, count: number, shown: string): void {
  if (!name.startsWith('array') || name === 'arrayreduce') return;
  const expected = lambdaArrayCount(name, count) + Number(name === 'arrayfold');
  if (parameters === expected) return;
  const marks = Array(parameters).fill('?').join(', ');
  const found = `found Function(${parameters === 1 ? marks : `(${marks})`} -> ?) instead`;
  throw wrongType(name === 'arrayfold'
    ? `First argument of function ${shown} must be a lambda function with ${expected} arguments, ${found}`
    : `First argument for this overload of ${shown} must be a function with ${expected} arguments, ${found}`);
}

/** Checks what a function gets after its lambda: nothing but arrays or maps, where even NULL is an error. */
export function checkLambdaOperands(name: string, types: Types, shown: string): void {
  const end = name === 'arrayfold' ? types.length - 1 : types.length;
  for (let index = 1 + countOfNumbers(name); index < end; index += 1) {
    const type = types[index];
    if (type === undefined || isArrayDataType(type) || /^(?:Dynamic|Variant\()/.test(plainType(type))) continue;
    if (name.startsWith('map')) {
      if (isMapDataType(plainType(type))) continue;
      throw wrongType(`Function ${shown} requires at least one argument of type Map`);
    }
    throw wrongType(name === 'arrayfold' ? `Argument ${index + 1} of function ${shown} must be of type Array, found ${type} instead`
      : `Argument ${index + 1} of function ${shown} must be Array. Found ${type} instead`);
  }
}
