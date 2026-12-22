import {
  baseDataType,
  isLowCardinalityDataType,
  isNullableDataType,
  isNullableValueType,
  lowCardinalityElementDataType,
  validateIdentifier,
  type ColumnDefinition,
  type DataType,
  type DictionaryDefinition,
  type DictionaryLayout,
  type TableEngine,
} from './types.js';
import { decimalTypeInfo } from './decimal.js';

const layouts = new Set<DictionaryLayout>([
  'HASHED', 'HASHED_ARRAY', 'FLAT', 'COMPLEX_KEY_HASHED', 'COMPLEX_KEY_HASHED_ARRAY',
  'RANGE_HASHED', 'COMPLEX_KEY_RANGE_HASHED',
]);

export function isRangeDictionary(layout: DictionaryDefinition['layout']): boolean {
  return layout === 'RANGE_HASHED' || layout === 'COMPLEX_KEY_RANGE_HASHED';
}

export function isComplexDictionary(layout: DictionaryDefinition['layout']): boolean {
  return layout === 'COMPLEX_KEY_HASHED' || layout === 'COMPLEX_KEY_HASHED_ARRAY' ||
    layout === 'COMPLEX_KEY_RANGE_HASHED';
}

export function dictionaryRangeScalarType(type: DataType): DataType {
  const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
  return isNullableDataType(scalar) ? scalar.slice(9, -1) as DataType : scalar;
}

export function isDictionaryRangeType(type: DataType): boolean {
  const base = baseDataType(type);
  const decimal = decimalTypeInfo(type);
  return /^U?Int(?:8|16|32|64|128|256)$/.test(base) ||
    ['Float32', 'Float64', 'BFloat16', 'Date', 'Date32', 'DateTime', 'DateTime64', 'Enum8', 'Enum16'].includes(base) ||
    decimal !== undefined && decimal.width <= 256;
}

export function isDictionaryAttributeType(type: DataType): boolean {
  if (isLowCardinalityDataType(type)) return false;
  const scalar = dictionaryRangeScalarType(type);
  if (scalar.startsWith('Array(')) return true;
  const base = baseDataType(scalar);
  return /^U?Int(?:8|16|32|64|128|256|512)$/.test(base) ||
    ['Bool', 'Float32', 'Float64', 'BFloat16', 'Date', 'Date32', 'DateTime', 'DateTime64', 'String',
      'UUID', 'IPv4', 'IPv6', 'Array', 'Map', 'JSON'].includes(base) || decimalTypeInfo(scalar) !== undefined;
}

export function validateDictionaryDefinition(
  engine: TableEngine, value: unknown, columns: readonly ColumnDefinition[],
): DictionaryDefinition | undefined {
  if (engine !== 'Dictionary') {
    if (value !== undefined) throw new Error('Dictionary settings require the Dictionary engine');
    return undefined;
  }
  if (typeof value !== 'object' || value === null) throw new Error('Dictionary definition is required');
  const definition = value as Partial<DictionaryDefinition>;
  if (!Array.isArray(definition.keys) || definition.keys.length === 0 ||
      typeof definition.definer !== 'string' || typeof definition.layout !== 'string' ||
      !layouts.has(definition.layout) || typeof definition.source !== 'object' || definition.source === null ||
      typeof definition.lifetime !== 'object' || definition.lifetime === null) {
    throw new Error('Invalid dictionary definition');
  }
  const keys = definition.keys.map((key) => validateIdentifier(key));
  const byName = new Map(columns.map((column) => [column.name, column]));
  if (new Set(keys).size !== keys.length || keys.some((key) => !byName.has(key))) {
    throw new Error('Dictionary keys must be distinct attributes');
  }
  if (columns.some((column) => column.defaultKind !== undefined && column.defaultKind !== 'DEFAULT')) {
    throw new Error('Dictionary attributes support DEFAULT expressions');
  }
  const { table, database, query, resolvedDatabase } = definition.source;
  if ((typeof table === 'string') === (typeof query === 'string') ||
      table !== undefined && typeof table !== 'string' || query !== undefined && (typeof query !== 'string' || query.trim() === '') ||
      database !== undefined && typeof database !== 'string' || typeof resolvedDatabase !== 'string') {
    throw new Error('Invalid ClickHouse dictionary source');
  }
  const source = {
    ...(table === undefined ? {} : { table: validateIdentifier(table) }),
    ...(database === undefined ? {} : { database: validateIdentifier(database) }),
    ...(query === undefined ? {} : { query }),
    resolvedDatabase: validateIdentifier(resolvedDatabase),
  };
  const { min, max } = definition.lifetime;
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || max < min) {
    throw new Error('Invalid dictionary lifetime');
  }
  let layout = definition.layout;
  const simpleKey = keys.length === 1 && !isNullableValueType(byName.get(keys[0]!)!.type) &&
    /^U?Int(?:8|16|32|64|128|256|512)$/.test(baseDataType(byName.get(keys[0]!)!.type));
  if (!simpleKey && layout === 'HASHED') layout = 'COMPLEX_KEY_HASHED';
  if (!simpleKey && layout === 'HASHED_ARRAY') layout = 'COMPLEX_KEY_HASHED_ARRAY';
  if (!simpleKey && layout === 'RANGE_HASHED') layout = 'COMPLEX_KEY_RANGE_HASHED';
  const range = definition.range;
  if (isRangeDictionary(layout) !== (range !== undefined)) {
    throw new Error('Range dictionaries require RANGE(MIN attribute MAX attribute)');
  }
  if (range !== undefined) {
    const min = byName.get(range.min);
    const max = byName.get(range.max);
    if (!min || !max || range.min === range.max || keys.includes(range.min) || keys.includes(range.max) ||
        dictionaryRangeScalarType(min.type) !== dictionaryRangeScalarType(max.type) || !isDictionaryRangeType(min.type)) {
      throw new Error('Dictionary range bounds must be distinct attributes of the same numeric or date type');
    }
  }
  const parameters = definition.layoutParameters;
  if (parameters !== undefined && (typeof parameters !== 'object' || parameters === null ||
      Object.entries(parameters).some(([key, value]) => layout === 'FLAT'
        ? !['INITIAL_ARRAY_SIZE', 'MAX_ARRAY_SIZE'].includes(key) || typeof value !== 'number' ||
          !Number.isSafeInteger(value) || value < 1
        : !isRangeDictionary(layout) || (key === 'RANGE_LOOKUP_STRATEGY' ? typeof value !== 'string' :
          key !== 'CONVERT_NULL_RANGE_BOUND_TO_OPEN' || value !== 0 && value !== 1)))) {
    throw new Error('Invalid dictionary layout parameters');
  }
  const hierarchical = definition.hierarchical;
  if (hierarchical !== undefined) {
    const attribute = byName.get(hierarchical);
    if (!attribute || range !== undefined || keys.includes(hierarchical) || keys.length !== 1 ||
        layout === 'COMPLEX_KEY_HASHED' || layout === 'COMPLEX_KEY_HASHED_ARRAY' ||
        baseDataType(attribute.type) !== 'UInt64') {
      throw new Error('A hierarchical dictionary requires a simple key and a UInt64 parent attribute');
    }
  }
  const injective = definition.injective;
  if (injective !== undefined && (!Array.isArray(injective) ||
      new Set(injective).size !== injective.length || injective.some((name) => !byName.has(name)))) {
    throw new Error('Invalid injective dictionary attributes');
  }
  return {
    keys, source, layout, lifetime: { min, max }, definer: validateIdentifier(definition.definer),
    ...(parameters === undefined ? {} : { layoutParameters: { ...parameters } }),
    ...(range === undefined ? {} : { range: { ...range } }),
    ...(hierarchical === undefined ? {} : { hierarchical }),
    ...(injective === undefined || injective.length === 0 ? {} : { injective: [...injective] }),
  };
}
