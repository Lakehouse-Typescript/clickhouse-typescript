import { describeError } from '../error-classification.js';
import { ClickHouseError } from '../error-definitions.js';
import {
  DynamicValue, isArrayDataType, isDataType, isDynamicValue, isLowCardinalityDataType, isMapDataType, isNullableDataType, isNullableValueType,
  isVariantDataType, lowCardinalityElementDataType, variantDataType, variantDataTypes, type DataType,
} from '../storage/types.js';
import { memoizeByText } from '../storage/memoize.js';
import type { Expression } from './ast.js';
import { argumentCountError, functionTraits, nullComesBeforeCount } from './function-traits.js';

type FunctionCall = Extract<Expression, { kind: 'function' }>;
type Row = Readonly<Record<string, unknown>>;
type ColumnTypes = ReadonlyMap<string, DataType>;

/** What the engine does for calls with values of Dynamic and Variant. */
export interface VaryingCallTools {
  typeOf(expression: Expression, columnTypes: ColumnTypes): DataType | undefined;
  evaluate(expression: Expression, row: Row, groupRows: readonly Row[], columnTypes: ColumnTypes): unknown;
  convert(from: DataType, to: DataType): (value: unknown) => unknown;
  defaultValue(type: DataType): unknown;
  /** Whether a value of a type that the function does not take is an error; otherwise the result is NULL. */
  throwsOnMismatch(kind: 'Dynamic' | 'Variant'): boolean;
}

/** A call that treats every row by the types that its values have there. */
export interface VaryingCall {
  readonly type: DataType;
  evaluate(row: Row, groupRows: readonly Row[]): unknown;
}

interface ConcreteCall {
  readonly types: ColumnTypes;
  readonly finish: (value: unknown) => unknown;
}

/** Take Variant themselves, or refuse it. */
const WITHOUT_VARIANT = new Set([
  'tupleelement', 'cityhash64', 'farmfingerprint64', 'farmhash64', 'gccmurmurhash', 'halfmd5', 'hivehash', 'javahash', 'kafkamurmurhash',
  'metrohash64', 'murmurhash2_32', 'murmurhash2_64', 'murmurhash3_32', 'murmurhash3_64', 'murmurhash3_128', 'siphash64', 'siphash128', 'siphash64keyed', 'siphash128keyed', 'siphash128referencekeyed',
  'siphash128reference', 'wyhash64', 'xxhash32', 'xxhash64', 'xxh3', 'xxh3_128',
  'blake3', 'md4', 'md5', 'ripemd160', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'sha512_256', 'keccak256', 'urlhash', 'iceberghash',
  'inthash32', 'inthash64', 'jumpconsistenthash', 'kostikconsistenthash', 'normalizedqueryhash', 'normalizedqueryhashkeepnames',
  'normalizedqueryhashunordered', 'sparsegramshashes', 'sparsegramshashesutf8', 'format_type', 'tonullable',
  'areacartesian', 'areaspherical', 'perimetercartesian', 'perimeterspherical', 'polygonconvexhullcartesian', 'flipcoordinates',
]);
const HASHES_SHINGLES = /^(?:ngram|wordshingle)(?:min|sim)hash/;
/** Work with values of different types themselves. */
const HANDLES_VARYING = new Set(['greatest', 'least', 'firstnondefault', 'defaultvalueofargumenttype']);
/** Return the first argument that is not NULL. */
const FIRST_VALUE = new Set(['ifnull', 'coalesce']);
/** Whether the result type of a function does not depend on the values. Then NULL gives the default instead of NULL. */
const hasFixedResult = memoizeByText((name: string): boolean =>
  /^(?:to\w+ordefault|tointerval\w+|tounixtimestamp|bitpositionstoarray)$/.test(name));
const MISMATCH_ERRORS = new Set(['ILLEGAL_TYPE_OF_ARGUMENT', 'TYPE_MISMATCH', 'CANNOT_CONVERT_TYPE', 'NO_COMMON_TYPE']);

const isMismatch = (error: unknown): boolean => MISMATCH_ERRORS.has(describeError(error).name);

function plainType(type: DataType): DataType {
  const element = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) as DataType : type;
  return isNullableDataType(element) ? element.slice('Nullable('.length, -1) as DataType : element;
}

const holdsNull = (type: DataType): boolean =>
  !(isArrayDataType(type) || isMapDataType(type) || isVariantDataType(type) || type === 'Dynamic');

/** Resolves calls with arguments of Dynamic or Variant for functions that only know plain types. */
export class VaryingCalls {
  readonly #known = new WeakMap<ColumnTypes, WeakMap<FunctionCall, VaryingCall | false>>();

  constructor(private readonly tools: VaryingCallTools) {}

  resolve(call: FunctionCall, columnTypes: ColumnTypes): VaryingCall | undefined {
    const onDynamic = functionTraits(call.name)?.onDynamic;
    if (onDynamic === undefined && !hasFixedResult(call.name) || call.parameters !== undefined || HANDLES_VARYING.has(call.name)) return undefined;
    let known = this.#known.get(columnTypes);
    if (known === undefined) this.#known.set(columnTypes, known = new WeakMap());
    let resolved = known.get(call);
    if (resolved === undefined) known.set(call, resolved = this.#resolve(call, columnTypes, hasFixedResult(call.name) ? undefined : onDynamic) ?? false);
    return resolved === false ? undefined : resolved;
  }

  #resolve(call: FunctionCall, columnTypes: ColumnTypes, onDynamic: DataType | undefined): VaryingCall | undefined {
    const { tools } = this;
    if (call.arguments.some((argument) => argument.kind === 'lambda')) return undefined;
    const types = call.arguments.map((argument) => tools.typeOf(argument, columnTypes));
    const varying = types.flatMap((type, index) =>
      type === 'Dynamic' || type !== undefined && isVariantDataType(type) ? [{ index, type, column: `\0varying ${index}` }] : []);
    if (varying.length === 0) return undefined;
    const countError = argumentCountError(functionTraits(call.name)!, types.length, call.originalName ?? call.displayName ?? call.name);
    // A missing value decides the result of many functions before they look at their arguments.
    if (countError !== undefined && !nullComesBeforeCount(functionTraits(call.name)!, call.arguments.length)) throw countError;
    if (FIRST_VALUE.has(call.name) && varying[0]!.index > 0 && types[0] !== undefined && !isNullableValueType(types[0])) return undefined;
    const isDynamic = varying.some(({ type }) => type === 'Dynamic');
    if (!isDynamic && (WITHOUT_VARIANT.has(call.name) || HASHES_SHINGLES.test(call.name))) return undefined;

    const plain: FunctionCall = { ...call, arguments: call.arguments.map((argument, index) => {
      const slot = varying.find((item) => item.index === index);
      return slot === undefined ? argument : { kind: 'identifier', name: slot.column };
    }) };
    const typesWith = (concrete: readonly DataType[]): ColumnTypes =>
      new Map([...columnTypes, ...varying.map(({ column }, index) => [column, concrete[index]!] as const)]);
    const resultOf = (concrete: ColumnTypes): DataType | undefined => tools.typeOf(plain, concrete);

    const type = onDynamic === undefined ? fixedResult((type) => resultOf(typesWith(varying.map(() => type)))) : isDynamic ? onDynamic : variantResult(varying.map((item) => variantDataTypes(item.type!)),
      (concrete) => resultOf(typesWith(concrete)));
    if (type === undefined) return undefined;
    const missing = type === 'Dynamic' ? new DynamicValue('Nothing', null) : onDynamic !== undefined ? isArrayDataType(type) || isMapDataType(type) ? [] : null
      : type === 'Date32' ? 0 : tools.defaultValue(type);
    const usesDefault = call.name.endsWith('ordefault');
    const decidedByNull = functionTraits(call.name)!.nulls && !usesDefault;
    const throwsOnMismatch = (): boolean => tools.throwsOnMismatch(isDynamic ? 'Dynamic' : 'Variant');

    const calls = new Map<string, ConcreteCall>();
    const concreteCall = (concrete: readonly DataType[]): ConcreteCall => {
      if (countError !== undefined) throw countError;
      const concreteTypes = typesWith(concrete);
      const result = resultOf(concreteTypes);
      return { types: concreteTypes, finish: result === undefined ? (value) => value : this.#finish(result, type) };
    };
    return {
      type,
      evaluate: (row, groupRows) => {
        const values: Record<string, unknown> = { ...row };
        const concrete: DataType[] = [];
        for (const { index, column } of varying) {
          const value = tools.evaluate(call.arguments[index]!, row, groupRows, columnTypes);
          const isMissing = value === null || isDynamicValue(value) && value.value === null;
          if (isMissing && decidedByNull) return missing;
          if (!isMissing && !(isDynamicValue(value) && isDataType(value.type))) {
            throw new ClickHouseError('LOGICAL_ERROR', `Invalid value of type ${types[index]}`);
          }
          // Text that is no value makes these functions return their own default.
          concrete.push(isMissing ? usesDefault ? 'String' : 'Nullable(Nothing)' : (value as DynamicValue).type as DataType);
          values[column] = isMissing ? usesDefault ? '' : null : (value as DynamicValue).value;
        }
        const key = concrete.join('\n');
        try {
          let known = calls.get(key);
          if (known === undefined) calls.set(key, known = concreteCall(concrete));
          return known.finish(tools.evaluate(plain, values, groupRows, known.types));
        } catch (error) {
          if (usesDefault && (isMismatch(error) || describeError(error).name === 'NOT_IMPLEMENTED')) return this.#ownDefault(plain, values, groupRows, typesWith(concrete.map(() => 'String')), varying);
          if (isMismatch(error) && !throwsOnMismatch()) return missing;
          throw error;
        }
      },
    };
  }

  /** The default of a function that returns one for a value it cannot convert. */
  #ownDefault(
    call: FunctionCall, values: Row, groupRows: readonly Row[], columnTypes: ColumnTypes, varying: readonly { readonly column: string }[],
  ): unknown {
    return this.tools.evaluate(call, { ...values, ...Object.fromEntries(varying.map(({ column }) => [column, ''])) }, groupRows, columnTypes);
  }

  /** Turns the result for the types of one row into the common type of the results. */
  #finish(from: DataType, to: DataType): (value: unknown) => unknown {
    const concrete = plainType(from);
    if (to === 'Dynamic' || isVariantDataType(to)) {
      if (concrete === 'Dynamic' || isVariantDataType(concrete)) return (value) => value;
      const missing = to === 'Dynamic' ? new DynamicValue('Nothing', null) : null;
      const kept = to === 'Dynamic' && isLowCardinalityDataType(from) ? `LowCardinality(${concrete})` as DataType : concrete;
      return (value) => value === null ? missing : new DynamicValue(kept, value);
    }
    if (concrete === plainType(to)) return (value) => value;
    const convert = this.tools.convert(from, to);
    return (value) => value === null ? null : convert(value);
  }
}

function fixedResult(resultOf: (type: DataType) => DataType | undefined): DataType | undefined {
  try {
    return resultOf('String');
  } catch {
    return resultOf('UInt8');
  }
}

/** The type that holds the results for all alternatives that the function takes. */
function variantResult(
  alternatives: readonly (readonly DataType[])[], resultOf: (types: readonly DataType[]) => DataType | undefined,
): DataType | undefined {
  const results = new Set<DataType>();
  let failure: unknown;
  const visit = (chosen: readonly DataType[]): void => {
    if (chosen.length < alternatives.length) {
      for (const type of alternatives[chosen.length]!) visit([...chosen, type]);
      return;
    }
    try {
      const type = resultOf(chosen);
      if (type !== undefined) results.add(plainType(type));
    } catch (error) {
      if (!isMismatch(error)) throw error;
      failure ??= error;
    }
  };
  visit([]);
  if (results.size === 0) {
    if (failure !== undefined) throw failure;
    return undefined;
  }
  const [first] = results;
  if (results.size === 1) return holdsNull(first!) ? `Nullable(${first})` as DataType : first;
  if (results.has('Dynamic' as DataType)) return 'Dynamic';
  return variantDataType([...results]);
}
