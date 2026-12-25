import { ClickHouseError } from '../../error-definitions.js';
import {
  compareTypedAggregateValues, decodeDistinctKey, decodeMapStateKey, encodeDistinctKey, distinctNumericWidth, encodeMapStateKey,
  compareMapStateKeys, mapStateKeyId,
} from '../aggregate-state.js';
import { formatAggregateParameter } from '../aggregate-parameters.js';
import { distinctKeysInHashOrder } from '../distinct-hash.js';
import {
  aggregateFunctionInfo, arrayElementDataType, isAggregateFunctionDataType, isArrayDataType, isMapDataType, isTupleDataType,
  mapAggregateArguments, mapDataType, simpleAggregateFunctionDataType, tupleDataType, tupleFields,
  type AggregateFunctionParameter, type ColumnValue, type DataType,
} from '../types.js';
import { nodeMapOrder } from './node-map-order.js';
import { applyConditionalNullRules, canBeInsideNullable, isNullable, NULL_ONLY, nullableResult } from './null-rules.js';
import type { AggregateInstance } from './registry.js';
import { singleValueCodec } from './single-value.js';
import { StateReader, StateWriter } from './stream.js';
import { defaultValueOf, illegalArgument, integerLayout, isNativeInteger, wrongArgumentCount } from './support.js';

export interface Combinator {
  readonly name: string;
  readonly suffix: string;
  /** The combinator can follow itself. */
  readonly nesting?: true;
}

const COMBINATORS: readonly Combinator[] = [
  'SimpleState', 'OrDefault', 'Distinct', 'Resample', 'ForEach', 'ArgMin', 'ArgMax', 'OrNull', 'Merge', 'State', 'Array',
  'Tuple', 'Map', 'If',
].map((name) => ({ name, suffix: name.toLowerCase(), ...(name === 'Array' || name.startsWith('Or') ? { nesting: true as const } : {}) }));

/** Finds the combinator at the end of a lower-case name. */
export function combinatorSuffix(name: string): Combinator | undefined {
  return COMBINATORS.find((combinator) => name.endsWith(combinator.suffix));
}

type ResolveNested = (types: readonly DataType[], parameters: readonly AggregateFunctionParameter[]) => AggregateInstance;

/** Puts a combinator around a nested function, which `resolve` prepares for the arguments that the combinator leaves. */
export function applyCombinator(
  combinator: Combinator, types: readonly DataType[], parameters: readonly AggregateFunctionParameter[],
  resolve: ResolveNested, outerName: () => string,
): AggregateInstance {
  switch (combinator.name) {
    case 'If': return conditionalInstance(types, parameters, resolve);
    case 'Array': return arrayInstance(types, parameters, resolve);
    case 'ForEach': return forEachInstance(types, parameters, resolve);
    case 'Map': return mapInstance(types, parameters, resolve);
    case 'Tuple': return tupleInstance(types, parameters, resolve);
    case 'Distinct': return distinctInstance(types, parameters, resolve);
    case 'OrNull': return fillInstance(resolve(types, parameters), true);
    case 'OrDefault': return fillInstance(resolve(types, parameters), false);
    case 'State': return stateInstance(resolve(types, parameters));
    case 'Merge': return mergeInstance(types, parameters, resolve);
    case 'SimpleState': return simpleStateInstance(resolve(types, parameters));
    case 'Resample': return resampleInstance(types, parameters, resolve, outerName());
    default: return extremeInstance(types, parameters, resolve, combinator.name === 'ArgMin', outerName());
  }
}

type Shared = Pick<AggregateInstance, 'name' | 'types' | 'parameters' | 'definition' | 'version'>;

function shared(
  nested: AggregateInstance, suffix: string, types: readonly DataType[], parameters: readonly AggregateFunctionParameter[],
): Shared {
  return { name: nested.name + suffix, types, parameters, definition: nested.definition,
    ...(nested.version === undefined ? {} : { version: nested.version }) };
}

/** The `AggregateFunction(...)` type of the states of an instance. */
export function stateTypeOf(instance: AggregateInstance): DataType {
  if (instance.stateType !== undefined) return instance.stateType;
  const parameters = instance.parameters.length === 0 ? '' : `(${instance.parameters.map(formatStateParameter).join(', ')})`;
  const version = instance.version === 1 ? '1, ' : '';
  return `AggregateFunction(${[version + instance.name + parameters, ...instance.types].join(', ')})` as DataType;
}

function formatStateParameter(value: AggregateFunctionParameter): string {
  if (typeof value !== 'number') return formatAggregateParameter(value);
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  // The trailing dot keeps a float with an integral value apart from an integer.
  return Number.isInteger(value) && Math.abs(value) < 1e16 ? `${Object.is(value, -0) ? '-0' : value}.` : formatAggregateParameter(value);
}

const statesInMemory = new WeakMap<Uint8Array, unknown>();

function deepCopy(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return structuredClone(value);
  if (Array.isArray(value)) return value.map(deepCopy);
  if (value instanceof Map) return new Map(Array.from(value, ([key, item]) => [key, deepCopy(item)]));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deepCopy(item)]));
}

export function writeState(instance: AggregateInstance, state: unknown): Buffer {
  const out = new StateWriter();
  instance.write(state, out);
  const bytes = out.finish();
  if (instance.definition.richerInMemory === true) statesInMemory.set(bytes, deepCopy(state));
  return bytes;
}

/** Copies the bytes of a state, together with what is only known in memory. */
export function copyState(value: Uint8Array): Uint8Array {
  const copy = Buffer.from(value);
  const inMemory = statesInMemory.get(value);
  if (inMemory !== undefined) statesInMemory.set(copy, inMemory);
  return copy;
}

export function readState(instance: AggregateInstance, value: unknown): unknown {
  if (!(value instanceof Uint8Array)) throw new Error('AggregateFunction requires opaque state bytes');
  const inMemory = instance.definition.richerInMemory === true ? statesInMemory.get(value) : undefined;
  if (inMemory !== undefined) return deepCopy(inMemory);
  const input = new StateReader(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  const state = instance.read(input);
  if (input.offset !== value.byteLength) throw new ClickHouseError('INCORRECT_DATA', `State of ${instance.name} has trailing bytes`);
  return state;
}

/** The byte length of the state at `offset`. */
export function registeredStateLength(instance: AggregateInstance, bytes: Uint8Array, offset: number): number {
  const input = new StateReader(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), offset);
  instance.read(input);
  return input.offset - offset;
}

/** Builds one state from argument rows. */
export function stateOfRows(instance: AggregateInstance, rows: readonly (readonly unknown[])[]): unknown {
  const state = instance.create();
  for (const row of rows) instance.add(state, row);
  return state;
}

export function mergedState(instance: AggregateInstance, values: readonly unknown[]): unknown {
  const state = instance.create();
  for (const value of values) instance.merge(state, readState(instance, value));
  return state;
}

export function stateInstance(nested: AggregateInstance): AggregateInstance {
  return {
    ...shared(nested, 'State', nested.types, nested.parameters), resultType: stateTypeOf(nested), stateOf: nested,
    create: () => nested.create(),
    add: (state, values) => nested.add(state, values),
    merge: (state, other) => nested.merge(state, other),
    write: (state, out) => nested.write(state, out),
    read: (input) => nested.read(input),
    finalize: (state) => writeState(nested, state),
  };
}

function mergeInstance(
  types: readonly DataType[], parameters: readonly AggregateFunctionParameter[], resolve: ResolveNested,
): AggregateInstance {
  if (types.length !== 1) throw wrongArgumentCount('Incorrect number of arguments for aggregate function with Merge suffix');
  const type = types[0]!;
  const info = aggregateFunctionInfo(type);
  if (info === undefined) {
    throw illegalArgument(`Illegal type ${type} of argument for aggregate function with Merge suffix. It must be AggregateFunction(...)`);
  }
  const nested = resolve(info.argumentTypes, parameters);
  const written = /^AggregateFunction\((?:1, )?(\w+)/.exec(type)![1]!;
  if (nested.name !== written) {
    throw illegalArgument(`Illegal type ${type} of argument for aggregate function with Merge suffix ` +
      `because it corresponds to different aggregate function: ${written} instead of ${nested.name}`);
  }
  if (stateTypeOf(nested) !== type && !type.startsWith('AggregateFunction(1, ') && nested.version !== 1 &&
      nested.parameters.length !== 0) {
    throw illegalArgument(`Illegal type ${type} of argument for aggregate function ${nested.name}Merge`);
  }
  return {
    ...shared(nested, 'Merge', types, parameters), resultType: nested.resultType, stateType: type,
    create: () => nested.create(),
    add: (state, values) => nested.merge(state, readState(nested, values[0])),
    merge: (state, other) => nested.merge(state, other),
    write: (state, out) => nested.write(state, out),
    read: (input) => nested.read(input),
    finalize: (state) => nested.finalize(state),
  };
}

function simpleStateInstance(nested: AggregateInstance): AggregateInstance {
  return { ...nested, ...shared(nested, 'SimpleState', nested.types, nested.parameters),
    resultType: simpleAggregateFunctionDataType(nested.name, nested.resultType) as DataType };
}

function conditionalInstance(
  types: readonly DataType[], parameters: readonly AggregateFunctionParameter[], resolve: ResolveNested,
): AggregateInstance {
  if (types.length === 0) throw wrongArgumentCount('Incorrect number of arguments for aggregate function with If suffix');
  const condition = types.length - 1;
  const type = types[condition]!;
  if (type !== 'UInt8' && type !== 'Bool' && type !== NULL_ONLY) {
    throw illegalArgument(`Illegal type ${type} of the last argument of an aggregate function with the If suffix: ` +
      'the last argument is the condition and must be UInt8. ' +
      'If the condition is missing, it goes after the arguments of the aggregate function');
  }
  const nested = resolve(types.slice(0, -1), parameters);
  const plain = shared(nested, 'If', types, parameters);
  return {
    ...plain, resultType: nested.resultType, nullLiteralArguments: [condition],
    create: () => nested.create(),
    add: (state, values) => { if (values[condition]) nested.add(state, values); },
    merge: (state, other) => nested.merge(state, other),
    write: (state, out) => nested.write(state, out),
    read: (input) => nested.read(input),
    finalize: (state) => nested.finalize(state),
    withNullRules: (declared) => applyConditionalNullRules({ ...nested, ...plain }, declared),
  };
}

function arrayInstance(
  types: readonly DataType[], parameters: readonly AggregateFunctionParameter[], resolve: ResolveNested,
): AggregateInstance {
  if (types.length === 0) {
    throw new ClickHouseError('TOO_FEW_ARGUMENTS_FOR_FUNCTION', 'Array aggregate functions require at least one argument');
  }
  const nested = resolve(elementTypes(types, 'Array'), parameters);
  const width = types.length;
  const scratch: unknown[] = new Array(width).fill(null);
  return {
    ...shared(nested, 'Array', types, parameters), resultType: nested.resultType,
    create: () => nested.create(),
    add: (state, values) => {
      const first = values[0] as readonly unknown[];
      for (let column = 1; column < width; column += 1) {
        if ((values[column] as readonly unknown[]).length !== first.length) {
          throw new ClickHouseError('SIZES_OF_ARRAYS_DONT_MATCH', 'Lengths of all arrays passed to aggregate function must be equal');
        }
      }
      for (let index = 0; index < first.length; index += 1) {
        for (let column = 0; column < width; column += 1) scratch[column] = (values[column] as readonly unknown[])[index];
        nested.add(state, scratch);
      }
    },
    merge: (state, other) => nested.merge(state, other),
    write: (state, out) => nested.write(state, out),
    read: (input) => nested.read(input),
    finalize: (state) => nested.finalize(state),
  };
}

function elementTypes(types: readonly DataType[], suffix: string): DataType[] {
  return types.map((type) => {
    if (!isArrayDataType(type)) {
      throw illegalArgument(`Illegal type ${type} of argument for aggregate function with ${suffix} suffix. Must be array`);
    }
    return arrayElementDataType(type);
  });
}

function forEachInstance(
  types: readonly DataType[], parameters: readonly AggregateFunctionParameter[], resolve: ResolveNested,
): AggregateInstance {
  const nested = resolve(elementTypes(types, 'ForEach'), parameters);
  const width = types.length;
  if (width === 0) throw wrongArgumentCount(`Aggregate function ${nested.name}ForEach require at least one argument`);
  const scratch: unknown[] = new Array(width).fill(null);
  return {
    ...shared(nested, 'ForEach', types, parameters), resultType: `Array(${nested.resultType})` as DataType,
    create: (): unknown[] => [],
    add: (states: unknown[], values) => {
      const size = (values[0] as readonly unknown[]).length;
      for (let column = 1; column < width; column += 1) {
        if ((values[column] as readonly unknown[]).length !== size) {
          throw new ClickHouseError('SIZES_OF_ARRAYS_DONT_MATCH',
            `Arrays passed to ${nested.name}ForEach aggregate function have different sizes`);
        }
      }
      while (states.length < size) states.push(nested.create());
      for (let index = 0; index < size; index += 1) {
        for (let column = 0; column < width; column += 1) scratch[column] = (values[column] as readonly unknown[])[index];
        nested.add(states[index], scratch);
      }
    },
    merge: (states: unknown[], others: unknown[]) => {
      others.forEach((other, index) => {
        if (index < states.length) nested.merge(states[index], other);
        else states.push(other);
      });
    },
    write: (states: unknown[], out) => { out.u64(states.length); for (const state of states) nested.write(state, out); },
    read: (input) => Array.from({ length: input.size64() }, () => nested.read(input)),
    finalize: (states: unknown[]) => states.map((state) => nested.finalize(state)),
  };
}

function tupleInstance(
  types: readonly DataType[], parameters: readonly AggregateFunctionParameter[], resolve: ResolveNested,
): AggregateInstance {
  if (types.length === 0) throw wrongArgumentCount('Aggregate function with Tuple suffix requires at least one Tuple argument');
  const fields = types.map((type) => {
    if (!isTupleDataType(type)) {
      throw illegalArgument(`Illegal type ${type} of argument for aggregate function with Tuple suffix. Must be Tuple`);
    }
    return tupleFields(type);
  });
  const first = fields[0]!;
  if (first.length === 0) throw illegalArgument('Tuple must not be empty for aggregate function with Tuple suffix');
  for (const other of fields) {
    if (other.length !== first.length) {
      throw illegalArgument('All Tuple arguments of aggregate function with Tuple suffix must have the same number of elements, ' +
        `got ${first.length} and ${other.length}`);
    }
  }
  const nested = first.map((_field, index) => resolve(fields.map((field) => field[index]!.type), parameters));
  const width = types.length;
  const scratch: unknown[] = new Array(width).fill(null);
  return {
    ...shared(nested[0]!, 'Tuple', types, parameters),
    resultType: tupleDataType(nested.map((instance, index) => ({ ...first[index]!, type: instance.resultType }))),
    create: (): unknown[] => nested.map((instance) => instance.create()),
    add: (states: unknown[], values) => {
      for (let index = 0; index < nested.length; index += 1) {
        for (let column = 0; column < width; column += 1) scratch[column] = (values[column] as readonly unknown[])[index];
        nested[index]!.add(states[index], scratch);
      }
    },
    merge: (states: unknown[], others: unknown[]) => nested.forEach((instance, index) => instance.merge(states[index], others[index])),
    write: (states: unknown[], out) => nested.forEach((instance, index) => instance.write(states[index], out)),
    read: (input) => nested.map((instance) => instance.read(input)),
    finalize: (states: unknown[]) => nested.map((instance, index) => instance.finalize(states[index])),
  };
}

interface MapEntry {
  readonly key: ColumnValue;
  readonly state: unknown;
}

function mapInstance(
  types: readonly DataType[], parameters: readonly AggregateFunctionParameter[], resolve: ResolveNested,
): AggregateInstance {
  if (types.length === 0) throw wrongArgumentCount('Aggregate function with Map suffix requires at least one argument');
  const mapInput = types.length === 1 && isMapDataType(types[0]!);
  const last = types.length - 1;
  const layout = !mapInput && isNullable(types[last]!) ? undefined : mapAggregateArguments('', types);
  if (layout === undefined) {
    if (!mapInput) resolve(types.slice(0, -1), parameters);
    throw illegalArgument(`Map key type ${types[last]!} is not supported by combinator Map`);
  }
  const { keyType } = layout;
  const nested = resolve(layout.nestedTypes, parameters);
  // Integer and text keys identify themselves. Only the other types need their encoded form.
  const direct = /^(?:U?Int(?:8|16|32|64|128|256)|Date|DateTime|String)$/.test(keyType);
  const idOf = (key: unknown): unknown => direct && !(key instanceof Uint8Array) ? key : mapStateKeyId(keyType, key as ColumnValue);
  const scratch: unknown[] = [null];
  const entryOf = (state: Map<unknown, MapEntry>, key: unknown): unknown => {
    const id = idOf(key);
    let entry = state.get(id);
    if (entry === undefined) {
      entry = { key: key as ColumnValue, state: nested.create() };
      state.set(id, entry);
    }
    return entry.state;
  };
  return {
    ...shared(nested, 'Map', types, parameters), resultType: mapDataType(keyType, nested.resultType),
    create: () => new Map<unknown, MapEntry>(),
    add: (state: Map<unknown, MapEntry>, values) => {
      if (!mapInput) {
        nested.add(entryOf(state, values[last]), values);
        return;
      }
      const pairs = values[0] instanceof Map ? values[0].entries() : values[0] as Iterable<readonly [unknown, unknown]>;
      for (const pair of pairs) {
        scratch[0] = pair[1];
        nested.add(entryOf(state, pair[0]), scratch);
      }
    },
    merge: (state: Map<unknown, MapEntry>, other: Map<unknown, MapEntry>) => {
      for (const [id, entry] of other) {
        const own = state.get(id);
        if (own === undefined) state.set(id, entry);
        else nested.merge(own.state, entry.state);
      }
    },
    write: (state: Map<unknown, MapEntry>, out) => {
      out.varuint(state.size);
      for (const entry of nodeMapOrder([...state.values()], keyType, (item) => item.key)) {
        out.raw(encodeMapStateKey(keyType, entry.key));
        nested.write(entry.state, out);
      }
    },
    read: (input) => {
      const state = new Map<unknown, MapEntry>();
      for (let left = input.size(); left > 0; left -= 1) {
        const key = input.decode((data, offset) => decodeMapStateKey(keyType, data, offset)) as ColumnValue;
        state.set(idOf(key), { key, state: nested.read(input) });
      }
      return state;
    },
    finalize: (state: Map<unknown, MapEntry>) => [...state.values()]
      .sort((left, right) => compareMapStateKeys(keyType, left.key, right.key))
      .map((entry) => [entry.key, nested.finalize(entry.state)]),
  };
}

interface DistinctState {
  readonly seen: Map<unknown, readonly unknown[]>;
  readonly nested: unknown;
}

function distinctInstance(
  types: readonly DataType[], parameters: readonly AggregateFunctionParameter[], resolve: ResolveNested,
): AggregateInstance {
  if (types.length === 0) throw wrongArgumentCount('Incorrect number of arguments for aggregate function with Distinct suffix');
  const nested = resolve(types, parameters);
  const width = types.length;
  const numeric = distinctNumericWidth(types);
  const direct = width === 1 && (types[0] === 'String' || /^(?:U?Int(?:8|16|32|64|128|256)|Date|DateTime)$/.test(types[0]!));
  const idOf = (row: readonly unknown[]): unknown => direct && !(row[0] instanceof Uint8Array)
    ? row[0] : encodeDistinctKey(types, width === row.length ? row : row.slice(0, width)).toString('latin1');
  const keysOf = (state: DistinctState): Buffer[] =>
    distinctKeysInHashOrder([...state.seen.values()].map((row) => encodeDistinctKey(types, row)),
      numeric === undefined ? undefined : types[0]!);
  const insert = (state: DistinctState, row: readonly unknown[], copy: boolean): void => {
    const id = idOf(row);
    if (state.seen.has(id)) return;
    state.seen.set(id, copy ? row.slice(0, width) : row);
    nested.add(state.nested, row);
  };
  return {
    ...shared(nested, 'Distinct', types, parameters), resultType: nested.resultType,
    create: (): DistinctState => ({ seen: new Map(), nested: nested.create() }),
    add: (state: DistinctState, values) => insert(state, values, true),
    merge: (state: DistinctState, other: DistinctState) => {
      for (const key of keysOf(other)) insert(state, decodeDistinctKey(types, key), false);
    },
    write: (state: DistinctState, out) => {
      out.varuint(state.seen.size);
      for (const key of keysOf(state)) {
        if (numeric === undefined) out.varuint(key.length);
        out.raw(key);
      }
    },
    read: (input) => {
      const state: DistinctState = { seen: new Map(), nested: nested.create() };
      for (let left = input.size(); left > 0; left -= 1) {
        insert(state, decodeDistinctKey(types, Buffer.from(input.raw(numeric ?? input.size()))), false);
      }
      return state;
    },
    finalize: (state: DistinctState) => nested.finalize(state.nested),
  };
}

interface FillState {
  present: boolean;
  readonly nested: unknown;
}

function fillInstance(nested: AggregateInstance, useNull: boolean): AggregateInstance {
  const resultType = useNull ? nullableResult(nested.resultType) : nested.resultType;
  const empty = useNull && canBeInsideNullable(nested.resultType) ? null : defaultValueOf(nested.resultType);
  return {
    ...shared(nested, useNull ? 'OrNull' : 'OrDefault', nested.types, nested.parameters), resultType,
    create: (): FillState => ({ present: false, nested: nested.create() }),
    add: (state: FillState, values) => { state.present = true; nested.add(state.nested, values); },
    merge: (state: FillState, other: FillState) => { state.present ||= other.present; nested.merge(state.nested, other.nested); },
    write: (state: FillState, out) => { nested.write(state.nested, out); out.bool(state.present); },
    read: (input): FillState => { const state = nested.read(input); return { nested: state, present: input.bool() }; },
    finalize: (state: FillState) => state.present ? nested.finalize(state.nested) : empty,
  };
}

const MAX_RESAMPLE_ELEMENTS = 1_048_576n;

function resampleInstance(
  types: readonly DataType[], parameters: readonly AggregateFunctionParameter[], resolve: ResolveNested, name: string,
): AggregateInstance {
  if (types.length === 0) throw wrongArgumentCount('Incorrect number of arguments for aggregate function with Resample suffix');
  if (parameters.length < 3) throw wrongArgumentCount('Incorrect number of parameters for aggregate function with Resample suffix');
  const nested = resolve(types.slice(0, -1), parameters.slice(0, -3));
  const keyIndex = types.length - 1;
  const keyType = types[keyIndex]!;
  if (!isNativeInteger(keyType) && !/^(?:Date(?:32|Time)?|Enum(?:8|16)|IPv4)\b/.test(keyType)) {
    throw illegalArgument('Illegal types of argument for aggregate function Resample, ' +
      'the type of the last argument should be native integer or integer-like');
  }
  const signed = integerLayout(keyType)?.signed ?? /^(?:Date32|Enum)/.test(keyType);
  const [begin, end, step] = parameters.slice(-3).map((value) => {
    if (typeof value !== 'bigint' && typeof value !== 'boolean') {
      throw new ClickHouseError('BAD_GET', `Bad get: has ${typeof value === 'number' ? 'Float64' : 'String'}, requested ${signed ? 'Int64' : 'UInt64'}`);
    }
    return signed ? BigInt.asIntN(64, BigInt(value)) : BigInt.asUintN(64, BigInt(value));
  }) as [bigint, bigint, bigint];
  const stepSize = BigInt.asUintN(64, step);
  if (stepSize === 0n) throw outOfBound(`The step given in function ${name} should not be zero`);
  if (end <= begin) throw outOfBound(`The range given in function ${name} is empty`);
  const total = (end - begin + stepSize - 1n) / stepSize;
  if (total > MAX_RESAMPLE_ELEMENTS) throw outOfBound(`The range given in function ${name} contains too many elements`);
  const count = Number(total);
  const largest = BigInt(Number.MAX_SAFE_INTEGER);
  const small = begin >= -largest && end <= largest && stepSize <= largest;
  const [first, limit, width] = [Number(begin), Number(end), Number(stepSize)];
  const slotOf = (key: unknown): number => {
    if (small && typeof key === 'number') return key < first || key >= limit ? -1 : Math.floor((key - first) / width);
    const value = BigInt(key as bigint | number | boolean);
    return value < begin || value >= end ? -1 : Number((value - begin) / stepSize);
  };
  return {
    ...shared(nested, 'Resample', types, parameters), resultType: `Array(${nested.resultType})` as DataType,
    create: (): unknown[] => Array.from({ length: count }, () => nested.create()),
    add: (states: unknown[], values) => {
      const slot = slotOf(values[keyIndex]);
      if (slot >= 0) nested.add(states[slot], values);
    },
    merge: (states: unknown[], others: unknown[]) => others.forEach((other, index) => nested.merge(states[index], other)),
    write: (states: unknown[], out) => { for (const state of states) nested.write(state, out); },
    read: (input) => Array.from({ length: count }, () => nested.read(input)),
    finalize: (states: unknown[]) => states.map((state) => nested.finalize(state)),
  };
}

function outOfBound(message: string): ClickHouseError {
  return new ClickHouseError('ARGUMENT_OUT_OF_BOUND', message);
}

interface ExtremeState {
  has: boolean;
  key: unknown;
  nested: unknown;
}

/** -ArgMin and -ArgMax: aggregates only the rows with the smallest or largest value of the last argument. */
function extremeInstance(
  types: readonly DataType[], parameters: readonly AggregateFunctionParameter[], resolve: ResolveNested, minimum: boolean, name: string,
): AggregateInstance {
  if (types.length === 0) {
    throw wrongArgumentCount(`Incorrect number of arguments for aggregate function with ${minimum ? 'ArgMin' : 'ArgMax'} suffix`);
  }
  const nested = resolve(types.slice(0, -1), parameters);
  const keyIndex = types.length - 1;
  const keyType = types[keyIndex]!;
  if (isAggregateFunctionDataType(keyType)) {
    throw illegalArgument(`Illegal type ${keyType} for combinator ${name} because the values of that data type are not comparable`);
  }
  const codec = singleValueCodec(keyType);
  // NaN loses against every other value in both directions.
  const nanDirection = minimum ? 1 : -1;
  const compare = (key: unknown, best: unknown): number => {
    if (typeof key === 'number' && typeof best === 'number' && key === key && best === best ||
        typeof key === 'bigint' && typeof best === 'bigint') {
      return key < best ? -nanDirection : key > best ? nanDirection : 0;
    }
    if (key === null) return 1;
    return compareTypedAggregateValues(keyType, key, best, nanDirection) * nanDirection;
  };
  // Functions that respect NULL get NULL keys too: NULL is the smallest value, but any later key replaces it.
  const replaces = (best: unknown, key: unknown): boolean => best === null || key === null && minimum;
  return {
    ...shared(nested, minimum ? 'ArgMin' : 'ArgMax', types, parameters), resultType: nested.resultType,
    create: (): ExtremeState => ({ has: false, key: null, nested: nested.create() }),
    add: (state: ExtremeState, values) => {
      const key = values[keyIndex];
      const order = !state.has ? 0 : replaces(state.key, key) ? -1 : compare(key, state.key);
      if (order > 0) return;
      if (!state.has || order < 0) {
        if (state.has) state.nested = nested.create();
        state.has = true;
        state.key = key;
      }
      nested.add(state.nested, values);
    },
    merge: (state: ExtremeState, other: ExtremeState) => {
      if (!other.has) return;
      const order = state.has ? compare(other.key, state.key) : -1;
      if (order > 0) return;
      if (order < 0) Object.assign(state, other);
      else nested.merge(state.nested, other.nested);
    },
    write: (state: ExtremeState, out) => { nested.write(state.nested, out); codec.write(out, state.has, state.key); },
    read: (input): ExtremeState => { const state = nested.read(input); return { nested: state, ...codec.read(input) }; },
    finalize: (state: ExtremeState) => nested.finalize(state.nested),
  };
}
