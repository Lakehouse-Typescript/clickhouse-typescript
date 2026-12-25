import { ClickHouseError } from '../../error-definitions.js';
import {
  arrayElementDataType, isArrayDataType, isDataType, isJsonDataType, isMapDataType, isNullableDataType, isTupleDataType, isVariantDataType,
  mapKeyValueDataTypes, tupleFields, type ArrayDataType, type DataType, type MapDataType,
} from '../types.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import type { StateReader, StateWriter } from './stream.js';
import { defaultValueOf, illegalArgument, wrongArgumentCount } from './support.js';

type FormatRows = (format: string, types: readonly DataType[], columns: readonly (readonly unknown[])[]) => Uint8Array | string;

let formatRows: FormatRows | undefined;

/** The output formats belong to the protocol layer, so it provides them here. */
export function provideRowFormatter(format: FormatRows): void {
  formatRows = format;
}

function unsupported(type: DataType): boolean {
  return type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type);
}

/**
 * Writes a column in the Native format, where the parts of nested values are separate columns. Data files hold the sizes of
 * arrays instead of their offsets.
 */
export function writeColumn(out: StateWriter, type: DataType, values: readonly unknown[], arrays: 'offsets' | 'sizes' = 'offsets'): void {
  if (unsupported(type)) throw new ClickHouseError('NOT_IMPLEMENTED', `States with a column of type ${type} are not supported`);
  if (isNullableDataType(type)) {
    const nested = type.slice(9, -1) as DataType;
    const fallback = defaultValueOf(nested);
    for (const value of values) out.bool(value === null);
    writeColumn(out, nested, values.map((value) => value ?? fallback), arrays);
  } else if (isArrayDataType(type) || isMapDataType(type)) {
    const rows = values as readonly (readonly unknown[])[];
    let offset = 0;
    for (const row of rows) out.u64(arrays === 'sizes' ? row.length : offset += row.length);
    writeColumn(out, elementType(type), rows.flat(), arrays);
  } else if (isTupleDataType(type)) {
    tupleFields(type).forEach((field, index) => {
      writeColumn(out, field.type, values.map((value) => (value as readonly unknown[])[index]), arrays);
    });
  } else if (type === 'Nothing') out.raw(Buffer.alloc(values.length, '0'));
  else for (const value of values) out.value(type, value);
}

export function readColumn(input: StateReader, type: DataType, rows: number): unknown[] {
  if (unsupported(type)) throw new ClickHouseError('NOT_IMPLEMENTED', `States with a column of type ${type} are not supported`);
  if (isNullableDataType(type)) {
    const nulls = Array.from({ length: rows }, () => input.bool());
    return readColumn(input, type.slice(9, -1) as DataType, rows).map((value, index) => nulls[index] ? null : value);
  }
  if (isArrayDataType(type) || isMapDataType(type)) {
    const offsets = Array.from({ length: rows }, () => input.size64());
    const values = readColumn(input, elementType(type), offsets.at(-1) ?? 0);
    return offsets.map((end, index) => values.slice(offsets[index - 1] ?? 0, end));
  }
  if (isTupleDataType(type)) {
    const columns = tupleFields(type).map((field) => readColumn(input, field.type, rows));
    return Array.from({ length: rows }, (_, row) => columns.map((column) => column[row]));
  }
  if (type === 'Nothing') {
    input.raw(rows);
    return new Array<null>(rows).fill(null);
  }
  return Array.from({ length: rows }, () => input.value(type));
}

function elementType(type: ArrayDataType | MapDataType): DataType {
  return isMapDataType(type) ? `Tuple(${mapKeyValueDataTypes(type).join(', ')})` as DataType : arrayElementDataType(type);
}

const groupFormat: AggregateDefinition = {
  name: 'groupFormat',
  resolve: (call): AggregateImplementation<unknown[][]> => {
    if (call.parameters.length !== 1) {
      throw wrongArgumentCount(`Aggregate function ${call.name} requires exactly one parameter: format name`);
    }
    const [format] = call.parameters;
    if (typeof format !== 'string') {
      throw illegalArgument(`First parameter for aggregate function ${call.name} should be a string format name`);
    }
    const types = call.types.filter(isDataType);
    const count = types.length;
    return {
      resultType: 'String',
      create: () => types.map(() => []),
      add: (state, values) => { for (let index = 0; index < count; index += 1) state[index]!.push(values[index]); },
      merge: (state, other) => state.forEach((column, index) => { for (const value of other[index]!) column.push(value); }),
      write: (state, out) => {
        out.varuint(count);
        out.varuint(state[0]!.length);
        if (state[0]!.length > 0) types.forEach((type, index) => writeColumn(out, type, state[index]!));
      },
      read: (input) => {
        if (input.size() !== count) {
          throw new ClickHouseError('INCORRECT_DATA', `Unexpected number of columns in the state of ${call.name}`);
        }
        const rows = input.size();
        return types.map((type) => rows === 0 ? [] : readColumn(input, type, rows));
      },
      finalize: (state) => {
        if (formatRows === undefined) throw new ClickHouseError('NOT_IMPLEMENTED', 'Output formats are not available');
        return formatRows(format, types, state);
      },
    };
  },
};

export const groupFormatAggregates: readonly AggregateDefinition[] = [groupFormat];
