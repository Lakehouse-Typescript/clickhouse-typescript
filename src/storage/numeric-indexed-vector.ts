import { ClickHouseError } from '../error-definitions.js';
import {
  addBitmap, bitmapIntegerLayout, bitmapStateLength, bitmapValues, decodeBitmap, emptyBitmap, encodeBitmap, promoteBitmap,
  type BitmapIntegerLayout,
} from './bitmap.js';
import { formatFloatText } from './float-text.js';

/*
 * The state of groupNumericIndexedVector: a bit-sliced index ("BSI"). Every bit of the values, and the set of indexes
 * whose value is zero, is one bitmap of indexes. The results, the serialized form and the quirks marked below were
 * derived from the answers of ClickHouse.
 *
 * ClickHouse keeps a bitmap of up to 32 elements as a list in insertion order and everything else as a Roaring bitmap,
 * and serializes the two differently. `raw` therefore holds the values, and `lists` holds the order of the short bitmaps.
 */

/** A short bitmap in insertion order, or undefined for a bitmap that has been converted to Roaring. */
type ShortList = number[] | undefined;

export interface NumericIndexedVector extends Record<string, unknown> {
  readonly index: string;
  readonly value: string;
  integerBits: number;
  fractionBits: number;
  /** The value of every index, as the unsigned number that its bits form. */
  raw: Map<number, bigint>;
  /** The bitmap of the zero values, followed by the bitmaps of the value bits from the lowest one. */
  lists: ShortList[];
}

export type VectorArithmetic = 'Add' | 'Subtract' | 'Multiply' | 'Divide';
export type VectorComparison = 'Equal' | 'NotEqual' | 'Less' | 'LessEqual' | 'Greater' | 'GreaterEqual';

const SHORT_LIMIT = 32;
const TWO_63 = 2 ** 63;
const TWO_64 = 2 ** 64;

const INDEX_TYPE = /^(?:U?Int(?:8|16|32)|Bool)$/;
const VALUE_TYPE = /^(?:U?Int(?:8|16|32|64)|Float(?:32|64))$/;

/** The names that the C++ standard library gives to the types; they are part of the debug string. */
const NATIVE_NAMES: Readonly<Record<string, string>> = {
  Int8: '_BitInt(8)', Int16: 'short', Int32: 'int', Int64: 'long', UInt8: 'char8_t', UInt16: 'unsigned short',
  UInt32: 'unsigned int', UInt64: 'unsigned long', Float32: 'float', Float64: 'double',
};

export function isVectorIndexType(type: string): boolean { return INDEX_TYPE.test(type); }
export function isVectorValueType(type: string): boolean { return VALUE_TYPE.test(type) || type === 'Bool'; }

/** Checks the arguments and parameters of groupNumericIndexedVector in the order of the server's errors. */
export function checkVectorAggregate(types: readonly string[], parameters: readonly unknown[] = []): void {
  const name = 'groupNumericIndexedVector';
  if (types.length !== 2) {
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Aggregate function ${name} requires two arguments`);
  }
  checkVectorParameters(parameters);
  const [index, value] = types.map((type) => /^Nullable\((.*)\)$/s.exec(type)?.[1] ?? type) as [string, string];
  const illegal = (message: string): ClickHouseError => new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', message);
  if (!/^(?:U?Int\d+|BFloat16|Float(?:32|64)|Bool|UUID|IPv[46])$/.test(index)) {
    throw illegal(`The type ${index} of argument for aggregate function ${name} is illegal, because it cannot be used in bit operations`);
  }
  const values = 'Int8, Int16, Int32, Int64, UInt8, UInt16, UInt32, UInt64, Float32, Float64';
  if (/^U?Int(?:128|256)$/.test(value)) throw illegal(`Second argument for ${name} must be one of: ${values}`);
  if (!isVectorIndexType(index)) throw illegal('The first argument type must be one of Int8, Int16, Int32, UInt8, UInt16, UInt32 in BSI');
  if (!isVectorValueType(value)) throw illegal(`The second argument type must be one of ${values}`);
  if (Number(parameters[2] ?? 0) >= 1 && !value.startsWith('Float')) {
    throw new ClickHouseError('BAD_ARGUMENTS', 'fraction_bit_num should be zero when value type is Int/UInt');
  }
  const bits = vectorBitParameters(parameters);
  if (bits !== undefined) checkBits(...bits);
}

export function checkVectorParameters(parameters: readonly unknown[]): void {
  const name = 'AggregateFunction groupNumericIndexedVector';
  if (parameters.length !== 0 && parameters.length !== 3) {
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `${name} requires zero/three parameters`);
  }
  if (parameters.length === 0) return;
  if (typeof parameters[0] !== 'string') throw new ClickHouseError('BAD_ARGUMENTS', `First parameter of ${name} must be 'BSI'`);
  if (parameters[0] !== 'BSI') throw new ClickHouseError('BAD_ARGUMENTS', `Unsupported first parameter ${parameters[0]} of ${name}`);
  for (const bits of parameters.slice(1)) {
    if (typeof bits === 'string') throw new ClickHouseError('CANNOT_CONVERT_TYPE', 'Cannot convert String to unsigned int');
  }
}

/** The numbers of integer and fraction bits in the parameters of the aggregate function. */
export function vectorBitParameters(parameters: readonly unknown[] | undefined): readonly [number, number] | undefined {
  if (parameters === undefined || parameters.length === 0) return undefined;
  return [Math.trunc(Number(parameters[1])) >>> 0, Math.trunc(Number(parameters[2])) >>> 0];
}

export function vectorBits(value: string): readonly [integerBits: number, fractionBits: number] {
  if (value.startsWith('Float')) return [40, 24];
  return [value === 'Bool' ? 8 : Number(/\d+$/.exec(value)![0]), 0];
}

function checkBits(integerBits: number, fractionBits: number): void {
  if (integerBits > 64 || fractionBits > 24) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `integer_bit_num(${integerBits}) and fraction_bit_num(${fractionBits}) must <= 64 and 24 respectly`);
  }
  if (integerBits + fractionBits > 64) {
    throw new ClickHouseError('BAD_ARGUMENTS', `integer_bit_num(${integerBits}) + fraction_bit_num(${fractionBits}) must <= 64`);
  }
}

export function emptyVector(index: string, value: string, bits?: readonly [number, number]): NumericIndexedVector {
  const [integerBits, fractionBits] = bits ?? vectorBits(value);
  checkBits(integerBits, fractionBits);
  return { index, value, integerBits, fractionBits, raw: new Map(),
    lists: Array.from({ length: integerBits + fractionBits + 1 }, () => []) };
}

function totalBits(vector: NumericIndexedVector): number { return vector.integerBits + vector.fractionBits; }
function isFloat(vector: NumericIndexedVector): boolean { return vector.value.startsWith('Float'); }
function isSigned(vector: NumericIndexedVector): boolean { return !vector.value.startsWith('U') && vector.value !== 'Bool'; }

/** The scaled value: raw bits with the sign restored. */
function scaled(vector: NumericIndexedVector, raw: bigint): bigint {
  return isSigned(vector) ? BigInt.asIntN(totalBits(vector), raw) : raw;
}

/** The operands of products and quotients are read in the value type, the result is a double. */
function toNumber(vector: NumericIndexedVector, raw: bigint): number {
  const value = Number(scaled(vector, raw)) / 2 ** vector.fractionBits;
  return vector.value === 'Float32' ? Math.fround(value) : value;
}

function typedValue(vector: NumericIndexedVector, value: bigint): number | bigint | boolean {
  if (vector.value === 'Float32') return Math.fround(Number(value) / 2 ** vector.fractionBits);
  if (vector.value === 'Float64') return Number(value) / 2 ** vector.fractionBits;
  if (vector.value === 'Bool') return value !== 0n;
  const width = Number(/\d+$/.exec(vector.value)![0]);
  const integer = isSigned(vector) ? BigInt.asIntN(width, value) : BigInt.asUintN(width, value);
  return width === 64 ? integer : Number(integer);
}

/** The error messages switch to the scientific notation at 10^16. */
function messageNumber(value: number): string {
  return Math.abs(value) >= 1e16 ? value.toExponential() : String(value);
}

/** Checks a value and returns its scaled bits as a 64-bit signed integer. */
export function scaleValue(vector: NumericIndexedVector, value: number | bigint | boolean, checkRange = true): bigint | undefined {
  if (!isFloat(vector)) {
    const integer = BigInt(value);
    if (integer >= 1n << 63n) {
      throw new ClickHouseError('INCORRECT_DATA', `Value ${integer} does not fit in Int64. It should, even when using UInt64`);
    }
    return integer;
  }
  const number = Number(value);
  if (Number.isNaN(number)) throw new ClickHouseError('INCORRECT_DATA', 'NumericIndexedVector does not support NaN');
  if (!Number.isFinite(number)) throw new ClickHouseError('INCORRECT_DATA', 'NumericIndexedVector does not support Inf');
  const product = number * 2 ** vector.fractionBits;
  if (product >= -TWO_63 && product < TWO_63) return BigInt(Math.trunc(product));
  if (!checkRange) return undefined;
  throw new ClickHouseError('INCORRECT_DATA', `Value ${messageNumber(number)} is out of range for BSI with ` +
    `integer_bit_num=${vector.integerBits} and fraction_bit_num=${vector.fractionBits}`);
}

function insert(lists: ShortList[], position: number, index: number): void {
  const list = lists[position];
  if (list === undefined) return;
  if (list.length < SHORT_LIMIT) list.push(index);
  else lists[position] = undefined;
}

function erase(lists: ShortList[], position: number, index: number): void {
  const list = lists[position];
  if (list !== undefined) list.splice(list.indexOf(index), 1);
}

/** Adds a value to the value that the index already has. */
export function addVectorValue(vector: NumericIndexedVector, index: number, value: number | bigint | boolean): void {
  const change = scaleValue(vector, value)!;
  const old = vector.raw.get(index);
  const raw = BigInt.asUintN(totalBits(vector), (old ?? 0n) + change);
  if (raw === old) return;
  vector.raw.set(index, raw);
  if (old === 0n) erase(vector.lists, 0, index);
  if (raw === 0n) insert(vector.lists, 0, index);
  for (let bits = raw ^ (old ?? 0n), position = 1; bits !== 0n; bits >>= 1n, position++) {
    if ((bits & 1n) === 0n) continue;
    if ((raw >> BigInt(position - 1) & 1n) === 1n) insert(vector.lists, position, index);
    else erase(vector.lists, position, index);
  }
}

export function copyVector(vector: NumericIndexedVector): NumericIndexedVector {
  return { ...vector, raw: new Map(vector.raw), lists: vector.lists.map((list) => list?.slice()) };
}

/**
 * A set of indexes that behaves like a ClickHouse bitmap: it remembers the insertion order while it is short, and a
 * union, difference or intersection has the form that the left operand has. Large sets are bit masks over positions.
 */
class IndexSet {
  constructor(readonly list: number[] | undefined, readonly mask: Uint32Array) {}

  static of(list: ShortList, members: Iterable<number>, words: number): IndexSet {
    const mask = new Uint32Array(words);
    for (const position of list ?? members) mask[position >>> 5]! |= 1 << (position & 31);
    return new IndexSet(list, mask);
  }

  get empty(): boolean { return this.list === undefined ? this.mask.every((word) => word === 0) : this.list.length === 0; }
  has(position: number): boolean { return (this.mask[position >>> 5]! >>> (position & 31) & 1) === 1; }

  and(other: IndexSet): IndexSet {
    return new IndexSet(this.list?.filter((position) => other.has(position)), this.mask.map((word, i) => word & other.mask[i]!));
  }

  without(other: IndexSet): IndexSet {
    return new IndexSet(this.list?.filter((position) => !other.has(position)), this.mask.map((word, i) => word & ~other.mask[i]!));
  }

  or(other: IndexSet): IndexSet {
    const mask = this.mask.map((word, i) => word | other.mask[i]!);
    if (this.list === undefined || other.list === undefined) return new IndexSet(undefined, mask);
    const list = this.list.concat(other.list.filter((position) => !this.has(position)));
    return new IndexSet(list.length > SHORT_LIMIT ? undefined : list, mask);
  }

  positions(): number[] {
    if (this.list !== undefined) return this.list;
    const result: number[] = [];
    this.mask.forEach((word, i) => {
      for (let bits = word; bits !== 0; bits &= bits - 1) result.push(i * 32 + 31 - Math.clz32(bits & -bits));
    });
    return result;
  }
}

/** The indexes that any of the bitmaps has. */
function anyBit(sets: readonly IndexSet[], operands: Operands): IndexSet {
  return sets.reduce((result, set) => set.empty ? result : result.or(set), operands.empty());
}

/** Both operands of an operation over the same positions, with bitmaps of the same bits. */
class Operands {
  readonly indexes: number[];
  private readonly positions = new Map<number, number>();
  private readonly words: number;

  constructor(vectors: readonly NumericIndexedVector[], readonly integerBits: number, readonly fractionBits: number) {
    this.indexes = [];
    for (const vector of vectors) {
      for (const index of vector.raw.keys()) {
        if (this.positions.has(index)) continue;
        this.positions.set(index, this.indexes.length);
        this.indexes.push(index);
      }
    }
    this.words = Math.max(1, Math.ceil(this.indexes.length / 32));
  }

  empty(): IndexSet { return new IndexSet([], new Uint32Array(this.words)); }

  /** The zero bitmap and the bitmaps of all bits, with the sign extended to the common width. */
  bitmaps(vector: NumericIndexedVector): { zero: IndexSet; bits: IndexSet[]; all: IndexSet } {
    const position = (index: number): number => this.positions.get(index)!;
    const members: number[][] = vector.lists.map(() => []);
    if (vector.lists.includes(undefined)) {
      for (const [index, raw] of vector.raw) {
        const at = position(index);
        if (raw === 0n) members[0]!.push(at);
        let low = Number(raw & 0xffff_ffffn), high = Number(raw >> 32n);
        for (; low !== 0; low = (low & (low - 1)) >>> 0) members[32 - Math.clz32(low & -low)]!.push(at);
        for (; high !== 0; high = (high & (high - 1)) >>> 0) members[64 - Math.clz32(high & -high)]!.push(at);
      }
    }
    const sets = vector.lists.map((list, i) => IndexSet.of(list?.map(position), members[i]!, this.words));
    const [zero, ...stored] = sets as [IndexSet, ...IndexSet[]];
    const bits: IndexSet[] = [];
    const sign = isSigned(vector) && stored.length > 0 ? stored.at(-1)! : this.empty();
    for (let bit = -this.fractionBits; bit < this.integerBits; bit++) {
      bits.push(bit < -vector.fractionBits ? this.empty() : stored[bit + vector.fractionBits] ?? sign);
    }
    const all = anyBit(stored, this);
    return { zero, bits, all: all.empty ? zero : zero.empty ? all : all.or(zero) };
  }

  shortList(set: IndexSet): ShortList { return set.list?.map((position) => this.indexes[position]!); }
}

/** The vector with the given values; ClickHouse always returns the bitmaps of the bits as Roaring bitmaps. */
function computedVector(
  like: NumericIndexedVector, operands: Operands, all: IndexSet, value: (index: number) => bigint,
): NumericIndexedVector {
  const result = emptyVector(like.index, like.value, [operands.integerBits, operands.fractionBits]);
  const bits = totalBits(result);
  let used = 0n;
  const nonZero: number[] = [];
  operands.indexes.forEach((index, position) => {
    const raw = BigInt.asUintN(bits, value(index));
    result.raw.set(index, raw);
    used |= raw;
    if (raw !== 0n) nonZero.push(position);
  });
  for (let position = 1; used !== 0n; used >>= 1n, position++) if ((used & 1n) === 1n) result.lists[position] = undefined;
  const zero = all.without(IndexSet.of(undefined, nonZero, all.mask.length));
  result.lists[0] = zero.empty ? [] : operands.shortList(zero);
  return result;
}

function commonOperands(left: NumericIndexedVector, right: NumericIndexedVector): Operands {
  const integerBits = Math.max(left.integerBits, right.integerBits), fractionBits = Math.max(left.fractionBits, right.fractionBits);
  checkBits(integerBits, fractionBits);
  return new Operands([left, right], integerBits, fractionBits);
}

/** Converts a product or quotient to 64 bits the way the compiled server does, overflow included. */
function doubleBits(value: number): bigint {
  if (value >= TWO_64) return (1n << 64n) - 1n;
  return value <= -TWO_63 ? 0n : BigInt(Math.trunc(value));
}

/** Whether every value of a vector that is not empty has only the bit of the number one. */
function isAllOnes(vector: NumericIndexedVector): boolean {
  if (vector.raw.size === 0 || vector.integerBits === 0) return false;
  const one = 1n << BigInt(vector.fractionBits);
  for (const raw of vector.raw.values()) if (raw !== one) return false;
  return true;
}

/** The left vector where the right one has an index, and zero everywhere else. */
function maskedVector(left: NumericIndexedVector, right: NumericIndexedVector, leftIsFirst: boolean): NumericIndexedVector {
  const operands = new Operands(leftIsFirst ? [left, right] : [right, left], left.integerBits, left.fractionBits);
  const first = operands.bitmaps(left), second = operands.bitmaps(right);
  const result = emptyVector(left.index, left.value, [left.integerBits, left.fractionBits]);
  let nonZero = operands.empty();
  first.bits.forEach((set, i) => {
    const kept = set.and(second.all);
    result.lists[i + 1] = kept.empty ? [] : operands.shortList(kept);
    nonZero = nonZero.or(kept);
  });
  const all = leftIsFirst ? first.all.or(second.all) : second.all.or(first.all);
  const zero = all.without(nonZero);
  result.lists[0] = zero.empty ? [] : operands.shortList(zero);
  for (const index of operands.indexes) result.raw.set(index, right.raw.has(index) ? left.raw.get(index) ?? 0n : 0n);
  return result;
}

/** Combines two vectors by index; an index that only one of them has counts as zero in the other one. */
export function combineVectors(
  left: NumericIndexedVector, right: NumericIndexedVector, operation: VectorArithmetic,
): NumericIndexedVector {
  if (operation === 'Add') {
    if (right.raw.size === 0) return copyVector(left);
    if (left.raw.size === 0) return copyVector(right);
  } else if (operation === 'Multiply' && isAllOnes(left)) return maskedVector(right, left, false);
  else if (operation !== 'Subtract' && isAllOnes(right)) return maskedVector(left, right, true);
  const operands = commonOperands(left, right);
  const all = operands.bitmaps(left).all.or(operands.bitmaps(right).all);
  if (operation === 'Add' || operation === 'Subtract') {
    const aligned = (vector: NumericIndexedVector, index: number): bigint =>
      scaled(vector, vector.raw.get(index) ?? 0n) << BigInt(operands.fractionBits - vector.fractionBits);
    return computedVector(left, operands, all, operation === 'Add'
      ? (index) => aligned(left, index) + aligned(right, index) : (index) => aligned(left, index) - aligned(right, index));
  }
  const scale = 2 ** operands.fractionBits;
  return computedVector(left, operands, all, (index) => {
    const a = toNumber(left, left.raw.get(index) ?? 0n), b = toNumber(right, right.raw.get(index) ?? 0n);
    return b === 0 ? 0n : doubleBits((operation === 'Multiply' ? a * b : a / b) * scale);
  });
}

/** The vector that has the given value at every index of another vector. */
function constantVector(vector: NumericIndexedVector, value: number | bigint | boolean): NumericIndexedVector {
  const result = emptyVector(vector.index, vector.value, [vector.integerBits, vector.fractionBits]);
  const change = scaleValue(vector, value)!;
  const raw = BigInt.asUintN(totalBits(vector), change);
  // A fraction that is too small for the vector leaves it without any index
  if (raw === 0n && Number(value) !== 0) return result;
  const operands = new Operands([vector], vector.integerBits, vector.fractionBits);
  const all = operands.shortList(operands.bitmaps(vector).all);
  for (const index of vector.raw.keys()) result.raw.set(index, raw);
  result.lists = result.lists.map((_, i) => (i === 0 ? raw === 0n : (raw >> BigInt(i - 1) & 1n) === 1n) ? all?.slice() : []);
  return result;
}

export function combineVectorWithConstant(
  vector: NumericIndexedVector, value: number | bigint | boolean, operation: VectorArithmetic,
): NumericIndexedVector {
  const divisor = Number(value);
  scaleValue(vector, value, operation === 'Add' || operation === 'Subtract');
  if (operation === 'Add' || operation === 'Subtract') {
    return divisor === 0 ? copyVector(vector) : combineVectors(vector, constantVector(vector, value), operation);
  }
  if (operation === 'Divide' && divisor === 1) return copyVector(vector);
  const operands = new Operands([vector], vector.integerBits, vector.fractionBits);
  const { all } = operands.bitmaps(vector);
  const scale = 2 ** vector.fractionBits;
  return computedVector(vector, operands, all, (index) => {
    const number = toNumber(vector, vector.raw.get(index)!);
    return divisor === 0 ? 0n : doubleBits((operation === 'Multiply' ? number * divisor : number / divisor) * scale);
  });
}

/** The indexes whose bits, read as an unsigned number, are smaller on the left side. */
function lessBits(left: readonly IndexSet[], right: readonly IndexSet[], none: IndexSet): IndexSet {
  let less = none;
  left.forEach((a, i) => {
    const b = right[i]!;
    if (a.empty && b.empty) return;
    less = less.and(b).or(b.without(a)).or(less.without(a));
  });
  return less;
}

function lessSet(left: NumericIndexedVector, right: NumericIndexedVector, operands: Operands): IndexSet {
  const a = operands.bitmaps(left), b = operands.bitmaps(right);
  if (!isSigned(left) || a.bits.length === 0) return lessBits(a.bits, b.bits, operands.empty());
  const negativeA = a.bits.at(-1)!, negativeB = b.bits.at(-1)!, negative = negativeA.and(negativeB);
  const bitsA = a.bits.slice(0, -1), bitsB = b.bits.slice(0, -1);
  const select = (sets: readonly IndexSet[], change: (set: IndexSet) => IndexSet): IndexSet[] =>
    sets.map((set) => set.empty ? set : change(set));
  const positiveB = select(bitsB, (set) => set.without(negativeB));
  const nonZeroB = anyBit(positiveB, operands);
  // Quirk: a negative value is not less than the zero of an index that the right side does not have
  return a.zero.and(nonZeroB)
    .or(negativeA.and(nonZeroB))
    .or(negativeA.and(b.zero))
    .or(lessBits(select(bitsA, (set) => set.without(negativeA)), positiveB, operands.empty()))
    .or(lessBits(select(bitsA, (set) => set.and(negative)), select(bitsB, (set) => set.and(negative)), operands.empty()));
}

/** The result of a comparison: the value one for every index of the set. */
function markedVector(like: NumericIndexedVector, operands: Operands, set: IndexSet): NumericIndexedVector {
  const result = emptyVector(like.index, like.value, [2, 0]);
  for (const position of set.positions()) result.raw.set(operands.indexes[position]!, 1n);
  result.lists[1] = set.empty ? [] : operands.shortList(set);
  return result;
}

export function compareVectors(
  left: NumericIndexedVector, right: NumericIndexedVector, operation: VectorComparison,
): NumericIndexedVector {
  const operands = commonOperands(left, right);
  const different = (): IndexSet => {
    const positions: number[] = [];
    operands.indexes.forEach((index, position) => {
      const a = scaled(left, left.raw.get(index) ?? 0n) << BigInt(operands.fractionBits - left.fractionBits);
      const b = scaled(right, right.raw.get(index) ?? 0n) << BigInt(operands.fractionBits - right.fractionBits);
      if (a !== b) positions.push(position);
    });
    return IndexSet.of(undefined, positions, operands.empty().mask.length);
  };
  const equal = (): IndexSet => {
    const unequal = different();
    // An index that only the right side has can only be equal when its value is zero
    return operands.bitmaps(left).all.without(unequal).or(operands.bitmaps(right).zero.without(unequal));
  };
  return markedVector(left, operands, comparisonSet(operation, equal, different,
    () => lessSet(left, right, operands), () => lessSet(right, left, operands)));
}

function comparisonSet(
  operation: VectorComparison, equal: () => IndexSet, different: () => IndexSet, less: () => IndexSet, greater: () => IndexSet,
): IndexSet {
  switch (operation) {
    case 'Equal': return equal();
    case 'NotEqual': return different();
    case 'Less': return less();
    case 'LessEqual': return less().or(equal());
    case 'Greater': return greater();
    case 'GreaterEqual': return greater().or(equal());
  }
}

export function compareVectorWithConstant(
  vector: NumericIndexedVector, value: number | bigint | boolean, operation: VectorComparison,
): NumericIndexedVector {
  const operands = new Operands([vector], vector.integerBits, vector.fractionBits);
  const { all, bits, zero } = operands.bitmaps(vector);
  const ordered = operation !== 'Equal' && operation !== 'NotEqual';
  const constant = scaleValue(vector, value, ordered);
  const equal = (): IndexSet => {
    if (Number(value) === 0) return zero;
    // Quirk: the constant has to be in the signed range of the bits even when the values are unsigned
    const comparable = constant !== undefined && constant !== 0n && BigInt.asIntN(bits.length, constant) === constant;
    const positions: number[] = [];
    if (comparable) operands.indexes.forEach((index, position) => {
      if (scaled(vector, vector.raw.get(index)!) === constant) positions.push(position);
    });
    return anyBit(bits, operands).and(IndexSet.of(undefined, positions, all.mask.length));
  };
  const other = ordered ? constantVector(vector, value) : undefined;
  return markedVector(vector, operands, comparisonSet(operation, equal, () => all.without(equal()),
    () => lessSet(vector, other!, operands), () => lessSet(other!, vector, operands)));
}

export function vectorCardinality(vector: NumericIndexedVector): bigint { return BigInt(vector.raw.size); }

/** The sum of all values, added bit by bit in the order that the server uses, so that the rounding is the same. */
export function vectorSum(vector: NumericIndexedVector): number {
  const positive = new Array<number>(64).fill(0), negative = new Array<number>(64).fill(0);
  const valueBits = Math.max(0, totalBits(vector) - 1);
  for (const raw of vector.raw.values()) {
    const value = scaled(vector, raw);
    const counts = value < 0n ? negative : positive;
    // Quirk: the smallest value has no bits except the sign, so it counts as zero
    const magnitude = value < 0n ? BigInt.asUintN(valueBits, -value) : value;
    let low = Number(magnitude & 0xffff_ffffn), high = Number(magnitude >> 32n);
    for (; low !== 0; low = (low & (low - 1)) >>> 0) counts[31 - Math.clz32(low & -low)]!++;
    for (; high !== 0; high = (high & (high - 1)) >>> 0) counts[63 - Math.clz32(high & -high)]!++;
  }
  let sum = 0;
  positive.forEach((count, bit) => { sum += count * 2 ** (bit - vector.fractionBits); });
  negative.forEach((count, bit) => { sum -= count * 2 ** (bit - vector.fractionBits); });
  return sum;
}

export function vectorEntries(vector: NumericIndexedVector): [number | boolean, number | bigint | boolean][] {
  if (totalBits(vector) === 0) return [];
  return [...vector.raw].sort((a, b) => a[0] - b[0]).map(([index, raw]) =>
    [vector.index === 'Bool' ? index !== 0 : index, typedValue(vector, scaled(vector, raw))]);
}

/** The value of one index. The server does not extend the sign here, so negative fractions come out as large numbers. */
export function vectorValue(vector: NumericIndexedVector, index: number): number | bigint | boolean {
  return typedValue(vector, vector.raw.get(index) ?? 0n);
}

export function vectorDebugString(vector: NumericIndexedVector): string {
  const bits = totalBits(vector);
  const counts = new Array<number>(bits).fill(0);
  let zeros = 0;
  for (const raw of vector.raw.values()) {
    if (raw === 0n) zeros++;
    for (let rest = raw, bit = 0; rest !== 0n; rest >>= 1n, bit++) if ((rest & 1n) === 1n) counts[bit]!++;
  }
  const name = (type: string): string => NATIVE_NAMES[type === 'Bool' ? 'UInt8' : type]!;
  return `{"vector_type":"BSI","index_type":"${name(vector.index)}","value_type":"${name(vector.value)}",` +
    `"integer_bit_num":${vector.integerBits},"fraction_bit_num":${vector.fractionBits},` +
    `"zero_indexes_info":{"cardinality":${zeros}},"non_zero_indexes_info":{"total_cardinality":${vector.raw.size},` +
    `"all_value_sum":${formatFloatText(vectorSum(vector))},"number_of_bitmaps":${bits},"bitmap_info":{"cardinality":{` +
    `${counts.map((count, bit) => `"${bit}":${count}`).join(',')}}}}}`;
}

function indexLayout(index: string): BitmapIntegerLayout { return bitmapIntegerLayout(index)!; }

export function encodeVector(vector: NumericIndexedVector): Buffer {
  const layout = indexLayout(vector.index);
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32LE(vector.integerBits, 0);
  header.writeUInt32LE(vector.fractionBits, 4);
  const parts: Buffer[] = [header];
  vector.lists.forEach((list, position) => {
    if (list?.length === 0) { parts.push(Buffer.of(1)); return; }
    const bitmap = emptyBitmap(layout);
    if (list === undefined) {
      promoteBitmap(bitmap);
      const mask = position === 0 ? 0n : 1n << BigInt(position - 1);
      for (const [index, raw] of vector.raw) if (position === 0 ? raw === 0n : (raw & mask) !== 0n) addBitmap(bitmap, index);
    } else for (const index of list) addBitmap(bitmap, index);
    if (list === undefined && bitmap.pending.size === 0) parts.push(Buffer.of(1));
    else parts.push(Buffer.of(0), encodeBitmap(bitmap));
  });
  return Buffer.concat(parts);
}

function vectorHeader(data: Uint8Array, offset: number): readonly [number, number] {
  if (offset + 8 > data.length) throw new Error('Incomplete groupNumericIndexedVector state');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const bits = [view.getUint32(offset, true), view.getUint32(offset + 4, true)] as const;
  if (bits[0] + bits[1] > 64) throw new Error('Invalid groupNumericIndexedVector state');
  return bits;
}

/** How many bitmaps follow the header of a state. */
export function vectorBitmapCount(header: Uint8Array): number {
  const [integerBits, fractionBits] = vectorHeader(header, 0);
  return integerBits + fractionBits + 1;
}

/** The length of the state that starts at an offset. */
export function vectorStateLength(data: Uint8Array, offset: number, index: string): number {
  const [integerBits, fractionBits] = vectorHeader(data, offset);
  let cursor = offset + 8;
  for (let i = 0; i <= integerBits + fractionBits; i++) {
    const flag = data[cursor++];
    if (flag === undefined || flag > 1) throw new Error('Invalid groupNumericIndexedVector state');
    if (flag === 0) cursor += bitmapStateLength(data, cursor, indexLayout(index));
  }
  return cursor - offset;
}

export function decodeVector(data: Uint8Array, index: string, value: string): NumericIndexedVector {
  const bits = vectorHeader(data, 0);
  const vector = emptyVector(index, value, bits);
  const layout = indexLayout(index);
  let cursor = 8;
  for (let position = 0; position <= bits[0] + bits[1]; position++) {
    if (data[cursor++] === 1) continue;
    const length = bitmapStateLength(data, cursor, layout);
    const bitmap = decodeBitmap(data, cursor, layout);
    cursor += length;
    const members = bitmapValues(bitmap) as number[];
    vector.lists[position] = bitmap.small === undefined && members.length > 0 ? undefined : members;
    const mask = position === 0 ? 0n : 1n << BigInt(position - 1);
    for (const member of members) vector.raw.set(member, (vector.raw.get(member) ?? 0n) | mask);
  }
  if (cursor !== data.length) throw new Error('Invalid groupNumericIndexedVector state size');
  return vector;
}
