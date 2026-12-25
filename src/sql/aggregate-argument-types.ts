import { ClickHouseError } from '../error-definitions.js';
import type { DataType } from '../storage/types.js';

type Family = 'integer' | 'float' | 'bfloat' | 'decimal' | 'enum' | 'interval' | 'date' | 'date32' | 'time' | 'mixed' | 'other';

const SUM: readonly Family[] = ['integer', 'float', 'bfloat', 'decimal', 'enum', 'interval'];
const DEVIATION: readonly Family[] = ['integer', 'float', 'bfloat', 'decimal', 'enum'];
const QUANTILE: readonly Family[] = ['integer', 'float', 'decimal', 'date'];

const ACCEPTED = new Map<string, readonly Family[]>([
  ...['sum', 'sumkahan', 'sumwithoverflow'].map((name) => [name, SUM] as const),
  ['avg', ['integer', 'float', 'bfloat', 'decimal', 'interval', 'date', 'date32', 'time']],
  ...['stddevpop', 'stddevsamp', 'varpop', 'varsamp'].map((name) => [name, DEVIATION] as const),
  ...['quantile', 'median'].map((name) => [name, QUANTILE] as const),
  ...['groupbitand', 'groupbitor', 'groupbitxor'].map((name) => [name, ['integer']] as const),
  ['avgweighted', ['integer', 'float']],
  ...['min', 'max'].map((name) => [name,
    ['integer', 'float', 'bfloat', 'decimal', 'enum', 'interval', 'date', 'date32', 'time', 'other']] as const),
]);

function familyOf(type: string): Family {
  if (/^U?Int\d+$/.test(type) || type === 'Bool') return 'integer';
  if (type === 'Float32' || type === 'Float64') return 'float';
  if (type === 'BFloat16') return 'bfloat';
  if (type.startsWith('Decimal')) return 'decimal';
  if (type.startsWith('Enum')) return 'enum';
  if (type.startsWith('Interval')) return 'interval';
  if (type === 'Date' || /^DateTime(?:64)?(?:\(|$)/.test(type)) return 'date';
  if (type === 'Date32') return 'date32';
  if (/^Time(?:64)?(?:\(|$)/.test(type)) return 'time';
  if (type === 'Dynamic' || type.startsWith('Variant(')) return 'mixed';
  return 'other';
}

/** Removes the wrappers that an aggregate function looks through. */
function plainType(type: string): string {
  const simple = /^SimpleAggregateFunction\([^,]+, (.*)\)$/s.exec(type);
  if (simple !== null) return plainType(simple[1]!);
  for (const wrapper of ['LowCardinality(', 'Nullable(']) {
    if (type.startsWith(wrapper)) return plainType(type.slice(wrapper.length, -1));
  }
  return type;
}

/** Throws when an aggregate function does not work with the type of its first argument. */
export function checkAggregateArgumentType(name: string, type: DataType | undefined): void {
  if (type === undefined) return;
  const function_ = name.toLowerCase();
  const base = ACCEPTED.has(function_) || !function_.endsWith('if') ? function_ : function_.slice(0, -2);
  const accepted = ACCEPTED.get(base);
  const plain = plainType(type);
  if (accepted === undefined || plain === 'Nothing' || accepted.includes(familyOf(plain))) return;
  throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${type} of argument for aggregate function ${name}`);
}
