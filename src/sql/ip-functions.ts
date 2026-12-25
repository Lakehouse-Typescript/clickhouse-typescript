import { isIP } from 'node:net';
import { ClickHouseError } from '../error-definitions.js';
import {
  decodeAddressValue, encodeAddressValue, formatAddressValue, formatIPv6, normalizeAddressValue, parseIPv6Address,
} from '../storage/address-types.js';
import { isFixedStringDataType, trimFixedStringPadding } from '../storage/fixed-string.js';
import {
  isArrayDataType, isDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType, lowCardinalityElementDataType,
  type DataType,
} from '../storage/types.js';
import { lowCardinalityIfAllowed } from '../storage/low-cardinality.js';
import { textConversionOnly, wrongCount, wrongDefaultType } from './call-errors.js';
import { compositeRefusal } from './composite-casts.js';
import { expressionSetting } from './expression-settings.js';
import { scalarCast } from './scalar-casts.js';

function requireText(name: string, type: DataType): void {
  const plain = unwrap(type);
  if (plain !== 'String' && !isFixedStringDataType(plain)) throw textConversionOnly(name, type);
}

const names = new Set([
  'isipv4string', 'isipv6string', 'ipv4stringtonum', 'ipv4stringtonumordefault', 'ipv4stringtonumornull',
  'ipv6stringtonum', 'ipv6stringtonumordefault', 'ipv6stringtonumornull', 'ipv4numtostring',
  'ipv4numtostringclassc', 'ipv6numtostring', 'ipv4toipv6', 'ipv4cidrtorange', 'ipv6cidrtorange',
  'cutipv6', 'macnumtostring', 'macstringtonum', 'macstringtooui', 'isipaddressinrange',
  'toipv4ordefault', 'toipv4ornull', 'toipv4orzero', 'toipv6ordefault', 'toipv6ornull', 'toipv6orzero',
]);

export function isIpFunction(name: string): boolean { return names.has(name); }

function unwrap(type: DataType): DataType {
  if (isLowCardinalityDataType(type)) type = lowCardinalityElementDataType(type);
  return isNullableDataType(type) ? type.slice(9, -1) as DataType : type;
}

function nullable(type: DataType): boolean {
  return isNullableDataType(isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type);
}

export function ipFunctionType(
  name: string, types: readonly (DataType | undefined)[], hasParameters: boolean,
): DataType | undefined {
  if (!isIpFunction(name)) return undefined;
  const cidr = name.endsWith('cidrtorange');
  const range = name === 'isipaddressinrange';
  const cut = name === 'cutipv6';
  const conversion = name.startsWith('toipv');
  const customDefault = conversion && name.endsWith('ordefault');
  const expected = cut ? 3 : cidr || range ? 2 : 1;
  if (hasParameters || types.length < expected || types.length > expected + Number(customDefault)) {
    if (/or(?:null|zero)$/.test(name) && conversion && types.length === 2 && types[0] !== undefined && types[0] !== 'Nullable(Nothing)') requireText(name, types[0]);
    throw wrongCount(name, types.length, customDefault ? '1 or 2' : String(expected));
  }
  if (types.some((type) => type === undefined)) return undefined;
  const first = unwrap(types[0]!);
  const second = types[1] === undefined ? undefined : unwrap(types[1]);
  if (range) {
    if (!['String', 'IPv4', 'IPv6'].includes(first) || second !== 'String' || nullable(types[1]!)) {
      throw new Error(name + ' expects an IP address and a String CIDR');
    }
    return types.some((type) => type !== undefined && isLowCardinalityDataType(type)) ? 'LowCardinality(UInt8)' : 'UInt8';
  }
  if (customDefault) {
    const target = name.startsWith('toipv4') ? 'IPv4' : 'IPv6';
    if (types[1] !== undefined && types[1] !== target) throw wrongDefaultType(target, types[1]);
    refuseAddressSource(first, target);
    return isLowCardinalityDataType(types[0]!) ? ('LowCardinality(' + target + ')') as DataType : target;
  }
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  const unsigned4 = /^(?:Bool|UInt8|UInt16|UInt32)$/.test(first);
  const fixed16 = first === 'FixedString(16)';
  let result: string;
  if (conversion) {
    requireText(name, types[0]!);
    result = name.startsWith('toipv4') ? 'IPv4' : 'IPv6';
  } else if (name === 'isipv4string' || name === 'isipv6string' || name.startsWith('ipv') && name.includes('stringtonum')) {
    if (first !== 'String' && !(name.startsWith('ipv6stringtonum') && isFixedStringDataType(first))) {
      throw new Error(name + ' expects a String');
    }
    result = name.startsWith('is') ? 'UInt8' : name.startsWith('ipv4') ? 'UInt32' : 'FixedString(16)';
  } else if (name === 'macstringtonum' || name === 'macstringtooui') {
    if (first !== 'String') throw new Error(name + ' expects a String');
    result = 'UInt64';
  } else if (name === 'macnumtostring') {
    if (first !== 'UInt64') throw new Error(name + ' expects a UInt64');
    result = 'String';
  } else if (name === 'ipv4numtostring' || name === 'ipv4numtostringclassc' ||
      name === 'ipv4toipv6' || name === 'ipv4cidrtorange') {
    if (first !== 'IPv4' && (!unsigned4 || name === 'ipv4toipv6' && first !== 'UInt32')) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', name.startsWith('ipv4numtostring')
        ? `Illegal type ${types[0]} of first argument of function ${name}, expected IPv4 or UInt8 or UInt16 or UInt32`
        : `Illegal type ${types[0]} of argument of function ${name}`);
    }
    result = name.startsWith('ipv4numtostring') ? 'String' : name === 'ipv4cidrtorange' ? 'Tuple(IPv4, IPv4)' :
      first === 'IPv4' ? 'IPv6' : 'FixedString(16)';
  } else {
    if (first !== 'IPv6' && !fixed16) throw new Error(name + ' expects IPv6 or FixedString(16)');
    result = name === 'ipv6cidrtorange' ? 'Tuple(IPv6, IPv6)' : 'String';
  }
  if (cidr && second !== 'UInt8' && second !== 'Bool') throw new Error(name + ' expects a UInt8 prefix');
  if (cut && (second !== 'UInt8' || unwrap(types[2]!) !== 'UInt8')) throw new Error(name + ' expects UInt8 tail lengths');
  if (name.endsWith('ornull') || types.some((type) => type !== undefined && nullable(type))) result = 'Nullable(' + result + ')';
  if (!isDataType(result)) throw new Error(name + ' cannot return ' + result);
  return isLowCardinalityDataType(types[0]!) ? lowCardinalityIfAllowed(result) : result;
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  throw new Error('Expected an IP address string');
}

function bytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected bytes');
}

function ipv6Value(value: unknown, type: DataType): bigint {
  if (unwrap(type) === 'IPv6') return value as bigint;
  return decodeAddressValue('IPv6', bytes(value)).value;
}

function castAddress(value: unknown, sourceType: DataType, target: 'IPv4' | 'IPv6'): bigint | undefined {
  if (value === null) return undefined;
  const source = unwrap(sourceType);
  if (source === target) return value as bigint;
  if (source === 'IPv4' && target === 'IPv6') return value as bigint;
  if (source === 'IPv6' && target === 'IPv4') return (value as bigint) >> 32n === 0xffffn ? value as bigint : undefined;
  if (source === 'FixedString(16)' && target === 'IPv6') return ipv6Value(value, sourceType);
  if (source !== 'String' && !isFixedStringDataType(source)) return undefined;
  const input = isFixedStringDataType(source) ? trimFixedStringPadding(bytes(value)).toString('utf8') : text(value);
  if (isIP(input) === 4) return normalizeAddressValue('IPv4', input);
  return target === 'IPv6' ? parseIPv6Address(input) : undefined;
}

function parseConversionIPv4(input: string, ipv6: boolean): bigint | undefined {
  const parts = input.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,4}$/.test(part) || Number(part) > 255)) return undefined;
  if (ipv6 && (parts[0]!.length > 3 || parts[0]!.length > 1 && parts[0]!.startsWith('0'))) return undefined;
  const address = parts.reduce((value, part) => (value << 8n) | BigInt(Number(part)), 0n);
  return (0xffffn << 32n) | address;
}

function parseAddress(value: string): { readonly version: 4 | 6; readonly value: bigint } {
  if (isIP(value) === 4) return { version: 4, value: normalizeAddressValue('IPv4', value) & 0xffffffffn };
  const address = parseIPv6Address(value);
  if (address === undefined) throw new ClickHouseError('CANNOT_PARSE_TEXT', `Neither IPv4 nor IPv6 address: '${value}'`);
  return { version: 6, value: address };
}

function addressInRange(values: readonly unknown[], types: readonly DataType[]): number {
  const cidr = text(values[1]);
  const slash = cidr.indexOf('/');
  if (typeof values[0] === 'string') parseAddress(values[0]);
  if (slash < 0) throw new ClickHouseError('CANNOT_PARSE_TEXT', `The text does not contain '/': ${cidr}`);
  if (slash === 0) throw new Error('Invalid CIDR: ' + cidr);
  const network = parseAddress(cidr.slice(0, slash));
  const prefixText = cidr.slice(slash + 1);
  const width = network.version === 4 ? 32 : 128;
  if (!/^\d+$/.test(prefixText) || Number(prefixText) > width) throw new Error('Invalid CIDR prefix: ' + cidr);
  if (values[0] === null) return 0;
  const first = unwrap(types[0]!);
  const address = first === 'String' ? parseAddress(text(values[0])) :
    first === 'IPv4' ? { version: 4, value: (values[0] as bigint) & 0xffffffffn } :
      { version: 6, value: values[0] as bigint };
  if (address.version !== network.version) return 0;
  const shift = BigInt(width - Number(prefixText));
  return Number(address.value >> shift === network.value >> shift);
}

function macNumber(input: Buffer, oui: boolean): bigint {
  if (input.length < (oui ? 8 : 17) || input.length > 17) return 0n;
  const positions = oui ? [0, 1, 3, 4, 6, 7] : [0, 1, 3, 4, 6, 7, 9, 10, 12, 13, 15, 16];
  let result = 0n;
  for (let index = 0; index < positions.length; index++) {
    const c = String.fromCharCode(input[positions[index]!]!);
    const nibble = /^[0-9a-fA-F]$/.test(c) ? parseInt(c, 16) : 255;
    result |= BigInt(nibble) << BigInt((positions.length - index - 1) * 4);
  }
  return result;
}

/** Throws for a type that has no conversion to addresses at all. */
function refuseAddressSource(source: DataType, target: 'IPv4' | 'IPv6'): void {
  if (isArrayDataType(source) || isTupleDataType(source) || isMapDataType(source)) throw compositeRefusal(source, target);
  if (source === 'String' || source === 'Nothing') return;
  if (isFixedStringDataType(source)) {
    if (target === 'IPv4') throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal column type ${source}. Expected String`);
    return;
  }
  scalarCast(source, target, true);
}

export function evaluateIpFunction(name: string, values: readonly unknown[], types: readonly DataType[]): unknown {
  if (name === 'isipaddressinrange') return addressInRange(values, types);
  if (name === 'toipv4ordefault' || name === 'toipv6ordefault') {
    const type = name.startsWith('toipv4') ? 'IPv4' : 'IPv6';
    const fallback = values[1] ?? (type === 'IPv4' ? 0xffffn << 32n : 0n);
    return castAddress(values[0], types[0]!, type) ?? fallback;
  }
  if (values.some((value) => value === null)) return null;
  values = values.map((value) => typeof value === 'boolean' ? Number(value) : value);
  const value = values[0];
  if (name === 'isipv4string') return Number(isIP(text(value)) === 4);
  if (name === 'isipv6string') return Number(parseIPv6Address(text(value)) !== undefined);
  if (name === 'macstringtonum' || name === 'macstringtooui') return macNumber(bytes(value), name === 'macstringtooui');
  if (name === 'macnumtostring') {
    const hex = BigInt(value as bigint).toString(16).padStart(12, '0').slice(-12).toUpperCase();
    return hex.match(/../g)!.join(':');
  }
  if (name.startsWith('toipv')) {
    const type = name.startsWith('toipv4') ? 'IPv4' : 'IPv6';
    let result = castAddress(value, types[0]!, type);
    if (result === undefined) {
      const source = unwrap(types[0]!);
      const input = isFixedStringDataType(source) ? trimFixedStringPadding(bytes(value)).toString('utf8') : text(value);
      result = parseConversionIPv4(input, type === 'IPv6');
    }
    return result ?? (name.endsWith('ornull') ? null : type === 'IPv4' ? 0xffffn << 32n : 0n);
  }
  if (name.includes('stringtonum')) {
    const type = name.startsWith('ipv4') ? 'IPv4' : 'IPv6';
    if (name.startsWith('ipv6stringtonum') && unwrap(types[0]!) === 'FixedString(16)') return bytes(value);
    let address: bigint | undefined;
    const input = text(value);
    if (isIP(input) === 4) address = normalizeAddressValue('IPv4', input);
    else if (type === 'IPv6') address = parseIPv6Address(input);
    if (address === undefined) {
      if (name.endsWith('ornull')) return null;
      if (name.endsWith('ordefault') || expressionSetting('cast_ipv4_ipv6_default_on_conversion_error') === true) {
        return type === 'IPv4' ? 0 : Buffer.alloc(16);
      }
      throw new Error('Invalid ' + type + ' value');
    }
    return type === 'IPv4' ? Number(address & 0xffffffffn) : encodeAddressValue('IPv6', address);
  }
  if (name === 'cutipv6') {
    const address = ipv6Value(value, types[0]!);
    if (Number(values[1]) > 16 || Number(values[2]) > 16) throw new Error('Invalid IPv6 tail length');
    const count = Number(values[address >> 32n === 0xffffn ? 2 : 1]);
    return formatIPv6(address, count);
  }
  if (name === 'ipv6numtostring') return formatIPv6(ipv6Value(value, types[0]!));
  if (name === 'ipv4numtostring' || name === 'ipv4numtostringclassc') {
    const result = formatAddressValue('IPv4', normalizeAddressValue('IPv4', value));
    return name.endsWith('classc') ? result.slice(0, result.lastIndexOf('.') + 1) + 'xxx' : result;
  }
  if (name === 'ipv4toipv6') {
    const address = normalizeAddressValue('IPv4', value);
    return unwrap(types[0]!) === 'IPv4' ? address : encodeAddressValue('IPv6', address);
  }
  const ipv4 = name === 'ipv4cidrtorange';
  const width = ipv4 ? 32 : 128;
  const address = ipv4 ? normalizeAddressValue('IPv4', value) & 0xffffffffn : ipv6Value(value, types[0]!);
  const prefix = Math.min(width, Number(values[1]));
  const mask = (1n << BigInt(width - prefix)) - 1n;
  const first = address & ~mask;
  const last = address | mask;
  const mapped = 0xffffn << 32n;
  return ipv4 ? [mapped | first, mapped | last] : [first, last];
}
