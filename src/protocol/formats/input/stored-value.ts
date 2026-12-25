import { type DataType, dateTime64PrecisionOf, exactNumericLiteral } from '../../../storage/types.js';
import { typeShape } from '../format-types.js';
import { scaledText } from './numbers.js';

export type ValueConverter = (value: unknown) => unknown;

/**
 * Converts decoded column values to INSERT values, where a bigint of a DateTime64 means seconds and not ticks.
 * The result is undefined for types whose values stay as they are.
 */
export function storedValueConverter(type: string): ValueConverter | undefined {
  const shape = typeShape(type);
  switch (shape.kind) {
    case 'nullable': {
      const inner = storedValueConverter(shape.inner);
      return inner === undefined ? undefined : (value) => value === null ? null : inner(value);
    }
    case 'array': {
      const element = storedValueConverter(shape.element);
      return element === undefined ? undefined : (value) => (value as readonly unknown[]).map(element);
    }
    case 'tuple': {
      const fields = shape.fields.map((field) => storedValueConverter(field.type));
      if (fields.every((field) => field === undefined)) return undefined;
      return (value) => (value as readonly unknown[]).map((item, index) => fields[index]?.(item) ?? item);
    }
    case 'map': {
      const key = storedValueConverter(shape.key);
      const item = storedValueConverter(shape.value);
      if (key === undefined && item === undefined) return undefined;
      return (value) => (value as readonly (readonly [unknown, unknown])[])
        .map(([left, right]) => [key === undefined ? left : key(left), item === undefined ? right : item(right)]);
    }
    case 'variant': return undefined;
    case 'scalar': {
      if (!shape.type.startsWith('DateTime64')) return undefined;
      const precision = dateTime64PrecisionOf(shape.type as DataType) ?? 3;
      return (value) => typeof value === 'bigint' ? exactNumericLiteral(scaledText(value, precision)) : value;
    }
  }
}
