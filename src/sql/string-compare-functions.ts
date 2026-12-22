import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

export function isStringCompareFunction(name: string): boolean {
  return name === 'comparesubstrings';
}

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringCompareFunctionType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (!isStringCompareFunction(name)) return undefined;
  if (hasParameters || types.length !== 5) throw new Error(`Invalid arguments for ${name}`);
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  if (known.slice(0, 2).some((type) => !/^(?:String|FixedString\(\d+\))$/.test(scalar(type))) ||
      known.slice(2).some((type, index) => !constants[index + 2] || !/^(?:Bool|UInt(?:8|16|32|64|128|256))$/.test(scalar(type)))) {
    throw new Error(`${name} expects two strings and three constant unsigned integers`);
  }
  let result: DataType = known.some((type) => isNullableDataType(element(type))) ? 'Nullable(Int8)' : 'Int8';
  const variable = known.filter((_type, index) => !constants[index]);
  if (known.some(isLowCardinalityDataType) && variable.length <= 1 && variable.every(isLowCardinalityDataType)) {
    result = `LowCardinality(${result})`;
  }
  return result;
}

function bytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected a String value');
}

function unsigned(value: unknown): bigint {
  return BigInt.asUintN(64, typeof value === 'boolean' ? BigInt(Number(value)) : BigInt(value as number | bigint));
}

export function evaluateStringCompareFunction(values: readonly unknown[]): number | null {
  if (values.includes(null)) return null;
  const first = bytes(values[0]);
  const second = bytes(values[1]);
  const firstOffset = unsigned(values[2]);
  const secondOffset = unsigned(values[3]);
  const requested = unsigned(values[4]);
  if (requested === 0n) return 0;
  const firstEnd = firstOffset >= BigInt(first.length);
  const secondEnd = secondOffset >= BigInt(second.length);
  if (firstEnd || secondEnd) return firstEnd && secondEnd ? 0 : firstEnd ? -1 : 1;

  const a = first.subarray(Number(firstOffset));
  const b = second.subarray(Number(secondOffset));
  const lengthA = requested >= BigInt(a.length) ? a.length : Number(requested);
  const lengthB = requested >= BigInt(b.length) ? b.length : Number(requested);
  const shared = Math.min(lengthA, lengthB);
  for (let index = 0; index < shared; index++) {
    const x = a[index]! << 24 >> 24;
    const y = b[index]! << 24 >> 24;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (lengthA > shared && a.subarray(shared, lengthA).some((byte) => byte !== 0)) return 1;
  if (lengthB > shared && b.subarray(shared, lengthB).some((byte) => byte !== 0)) return -1;
  return 0;
}
