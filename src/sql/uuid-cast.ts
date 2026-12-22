import { decodeAddressValue, normalizeAddressValue } from '../storage/address-types.js';
import { baseDataType, type DataType } from '../storage/types.js';

export function convertPlainUuid(value: unknown, source: DataType): bigint {
  const base = baseDataType(source);
  if (base === 'UUID' && typeof value === 'bigint') return value;
  if (base === 'String' || base.startsWith('FixedString(')) {
    const bytes = Buffer.from(value as string | Uint8Array);
    if (base !== 'String' && bytes.length === 16) return decodeAddressValue('UUID', bytes).value;
    let end = bytes.length;
    if (base !== 'String') while (end > 0 && bytes[end - 1] === 0) end--;
    return normalizeAddressValue('UUID', bytes.subarray(0, end).toString('utf8'));
  }
  throw new Error('Cannot convert ' + source + ' to UUID');
}
