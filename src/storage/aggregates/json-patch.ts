import { ClickHouseError } from '../../error-definitions.js';
import { decodeRowBinaryValue, encodeRowBinaryDynamicValue } from '../../protocol/row-binary.js';
import { jsonInspectionFields } from '../../sql/json-functions.js';
import { compareTypedAggregateValues } from '../aggregate-state.js';
import { decodeByteString } from '../byte-string.js';
import { decimalTypeInfo } from '../decimal.js';
import { enumCodeForValue } from '../enums.js';
import { isFixedStringDataType } from '../fixed-string.js';
import { parseJsonDataTypeOptions, type JsonObject } from '../json-data.js';
import {
  DynamicValue, isAggregateFunctionDataType, isArrayDataType, isDataType, isJsonDataType, isMapDataType, isTupleDataType, isVariantDataType,
  normalizeValue, type DataType,
} from '../types.js';
import type { ElementCodec } from './element-codec.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import { StateWriter } from './stream.js';
import { illegalArgument, integerLayout, isFloatType, requireNoParameters, wrongArgumentCount } from './support.js';

/** The last write of one path. */
interface Write {
  /** The value in the RowBinary format. Paths without a declared type have their type in front of it. */
  readonly bytes: Uint8Array;
  readonly key: unknown;
}

const parents = new Map<string, readonly string[]>();

/** The paths above a path: `a` and `a.b` for `a.b.c`. */
function parentsOf(path: string): readonly string[] {
  let known = parents.get(path);
  if (known === undefined) {
    const found: string[] = [];
    for (let dot = path.indexOf('.'); dot >= 0; dot = path.indexOf('.', dot + 1)) found.push(path.slice(0, dot));
    if (parents.size > 10_000) parents.clear();
    parents.set(path, known = found);
  }
  return known;
}

/** The writes by path, with the number of paths below each parent path. */
class Patches {
  readonly writes = new Map<string, Write>();
  private readonly below = new Map<string, number>();

  set(path: string, write: Write): void {
    if (!this.writes.has(path)) for (const parent of parentsOf(path)) this.below.set(parent, (this.below.get(parent) ?? 0) + 1);
    this.writes.set(path, write);
  }

  delete(path: string): void {
    if (!this.writes.delete(path)) return;
    for (const parent of parentsOf(path)) {
      const left = this.below.get(parent)! - 1;
      if (left === 0) this.below.delete(parent);
      else this.below.set(parent, left);
    }
  }

  /** The paths above and below a path. */
  relatives(path: string): string[] {
    const found = parentsOf(path).filter((parent) => this.writes.has(parent));
    if (this.below.has(path)) {
      const prefix = `${path}.`;
      for (const other of this.writes.keys()) if (other.startsWith(prefix)) found.push(other);
    }
    return found;
  }

  sortedPaths(): string[] {
    return [...this.writes.keys()].sort(compareText);
  }
}

const compareText = (left: string, right: string): number => Buffer.compare(Buffer.from(left), Buffer.from(right));

/** Numbers, dates and strings are stored as they are. ClickHouse writes the other sort keys with a type code. */
function sortKeyCodec(type: DataType): ElementCodec {
  const bits = integerLayout(type)?.bits;
  if (type === 'Bool') return { write: (out, value) => out.bool(Boolean(value)), read: (input) => input.bool() };
  if (type === 'String') return { write: (out, value) => out.value(type, value), read: (input) => decodeByteString(input.string()) };
  if (bits !== undefined || isFloatType(type) && type !== 'BFloat16' || decimalTypeInfo(type) !== undefined || type.startsWith('Date')) {
    return { write: (out, value) => out.value(type, value), read: (input) => input.value(type) };
  }
  const coded = (code: number, codec: ElementCodec): ElementCodec => ({
    write: (out, value) => { out.u8(code); codec.write(out, value); },
    read: (input) => {
      if (input.u8() !== code) throw new ClickHouseError('INCORRECT_DATA', `Unexpected type of a sort key for ${type}`);
      return codec.read(input);
    },
  });
  if (/^(?:Enum|Time|Interval)/.test(type)) {
    return coded(2, {
      write: (out, value) => {
        const number = type.startsWith('Enum') ? enumCodeForValue(type, value) : Number(value);
        out.varuint(number < 0 ? -2 * number - 1 : 2 * number);
      },
      read: (input) => {
        const number = Number(input.varuint());
        return number % 2 === 0 ? number / 2 : -(number + 1) / 2;
      },
    });
  }
  if (type === 'BFloat16') return coded(7, { write: (out, value) => out.f64(value as number), read: (input) => input.f64() });
  if (isFixedStringDataType(type)) {
    return coded(12, { write: (out, value) => out.value('String', value), read: (input) => decodeByteString(input.string()) });
  }
  const code = { IPv4: 16, IPv6: 17, UUID: 18 }[type as string];
  if (code === undefined) throw new ClickHouseError('NOT_IMPLEMENTED', `Sort keys of type ${type} are not supported`);
  return coded(code, { write: (out, value) => out.value(type, value), read: (input) => input.value(type) });
}

const mergedJsonPatch: AggregateDefinition = {
  name: 'mergedJSONPatch',
  resolve: (call): AggregateImplementation<Patches> => {
    const { name, types } = call;
    requireNoParameters(call);
    if (types.length !== 2) {
      throw wrongArgumentCount(`Incorrect number of arguments for aggregate function ${name}. ` +
        `Expected 2 arguments (JSON value and sort key), got ${types.length} arguments`);
    }
    const [type, keyType] = types as [DataType, DataType];
    if (!isJsonDataType(type)) {
      throw illegalArgument(`Illegal type ${type} of first argument for aggregate function ${name}. Expected type JSON`);
    }
    if (isArrayDataType(keyType) || isTupleDataType(keyType) || isMapDataType(keyType) || isVariantDataType(keyType) || keyType === 'Dynamic') {
      throw illegalArgument(`Illegal type ${keyType} of second argument for aggregate function ${name}. Composite and Variant/Dynamic ` +
        'sort key types are not supported. Use a scalar sort key (e.g. a numeric version or timestamp column)');
    }
    if (isAggregateFunctionDataType(keyType)) {
      throw illegalArgument(`Illegal type ${keyType} of second argument for aggregate function ${name}. Expected comparable type for sort key`);
    }
    const typed = new Map((parseJsonDataTypeOptions(type)?.typedPaths ?? []).flatMap(
      ({ path, type: hint }) => isDataType(hint) ? [[path, hint] as const] : []));
    const keys = sortKeyCodec(keyType);
    const newer = (left: Write, right: Write): boolean => compareTypedAggregateValues(keyType, left.key, right.key, -1) > 0;

    /** Applies the paths of one patch. The paths of a patch do not conflict with each other. */
    const apply = (state: Patches, patch: ReadonlyMap<string, Write>): void => {
      const accepted: [string, Write][] = [];
      const replaced: string[] = [];
      for (const [path, write] of patch) {
        const same = state.writes.get(path);
        if (same !== undefined && newer(same, write)) continue;
        const relatives = state.relatives(path);
        if (relatives.some((other) => newer(state.writes.get(other)!, write))) continue;
        for (const other of relatives) replaced.push(other);
        accepted.push([path, write]);
      }
      for (const path of replaced) state.delete(path);
      for (const [path, write] of accepted) state.set(path, write);
    };
    const typedBytes = (hint: DataType, value: unknown): Buffer => {
      const out = new StateWriter();
      out.value(hint, value);
      return out.finish();
    };
    return {
      resultType: type,
      create: () => new Patches(),
      add: (state, [value, key]) => {
        const patch = new Map<string, Write>();
        for (const field of jsonInspectionFields(value as JsonObject, type, true)) {
          const bytes = typed.has(field.path) ? typedBytes(field.type, field.value)
            : encodeRowBinaryDynamicValue(new DynamicValue(field.type, field.value));
          patch.set(field.path, { bytes, key });
        }
        apply(state, patch);
      },
      merge: (state, other) => apply(state, other.writes),
      write: (state, out) => {
        out.varuint(state.writes.size);
        for (const path of state.sortedPaths()) {
          const { bytes, key } = state.writes.get(path)!;
          out.string(Buffer.from(path));
          out.string(bytes);
          keys.write(out, key);
        }
      },
      read: (input) => {
        const state = new Patches();
        for (let left = input.size(); left > 0; left -= 1) {
          const path = input.string().toString();
          state.set(path, { bytes: input.string(), key: keys.read(input) });
        }
        return state;
      },
      finalize: (state) => {
        const out = new StateWriter();
        const paths = state.sortedPaths();
        out.varuint(paths.length);
        for (const path of paths) {
          out.string(Buffer.from(path));
          out.raw(state.writes.get(path)!.bytes);
        }
        return normalizeValue(type, decodeRowBinaryValue(type, out.finish()).value);
      },
    };
  },
};

export const jsonPatchAggregates: readonly AggregateDefinition[] = [mergedJsonPatch];
