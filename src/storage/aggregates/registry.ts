import { ClickHouseError } from '../../error-definitions.js';
import { parseAggregateParameterList } from '../aggregate-parameters.js';
import {
  arrayElementDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType, isTupleDataType, lowCardinalityElementDataType,
  mapKeyValueDataTypes, normalizeAggregateFunctionAlias, splitTupleArguments as splitTypeArguments, tupleDataType, tupleFields,
  type AggregateFunctionInfo, type AggregateFunctionParameter, type DataType,
} from '../types.js';
import { builtInAggregateDisplayName, builtInAggregateName, builtInProperties, resolveBuiltInAggregate } from './built-in.js';
import { applyCombinator, combinatorSuffix, stateTypeOf, type Combinator } from './combinators.js';
import { aggregateFamilies } from './families.js';
import { applyNullRules, isNullable, nonNullable, NULL_ONLY } from './null-rules.js';
import type { StateReader, StateWriter } from './stream.js';

/** One call of an aggregate function, after the combinators took their arguments and parameters. */
export interface AggregateCall {
  /** The canonical name, for error messages. */
  readonly name: string;
  readonly types: readonly DataType[];
  readonly parameters: readonly AggregateFunctionParameter[];
}

/**
 * The state functions of one resolved aggregate. `S` is a mutable state of one group.
 *
 * `add` runs once per row: it must read `values` during the call and must not keep the array, because callers reuse it.
 * It can receive more values than the function has arguments, because combinators leave their own arguments at the end.
 */
export interface AggregateImplementation<S> {
  readonly resultType: DataType;
  create(): S;
  add(state: S, values: readonly unknown[]): void;
  /** Adds `other` to `state`. `other` is not used afterwards, so its parts can be reused. */
  merge(state: S, other: S): void;
  /** Writes the state with the same bytes as the ClickHouse server. */
  write(state: S, out: StateWriter): void;
  read(input: StateReader): S;
  /** Computes the result. The state can still get more rows afterwards. */
  finalize(state: S): unknown;
  /** Prepares a window function that computes its value from the rows of its partition. `stop` is the row after the frame. */
  overPartition?(rows: readonly (readonly unknown[])[]): (position: number, start: number, stop: number) => unknown;
  /** The name in state types when it differs from the called name, like `sumMap` for `sumMappedArrays`. */
  readonly stateName?: string;
  /** The state version that ClickHouse writes into the type name. */
  readonly version?: 0 | 1;
}

export interface AggregateDefinition {
  /** The canonical ClickHouse name. Aliases come from the function catalog. */
  readonly name: string;
  /** ClickHouse accepts the name in any letter case. */
  readonly caseInsensitive?: true;
  /** `skip` ignores rows with a NULL argument, like most functions. `keep` passes NULL values to `add`. */
  readonly nulls?: 'skip' | 'keep';
  /** What a call with a NULL literal returns: NULL (the default) or the default number, like `count`. */
  readonly onlyNull?: 'null' | 'zero';
  /** The function works only with an OVER clause. */
  readonly windowOnly?: true;
  /** A state knows more in memory than its bytes tell, and this matters until the state leaves the server. */
  readonly richerInMemory?: true;
  /** Checks the arguments and parameters and prepares the call. It runs once per query. */
  resolve(call: AggregateCall): AggregateImplementation<any>;
}

/** A resolved aggregate with its combinators. */
export interface AggregateInstance extends AggregateImplementation<any> {
  /** The name with all combinators, as it appears in `AggregateFunction(...)`. */
  readonly name: string;
  /** The declared argument types without LowCardinality. */
  readonly types: readonly DataType[];
  readonly parameters: readonly AggregateFunctionParameter[];
  readonly definition: AggregateProperties;
  /** Set when the result is a state of this aggregate. */
  readonly stateOf?: AggregateInstance;
  /** The type of its states when it differs from the name and arguments, like for -Merge. */
  readonly stateType?: DataType;
  /** Arguments that can be a NULL literal without making the whole result NULL. */
  readonly nullLiteralArguments?: readonly number[];
  /** Replaces the default NULL rules. */
  withNullRules?(types: readonly DataType[]): AggregateInstance;
}

export type AggregateProperties = Pick<AggregateDefinition, 'nulls' | 'onlyNull' | 'windowOnly' | 'richerInMemory'>;

export interface ParsedAggregateName {
  /** Lower-case canonical name of the innermost function. */
  readonly base: string;
  /** From the outermost combinator to the innermost one. */
  readonly combinators: readonly Combinator[];
  readonly definition?: AggregateDefinition;
  /** The state version of an existing state type. A new state gets the current version. */
  readonly version?: 0 | 1;
}

let definitions: ReadonlyMap<string, AggregateDefinition> | undefined;

/** The definitions are collected on the first use, because the modules of this folder and `types.ts` import each other. */
function definitionMap(): ReadonlyMap<string, AggregateDefinition> {
  if (definitions === undefined) {
    const map = new Map<string, AggregateDefinition>();
    for (const definition of aggregateFamilies().flat()) {
      const key = definition.name.toLowerCase();
      if (map.has(key)) throw new Error(`Aggregate function ${definition.name} is registered twice`);
      map.set(key, definition);
    }
    definitions = map;
  }
  return definitions;
}

/** Finds a registered function by its lower-case canonical name, without combinators. */
export function aggregateDefinition(name: string): AggregateDefinition | undefined {
  return definitionMap().get(name);
}

export function aggregateDefinitionNames(): readonly string[] {
  return [...definitionMap().values()].map((definition) => definition.name);
}

const parsedNames = new Map<string, ParsedAggregateName | null>();

/** Splits a lower-case name into its function and combinators. The result covers the functions outside this registry too. */
export function parseAggregateName(name: string): ParsedAggregateName | undefined {
  const cached = parsedNames.get(name);
  if (cached !== undefined) return cached ?? undefined;
  const parsed = splitAggregateName(name);
  if (parsedNames.size >= 4096) parsedNames.clear();
  parsedNames.set(name, parsed ?? null);
  return parsed;
}

function splitAggregateName(name: string): ParsedAggregateName | undefined {
  const combinators: Combinator[] = [];
  let base = name;
  for (;;) {
    base = normalizeAggregateFunctionAlias(base);
    const definition = definitionMap().get(base);
    if (definition !== undefined) return { base, combinators, definition };
    const builtIn = builtInAggregateName(base);
    if (builtIn !== undefined) return { base: builtIn, combinators };
    const combinator = combinatorSuffix(base);
    if (combinator === undefined || combinator.name.length === base.length) return undefined;
    combinators.push(combinator);
    base = base.slice(0, -combinator.name.length);
  }
}

/** The older functions support these combinators only through this registry. */
const EXTENDED_COMBINATORS = new Set(['Resample', 'ArgMin', 'ArgMax', 'Tuple']);

/** Finds an aggregate that this registry handles: a registered function, or an older one below a newer combinator. */
export function registeredAggregate(name: string): ParsedAggregateName | undefined {
  const parsed = parseAggregateName(name);
  return parsed === undefined || parsed.definition === undefined &&
    !parsed.combinators.some((combinator) => EXTENDED_COMBINATORS.has(combinator.name)) ? undefined : parsed;
}

/** Whether the letter case of a name fits: combinators are case-sensitive, and so are most functions. */
export function isExactAggregateName(parsed: ParsedAggregateName, written: string): boolean {
  let suffix = '';
  for (const combinator of parsed.combinators) suffix = combinator.name + suffix;
  if (!written.endsWith(suffix)) return false;
  const base = suffix === '' ? written : written.slice(0, -suffix.length);
  const definition = parsed.definition;
  // An alias has its own spelling rules, which the function catalog knows.
  return definition === undefined || definition.caseInsensitive === true || base === definition.name ||
    base.toLowerCase() !== definition.name.toLowerCase();
}

const RESPECT_NULLS: Readonly<Record<string, string>> = { any: 'any_respect_nulls', anylast: 'anylast_respect_nulls' };
const IGNORE_NULLS: Readonly<Record<string, string>> = { any_respect_nulls: 'any', anylast_respect_nulls: 'anylast' };
const WINDOW_FUNCTION = /^(?:row_number|(?:dense|percent)?_?rank|cume_dist|ntile|nth_value|(?:lag|lead)(?:inframe)?)$/;

/** Selects the function for `f(x) IGNORE NULLS` and `f(x) RESPECT NULLS`. `name` is in lower case. */
export function nullsModifierTarget(name: string, modifier: 'IGNORE' | 'RESPECT', written: string): string {
  const parsed = parseAggregateName(name);
  if (parsed === undefined && !WINDOW_FUNCTION.test(name)) {
    throw new ClickHouseError('SYNTAX_ERROR', `Function with name \`${written}\` cannot use ${modifier} NULLS`);
  }
  const target = parsed === undefined ? undefined : (modifier === 'RESPECT' ? RESPECT_NULLS : IGNORE_NULLS)[parsed.base];
  if (target !== undefined) return target + parsed!.combinators.map((combinator) => combinator.suffix).reverse().join('');
  if (modifier === 'RESPECT') throw new ClickHouseError('NOT_IMPLEMENTED', `Function ${written} does not support RESPECT NULLS`);
  return name;
}

/** Moves `OrNull` before the combinators that would hide an empty input from it, like ClickHouse's query rewriting does. */
export function rewriteOrNull(parsed: ParsedAggregateName): ParsedAggregateName {
  const [first, second, ...rest] = parsed.combinators;
  if (first?.name !== 'OrNull' || second === undefined || !['If', 'State', 'Merge'].includes(second.name) ||
      properties(parsed).onlyNull === 'zero') return parsed;
  return second.name === 'State' && rest[0]?.name === 'Merge'
    ? { ...parsed, combinators: [second, rest[0], first, ...rest.slice(1)] }
    : { ...parsed, combinators: [second, first, ...rest] };
}

function properties(parsed: ParsedAggregateName): AggregateProperties {
  return parsed.definition ?? builtInProperties(parsed.base);
}

/** Resolves a function with its combinators for the given argument types. */
export function resolveAggregate(
  parsed: ParsedAggregateName, types: readonly DataType[], parameters: readonly AggregateFunctionParameter[],
): AggregateInstance {
  parsed.combinators.forEach((combinator, index) => {
    if (combinator.nesting !== true && parsed.combinators[index + 1]?.name === combinator.name) {
      throw new ClickHouseError('ILLEGAL_AGGREGATION', `Nested identical combinator '${combinator.name}' is not supported`);
    }
  });
  return resolveWithNulls(parsed, 0, types, parameters);
}

/** ClickHouse removes LowCardinality from the arguments, also inside of arrays, tuples and maps. */
export function withoutLowCardinality(type: DataType): DataType {
  if (!type.includes('LowCardinality(') || type.startsWith('AggregateFunction(')) return type;
  if (isLowCardinalityDataType(type)) return lowCardinalityElementDataType(type) as DataType;
  if (isArrayDataType(type)) return `Array(${withoutLowCardinality(arrayElementDataType(type))})`;
  if (isMapDataType(type)) return `Map(${mapKeyValueDataTypes(type).map(withoutLowCardinality).join(', ')})` as DataType;
  if (!isTupleDataType(type)) return type;
  return tupleDataType(tupleFields(type).map((field) => ({ ...field, type: withoutLowCardinality(field.type) })));
}

function resolveWithNulls(
  parsed: ParsedAggregateName, depth: number, declared: readonly DataType[], parameters: readonly AggregateFunctionParameter[],
): AggregateInstance {
  const types = declared.map(withoutLowCardinality);
  const own = properties(parsed);
  // The older functions handle NULL themselves.
  if (own.nulls === 'keep' || own.windowOnly === true || !types.some(isNullable) ||
      depth === parsed.combinators.length && parsed.definition === undefined) return resolvePlain(parsed, depth, types, parameters);
  const nested = resolvePlain(parsed, depth, types.map((type) => type === NULL_ONLY ? type : nonNullable(type)), parameters);
  return applyNullRules(nested, types);
}

function resolvePlain(
  parsed: ParsedAggregateName, depth: number, types: readonly DataType[], parameters: readonly AggregateFunctionParameter[],
): AggregateInstance {
  const combinator = parsed.combinators[depth];
  if (combinator !== undefined) {
    return applyCombinator(combinator, types, parameters, (nestedTypes, nestedParameters) =>
      resolveWithNulls(parsed, depth + 1, nestedTypes, nestedParameters), () => displayName(parsed, depth));
  }
  const { definition } = parsed;
  if (definition?.windowOnly === true && parsed.combinators.some(({ name }) => name.endsWith('State') || name === 'Merge')) {
    throw windowOnlyError(definition.name, ', so its state cannot be used as a data type');
  }
  if (definition === undefined) return resolveBuiltInAggregate(parsed.base, types, parameters, parsed.version);
  // A NULL literal has no type to check. The NULL rules replace the function, so any implementation works here.
  if (definition.nulls !== 'keep' && types.includes(NULL_ONLY)) return nullLiteralPlaceholder(definition, types, parameters);
  const implementation = definition.resolve({ name: definition.name, types, parameters });
  return { ...implementation, name: implementation.stateName ?? definition.name, types, parameters, definition };
}

export function windowOnlyError(name: string, consequence = ''): ClickHouseError {
  return new ClickHouseError('BAD_ARGUMENTS',
    `The function '${name}' can only be used as a window function, not as an aggregate function${consequence}`);
}

/** The name of a function with the combinators from `depth` inwards. */
function displayName(parsed: ParsedAggregateName, depth: number): string {
  let suffix = '';
  for (let index = depth; index < parsed.combinators.length; index += 1) suffix = parsed.combinators[index]!.name + suffix;
  return (parsed.definition?.name ?? builtInAggregateDisplayName(parsed.base)) + suffix;
}

function nullLiteralPlaceholder(
  definition: AggregateDefinition, types: readonly DataType[], parameters: readonly AggregateFunctionParameter[],
): AggregateInstance {
  return {
    name: definition.name, types, parameters, definition, resultType: NULL_ONLY,
    create: () => undefined, add: () => undefined, merge: () => undefined, write: () => undefined, read: () => undefined,
    finalize: () => null,
  };
}

const stateInfos = new Map<string, AggregateFunctionInfo & { readonly instance: AggregateInstance } | null>();

/** Parses an `AggregateFunction(...)` type of this registry. Returns null when such a type is invalid. */
export function registeredStateInfo(type: string): AggregateFunctionInfo & { readonly instance: AggregateInstance } | null | undefined {
  const cached = stateInfos.get(type);
  if (cached !== undefined) return cached;
  const start = /^AggregateFunction\(\s*(?:([01])\s*,\s*)?(\w+)/.exec(type);
  if (start === null || !type.endsWith(')')) return undefined;
  const parsed = registeredAggregate(start[2]!);
  if (parsed === undefined) return undefined;
  const info = parseStateType(type, parsed, start[2]!, start[1] === '1' ? 1 : 0);
  if (stateInfos.size >= 4096) stateInfos.clear();
  stateInfos.set(type, info);
  return info;
}

function parseStateType(
  type: string, parsed: ParsedAggregateName, written: string, version: 0 | 1,
): AggregateFunctionInfo & { readonly instance: AggregateInstance } | null {
  const parts = splitTypeArguments(type.slice('AggregateFunction('.length, -1));
  if (/^[01]$/.test(parts?.[0] ?? '')) parts!.shift();
  const list = /^\w+\s*(?:\(([\s\S]*)\))?$/.exec(parts?.shift() ?? '');
  const parameters = list === null ? undefined : list[1] === undefined ? [] : parseAggregateParameterList(list[1]);
  if (parts === undefined || parameters === undefined || !isExactAggregateName(parsed, written)) return null;
  let instance: AggregateInstance;
  try {
    instance = resolveAggregate({ ...parsed, version }, parts as DataType[], parameters);
  } catch {
    return null;
  }
  return { functionName: instance.name.toLowerCase(), argumentTypes: instance.types, instance,
    ...(instance.version === undefined ? {} : { version: instance.version }), ...(parameters.length === 0 ? {} : { parameters }) };
}

/** Builds the state type of a call, or undefined when the older code handles the function. */
export function registeredStateType(
  name: string, types: readonly DataType[], parameters: readonly AggregateFunctionParameter[] | undefined, version?: 0 | 1,
): DataType | undefined {
  const parsed = registeredAggregate(name);
  return parsed === undefined ? undefined
    : stateTypeOf(resolveAggregate(version === undefined ? parsed : { ...parsed, version }, types, parameters ?? []));
}
