import { memoizeByText } from './memoize.js';

type ValueTest = (value: unknown) => boolean;

const integers = (minimum: number, maximum: number): ValueTest =>
  (value) => typeof value === 'number' && value >= minimum && value <= maximum && Number.isInteger(value);
const bigIntegers = (minimum: bigint, maximum: bigint): ValueTest =>
  (value) => typeof value === 'bigint' && value >= minimum && value <= maximum;

const TESTS: Readonly<Record<string, ValueTest>> = {
  String: (value) => typeof value === 'string',
  Bool: (value) => typeof value === 'boolean',
  UInt8: integers(0, 0xff),
  UInt16: integers(0, 0xffff),
  UInt32: integers(0, 0xffff_ffff),
  Int8: integers(-0x80, 0x7f),
  Int16: integers(-0x8000, 0x7fff),
  Int32: integers(-0x8000_0000, 0x7fff_ffff),
  UInt64: bigIntegers(0n, 0xffff_ffff_ffff_ffffn),
  Int64: bigIntegers(-0x8000_0000_0000_0000n, 0x7fff_ffff_ffff_ffffn),
  Float32: (value) => typeof value === 'number' && Math.fround(value) === value,
  Float64: (value) => typeof value === 'number' && value === value,
  Date: integers(0, 0xffff),
  DateTime: integers(0, 0xffff_ffff),
};

/**
 * A test for values that a column keeps exactly as they are, so that nothing has to be checked or converted. Undefined for
 * types without such a test. A value that fails is not wrong. It needs the full conversion.
 */
export const storedValueTest: (type: string) => ValueTest | undefined = memoizeByText((type) => {
  if (type.startsWith('LowCardinality(')) return storedValueTest(type.slice(15, -1));
  if (type.startsWith('Nullable(')) {
    const test = storedValueTest(type.slice(9, -1));
    return test && ((value) => value === null || test(value));
  }
  return type.startsWith('DateTime(') ? TESTS.DateTime : Object.hasOwn(TESTS, type) ? TESTS[type] : undefined;
});
