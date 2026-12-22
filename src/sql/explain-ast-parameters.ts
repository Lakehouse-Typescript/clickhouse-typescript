import { formatAddressValue, isAddressDataType } from '../storage/address-types.js';
import { decimalTypeInfo, formatDecimalValue } from '../storage/decimal.js';
import {
  arrayElementDataType, baseDataType, dateTime64PrecisionOf, isArrayDataType, isLowCardinalityDataType,
  isMapDataType, isNullableDataType, isTupleDataType, lowCardinalityElementDataType, mapKeyValueDataTypes,
  tupleFields, type ColumnValue, type DataType,
} from '../storage/types.js';

export interface ExplainAstParameters {
  readonly values: ReadonlyMap<string, string>;
  readonly parse: (name: string, type: string, value: string) => { readonly type: DataType; readonly value: ColumnValue };
}

export function resolveExplainAstParameters(
  statements: unknown[], parameters: ExplainAstParameters, identifiersOnly = false,
): {
  readonly statements: unknown[]; readonly labels: ReadonlyMap<string, string>;
} {
  let prefix = '__explain_parameter_';
  const source = JSON.stringify(statements);
  while (source.includes(prefix) || [...parameters.values.values()].some((value) => value.includes(prefix))) prefix = '_' + prefix;
  const labels = new Map<string, string>();
  const visit = (value: unknown, parentType?: string, key?: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => visit(item));
    if (value === null || typeof value !== 'object') return value;
    const node = value as Record<string, unknown>;
    if (node.type === 'QueryParameter' && typeof node.name === 'string' && typeof node.param_type === 'string') {
      const input = parameters.values.get(node.name);
      if (input === undefined) throw new Error(`Substitution '${node.name}' is not set`);
      const alias = typeof node.alias === 'string' ? { alias: node.alias } : {};
      if (node.param_type === 'Identifier') {
        if (input.length === 0 || input.includes('\0')) throw new Error(`Invalid identifier for parameter '${node.name}'`);
        return parentType === 'TableIdentifier' && (key === 'name' || key === 'database')
          ? input : { type: 'Identifier', name: input, ...alias };
      }
      const parsed = parameters.parse(node.name, node.param_type, input);
      if (identifiersOnly) return node;
      if (node.param_type === 'String') return { type: 'Literal', value_type: 'String', value: parsed.value, ...alias };
      const marker = prefix + labels.size;
      labels.set(marker, literalLabel(parsed.type, parsed.value));
      return { type: 'Function', name: '_CAST', ...alias, arguments: [
        { type: 'Literal', value_type: 'String', value: marker },
        { type: 'Literal', value_type: 'String', value: node.param_type },
      ] };
    }
    return Object.fromEntries(Object.entries(node).map(([name, child]) => [name,
      visit(child, typeof node.type === 'string' ? node.type : undefined, name)]));
  };
  return { statements: visit(statements) as unknown[], labels };
}

function literalLabel(type: DataType, value: ColumnValue, nested = false): string {
  if (value === null) return 'NULL';
  if (isLowCardinalityDataType(type)) return literalLabel(lowCardinalityElementDataType(type), value, nested);
  if (isNullableDataType(type)) return literalLabel(type.slice(9, -1) as DataType, value, nested);
  if (isArrayDataType(type) && Array.isArray(value)) {
    const element = arrayElementDataType(type);
    return `Array_[${value.map((item) => literalLabel(element, item, true)).join(', ')}]`;
  }
  if (isTupleDataType(type) && Array.isArray(value)) {
    const fields = tupleFields(type);
    return `Tuple_(${value.map((item, index) => literalLabel(fields[index]!.type, item, true)).join(', ')})`;
  }
  if (isMapDataType(type) && Array.isArray(value)) {
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    return `Map_(${value.map((entry) => {
      if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Invalid map parameter');
      return `Tuple_(${literalLabel(keyType, entry[0]!, true)}, ${literalLabel(valueType, entry[1]!, true)})`;
    }).join(', ')})`;
  }
  const base = baseDataType(type);
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined && typeof value === 'bigint') {
    return `${decimal.typeName}_'${formatDecimalValue(value, decimal.scale)}'`;
  }
  if (base === 'DateTime64' && typeof value === 'bigint') {
    return `Decimal64_'${formatDecimalValue(value, dateTime64PrecisionOf(type) ?? 3)}'`;
  }
  if (isAddressDataType(base)) return `${base}_'${formatAddressValue(base, value)}'`;
  if (base === 'String' || type.startsWith('FixedString(')) return quote(String(value));
  if (base === 'Bool') return nested ? `UInt64_${value ? 1 : 0}` : value ? "'true'" : "'false'";
  if (base === 'Date32' || base === 'Enum8' || base === 'Enum16') return `Int64_${String(value)}`;
  if (base === 'Date' || base === 'DateTime') return `UInt64_${String(value)}`;
  if (/^Float(?:32|64)$/.test(base)) {
    const text = Object.is(value, -0) ? '-0' : String(value).replace('Infinity', 'inf').replace('NaN', 'nan').replace('e+', 'e');
    return `Float64_${text}`;
  }
  if (/^U?Int(?:8|16|32|64)$/.test(base)) return `${base.startsWith('U') ? 'UInt64' : 'Int64'}_${String(value)}`;
  if (/^U?Int(?:128|256)$/.test(base)) return `${base}_${String(value)}`;
  throw new Error(`Unsupported EXPLAIN AST parameter type ${type}`);
}

function quote(value: string): string {
  return "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\b', '\\b')
    .replaceAll('\t', '\\t').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\f', '\\f')
    .replaceAll('\0', '\\0') + "'";
}
