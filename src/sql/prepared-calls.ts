import type { DataType } from '../storage/types.js';
import type { Expression } from './ast.js';
import { bitFunctionType, evaluateBitFunction, isBitFunction } from './bit-functions.js';
import { encodingFunctionType, evaluateEncodingFunction, isEncodingFunction } from './encoding-functions.js';
import { evaluateHashFunction, hashFunctionType, isHashFunction } from './hash-functions.js';
import { evaluateIpFunction, ipFunctionType, isIpFunction } from './ip-functions.js';
import { evaluateReinterpretation, isReinterpretFunction, reinterpretFunctionType } from './reinterpret-functions.js';
import {
  evaluateStringCapitalizationFunction, isStringCapitalizationFunction, stringCapitalizationFunctionType,
} from './string-capitalization-functions.js';
import { evaluateStringCompareFunction, isStringCompareFunction, stringCompareFunctionType } from './string-compare-functions.js';
import { evaluateStringConcat, isStringConcatFunction, stringConcatMode } from './string-concat-functions.js';
import { evaluateStringCountingFunction, isStringCountingFunction, stringCountingFunctionType } from './string-count-functions.js';
import { evaluateStringDistanceFunction, isStringDistanceFunction, stringDistanceFunctionType } from './string-distance-functions.js';
import { evaluateStringFormat, isStringFormatFunction, stringFormatFunctionType } from './string-format-functions.js';
import { evaluateStringOverlayFunction, isStringOverlayFunction, stringOverlayFunctionType } from './string-overlay-functions.js';
import { evaluateStringPaddingFunction, isStringPaddingFunction, stringPaddingFunctionType } from './string-padding-functions.js';
import { evaluateStringPatternFunction, isStringPatternFunction, stringPatternFunctionType } from './string-pattern-functions.js';
import { evaluateStringPrintf, stringPrintfFunctionType } from './string-printf-functions.js';
import { evaluateStringRepeatFunction, isStringRepeatFunction, stringRepeatFunctionType } from './string-repeat-functions.js';
import { evaluateStringShingleHash, isStringShingleHash, stringShingleHashType } from './string-shingle-hash.js';
import { evaluateStringSlicingFunction, isStringSlicingFunction, stringSlicingFunctionType } from './string-slicing-functions.js';
import {
  evaluateStringTranslateFunction, isStringTranslateFunction, stringTranslateFunctionType,
} from './string-translate-functions.js';
import {
  evaluateStringValidityFunction, isStringValidityFunction, stringValidityFunctionType,
} from './string-validity-functions.js';

/** A call whose types and constant arguments were checked, as a function of the values of its arguments. */
export type PreparedCall = (values: readonly unknown[], row: object) => unknown;

/** One call in a query, with what the function families need from the interpreter to check it. */
export interface CallSite {
  readonly name: string;
  readonly args: readonly Expression[];
  /** Undefined: the type of the argument is not known. */
  readonly types: readonly (DataType | undefined)[];
  readonly sourceType: DataType | undefined;
  readonly constants: readonly boolean[];
  readonly hasParameters: boolean;
  isConstant(argument: Expression): boolean;
  /** The value of a constant argument. */
  constant(argument: Expression): unknown;
  isEnabled(setting: string): boolean;
  text(value: unknown, type: DataType): Buffer;
  /** The text that toString gives, which some settings change. */
  convertedText(value: unknown, type: DataType): Buffer;
  /** The type that is hashed, and the bytes of the intervals in a value. */
  readonly hashedTypes: readonly (DataType | undefined)[];
  intervalBytes(value: unknown, type: DataType | undefined): unknown;
  concatType(): DataType | undefined;
}

interface CallFamily {
  handles(name: string): boolean;
  /** Type inference and row preparation use the same argument checks. */
  result(call: CallSite): DataType | undefined;
  /** Undefined: another function calculates this call. */
  prepare(call: CallSite, result: DataType | undefined): PreparedCall | undefined;
}

function knownTypes({ name, types }: CallSite): readonly DataType[] {
  if (types.includes(undefined)) throw new Error(`${name} cannot infer its argument types`);
  return types as readonly DataType[];
}

function isNullLiteral(argument: Expression | undefined): boolean {
  return argument?.kind === 'literal' && argument.value === null;
}

const FAMILIES: readonly CallFamily[] = [
  {
    handles: isBitFunction,
    result: (call) => bitFunctionType(call.name, call.types, call.hasParameters),
    prepare(call, result) {
      const types = knownTypes(call);
      if (result === undefined) throw new Error(`${call.name} cannot infer its argument types`);
      return (values) => evaluateBitFunction(call.name, values, types, result);
    },
  },
  {
    handles: isIpFunction,
    result(call) {
      if (call.name === 'cutipv6' && call.args.slice(1).some((argument) => !call.isConstant(argument))) {
        throw new Error('cutIPv6 tail lengths must be constant');
      }
      return ipFunctionType(call.name, call.types, call.hasParameters);
    },
    prepare(call) {
      const types = knownTypes(call);
      return (values) => evaluateIpFunction(call.name, values, types);
    },
  },
  {
    handles: isStringPatternFunction,
    result: (call) => stringPatternFunctionType(call.name, call.types, call.hasParameters),
    prepare(call) {
      const { name, args } = call;
      const constant = name === 'extract' || name === 'extractall' ? 1 : name === 'splitbyregexp' ? 0 : undefined;
      if (constant !== undefined && !call.isConstant(args[constant]!)) {
        throw new Error(`${name} requires a constant regular expression`);
      }
      if (name === 'splitbyregexp' && args[2] !== undefined && !call.isConstant(args[2])) {
        throw new Error(`${name} requires a constant maximum`);
      }
      const includeRemainder = call.isEnabled('splitby_max_substrings_includes_remaining_string');
      return (values) => evaluateStringPatternFunction(name, values, includeRemainder);
    },
  },
  {
    handles: isStringSlicingFunction,
    result: (call) => stringSlicingFunctionType(call.name, call.types, call.constants, call.hasParameters),
    prepare(call) {
      const constants = call.constants;
      const types = knownTypes(call);
      return (values) => evaluateStringSlicingFunction(call.name, values, types, constants);
    },
  },
  {
    handles: isStringPaddingFunction,
    result: (call) => stringPaddingFunctionType(call.name, call.types, call.constants, call.hasParameters),
    prepare(call) {
      knownTypes(call);
      return (values) => evaluateStringPaddingFunction(call.name, values);
    },
  },
  {
    handles: isStringTranslateFunction,
    result: (call) => stringTranslateFunctionType(call.name, call.types, call.constants, call.hasParameters),
    prepare(call) {
      const types = knownTypes(call);
      return (values) => evaluateStringTranslateFunction(call.name, values, types);
    },
  },
  {
    handles: isStringOverlayFunction,
    result: (call) => stringOverlayFunctionType(call.name, call.types, call.constants, call.hasParameters),
    prepare(call) {
      knownTypes(call);
      return (values) => evaluateStringOverlayFunction(call.name, values);
    },
  },
  {
    handles: isStringRepeatFunction,
    result: (call) => stringRepeatFunctionType(call.name, call.types, call.constants, call.hasParameters),
    prepare(call) {
      const types = knownTypes(call);
      return (values) => evaluateStringRepeatFunction(call.name, values, types);
    },
  },
  {
    handles: isStringCompareFunction,
    result: (call) => stringCompareFunctionType(call.name, call.types, call.constants, call.hasParameters),
    prepare(call) {
      return evaluateStringCompareFunction;
    },
  },
  {
    handles: isStringCapitalizationFunction,
    result: (call) => stringCapitalizationFunctionType(call.name, call.types, call.hasParameters),
    prepare(call) {
      const [type] = knownTypes(call);
      return (values) => evaluateStringCapitalizationFunction(call.name, values[0], type!);
    },
  },
  {
    handles: isStringConcatFunction,
    result: (call) => call.concatType(),
    prepare(call) {
      if (stringConcatMode(call.name, call.types) !== 'text' && !call.types.includes('Nullable(Nothing)')) return undefined;
      const types = knownTypes(call);
      const constants = call.constants;
      // One argument is only converted.
      const text = types.length === 1 ? call.convertedText : call.text;
      return (values) => evaluateStringConcat(call.name, values, types, constants, text);
    },
  },
  {
    handles: isStringFormatFunction,
    result: (call) => stringFormatFunctionType(call.types, call.constants, call.hasParameters),
    prepare(call) {
      const types = knownTypes(call);
      return (values) => evaluateStringFormat(values, types, call.text);
    },
  },
  {
    handles: (name) => name === 'printf',
    result: (call) => stringPrintfFunctionType(call.types, call.constants, call.hasParameters),
    prepare(call) {
      const types = knownTypes(call);
      return (values) => evaluateStringPrintf(values, types);
    },
  },
  {
    handles: isStringValidityFunction,
    result: (call) => stringValidityFunctionType(call.name, call.types, call.hasParameters),
    prepare(call) {
      const [type] = knownTypes(call);
      return (values) => evaluateStringValidityFunction(call.name, values[0], type!);
    },
  },
  {
    handles: isStringCountingFunction,
    result: (call) => stringCountingFunctionType(call.name, call.types, call.constants, call.hasParameters),
    prepare(call) {
      const types = knownTypes(call);
      const stopAtEmptyMatch = call.isEnabled('count_matches_stop_at_empty_match');
      return (values) => evaluateStringCountingFunction(call.name, values, types, stopAtEmptyMatch);
    },
  },
  {
    handles: isStringDistanceFunction,
    result: (call) => stringDistanceFunctionType(call.name, call.types, call.constants, call.hasParameters),
    prepare(call) {
      const constants = call.constants;
      return (values) => evaluateStringDistanceFunction(call.name, values, constants);
    },
  },
  {
    handles: isStringShingleHash,
    result(call) {
      const constants = call.constants;
      const options = call.args.map((argument, index) =>
        index === 0 || !constants[index] || call.types.includes('Nullable(Nothing)') ? undefined : call.constant(argument));
      return stringShingleHashType(call.name, call.types, constants, options, call.hasParameters);
    },
    prepare(call) {
      return (values) => evaluateStringShingleHash(call.name, values);
    },
  },
  {
    handles: isHashFunction,
    result: (call) => hashFunctionType(call.name, call.hashedTypes, call.constants, call.hasParameters),
    prepare(call) {
      const types = call.hashedTypes;
      if (!call.types.some((type) => type?.includes('Interval'))) return (values) => evaluateHashFunction(call.name, values, types);
      return (values) => evaluateHashFunction(call.name, values.map((value, index) =>
        call.intervalBytes(value, call.types[index])), types);
    },
  },
  {
    handles: isReinterpretFunction,
    result(call) {
      const [argument, target] = call.args;
      const source = call.sourceType;
      const name = target === undefined || !call.isConstant(target) ? undefined : call.constant(target);
      return reinterpretFunctionType(call.name, source, isNullLiteral(argument), call.args.length,
        typeof name === 'string' ? name : undefined, call.hasParameters);
    },
    prepare(call, result) {
      const type = call.types[0];
      return (values) => evaluateReinterpretation(values[0], type, result);
    },
  },
  {
    handles: isEncodingFunction,
    result: (call) => encodingFunctionType(call.name, call.sourceType, isNullLiteral(call.args[0]), call.args.length, call.hasParameters),
    prepare(call) {
      const type = call.types[0];
      return (values) => evaluateEncodingFunction(call.name, values[0], type);
    },
  },
];

const familyByName = new Map<string, CallFamily | null>();

function familyOf(name: string): CallFamily | undefined {
  let family = familyByName.get(name);
  if (family === undefined) {
    family = FAMILIES.find((item) => item.handles(name)) ?? null;
    if (familyByName.size < 10_000) familyByName.set(name, family);
  }
  return family ?? undefined;
}

export function isPreparedFunction(name: string): boolean {
  return familyOf(name) !== undefined;
}

export function preparedCallType(call: CallSite): DataType | undefined {
  return familyOf(call.name)?.result(call);
}

/**
 * Checks a call once and returns what calculates it for each row. Undefined for a function that no family here handles.
 * Throws the error of the call when its arguments are wrong.
 */
export function prepareCall(call: CallSite): PreparedCall | undefined {
  const family = familyOf(call.name);
  return family?.prepare(call, family.result(call));
}
