import { jsonInspectionFields } from '../../sql/json-functions.js';
import { parseJsonDataTypeOptions, type JsonObject } from '../json-data.js';
import { isDynamicValue, isJsonDataType, type DataType } from '../types.js';
import { nodeMapOrder } from './node-map-order.js';
import type { AggregateCall, AggregateDefinition, AggregateImplementation } from './registry.js';
import type { StateReader } from './stream.js';
import { illegalArgument, requireNoParameters, wrongArgumentCount } from './support.js';

const compareText = (left: string, right: string): number => Buffer.compare(Buffer.from(left), Buffer.from(right));
const sorted = (values: Iterable<string>): string[] => [...values].sort(compareText);

/** The names in the order of their insertion, which decides the order of a hash table with nodes. */
interface Names {
  names: Map<string, Set<string>>;
  /** Set while the names come from rows only. ClickHouse then inserts them column by column. */
  rows: boolean;
}

type InsertionOrder = (names: Iterable<string>) => readonly string[];

const hashOrder = (names: Iterable<string>): readonly string[] => nodeMapOrder([...names], 'String', (name) => name);

function addName(state: Names, name: string, type?: string): void {
  let types = state.names.get(name);
  if (types === undefined) state.names.set(name, types = new Set());
  if (type !== undefined) types.add(type);
}

/** The functions share their states: a set of names, each with a set of types for `distinctJSONPathsAndTypes`. */
function nameStates(columnOrder: InsertionOrder, withTypes: boolean): Omit<AggregateImplementation<Names>, 'add' | 'resultType'> {
  const settle = (state: Names): void => {
    if (!state.rows) return;
    state.names = new Map(columnOrder(state.names.keys()).map((name) => [name, new Set(sorted(state.names.get(name)!))]));
    state.rows = false;
  };
  const readNames = (input: StateReader): string[] => Array.from({ length: input.size() }, () => input.string().toString());
  return {
    create: () => ({ names: new Map(), rows: true }),
    merge: (state, other) => {
      settle(state);
      settle(other);
      for (const name of hashOrder(other.names.keys())) {
        addName(state, name);
        for (const type of hashOrder(other.names.get(name)!)) addName(state, name, type);
      }
    },
    write: (state, out) => {
      settle(state);
      out.varuint(state.names.size);
      for (const name of hashOrder(state.names.keys())) {
        out.string(Buffer.from(name));
        if (!withTypes) continue;
        const types = state.names.get(name)!;
        out.varuint(types.size);
        for (const type of hashOrder(types)) out.string(Buffer.from(type));
      }
    },
    read: (input) => {
      const state: Names = { names: new Map(), rows: false };
      if (!withTypes) for (const name of readNames(input)) addName(state, name);
      else for (let left = input.size(); left > 0; left -= 1) state.names.set(input.string().toString(), new Set(readNames(input)));
      return state;
    },
    finalize: ({ names }) => withTypes ? sorted(names.keys()).map((name) => [name, sorted(names.get(name)!)]) : sorted(names.keys()),
  };
}

function requireArgument(call: AggregateCall, expected: string, accepts: (type: DataType) => boolean): DataType {
  requireNoParameters(call);
  if (call.types.length !== 1) {
    throw wrongArgumentCount(`Incorrect number of arguments for aggregate function ${call.name}. ` +
      `Expected single argument with type ${expected}, got ${call.types.length} arguments`);
  }
  const [type] = call.types as [DataType];
  if (!accepts(type)) {
    throw illegalArgument(`Illegal type ${type} of argument for aggregate function ${call.name}. Expected type ${expected}`);
  }
  return type;
}

const distinctDynamicTypes: AggregateDefinition = {
  name: 'distinctDynamicTypes',
  resolve: (call): AggregateImplementation<Names> => {
    requireArgument(call, 'Dynamic', (type) => type === 'Dynamic');
    return {
      ...nameStates(sorted, false),
      resultType: 'Array(String)',
      add: (state, [value]) => { if (isDynamicValue(value) && value.type !== 'Nothing') addName(state, value.type); },
    };
  },
};

function jsonDefinition(name: string, withTypes: boolean): AggregateDefinition {
  return {
    name,
    resolve: (call): AggregateImplementation<Names> => {
      const type = requireArgument(call, 'JSON', isJsonDataType);
      const typed = parseJsonDataTypeOptions(type)?.typedPaths.map(({ path }) => path) ?? [];
      const columnOrder: InsertionOrder = (names) => {
        const known = new Set(names);
        const first = typed.filter((path) => known.delete(path));
        return [...hashOrder(first), ...hashOrder(known)];
      };
      return {
        ...nameStates(columnOrder, withTypes),
        resultType: (withTypes ? 'Map(String, Array(String))' : 'Array(String)') as DataType,
        add: (state, [value]) => {
          for (const field of jsonInspectionFields(value as JsonObject, type, false)) {
            addName(state, field.path, withTypes ? field.type : undefined);
          }
        },
      };
    },
  };
}

export const distinctTypeAggregates: readonly AggregateDefinition[] = [
  distinctDynamicTypes, jsonDefinition('distinctJSONPaths', false), jsonDefinition('distinctJSONPathsAndTypes', true),
];
