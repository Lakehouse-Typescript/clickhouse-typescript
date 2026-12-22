export type AddressDataType = 'UUID' | 'IPv4' | 'IPv6';

const UINT32_MASK = 0xffff_ffffn;
const UINT64_MASK = 0xffff_ffff_ffff_ffffn;
const UINT128_MAX = (1n << 128n) - 1n;
const IPV4_MAPPED_PREFIX = 0xffffn << 32n;

export function isAddressDataType(type: string): type is AddressDataType {
  return type === 'UUID' || type === 'IPv4' || type === 'IPv6';
}

export function normalizeAddressValue(type: AddressDataType, value: unknown): bigint {
  const exactText = isExactNumericValue(value) ? value.text : undefined;
  if (type === 'IPv4') {
    if (typeof value === 'string') return parseIPv4(value);
    if (exactText !== undefined) return parseIPv4Numeric(exactText);
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) throw new Error(`Expected IPv4, received ${String(value)}`);
      return parseIPv4Numeric(String(value));
    }
    if (typeof value === 'bigint') {
      if (value >= IPV4_MAPPED_PREFIX && value <= IPV4_MAPPED_PREFIX + UINT32_MASK) return value;
      if (value >= 0n && value <= UINT32_MASK) return IPV4_MAPPED_PREFIX | value;
    }
    throw new Error(`Expected IPv4, received ${String(value)}`);
  }

  if (type === 'IPv6') {
    if (typeof value === 'string') {
      const address = parseIPv6OrIPv4Address(value);
      if (address === undefined) throw new Error('Invalid IPv6 address ' + JSON.stringify(value));
      return address;
    }
    if (exactText !== undefined) return parseUnsigned128(exactText, 'IPv6');
    if (typeof value === 'bigint') return requireUnsigned128(value, 'IPv6');
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
    throw new Error(`Expected IPv6, received ${String(value)}`);
  }

  if (typeof value === 'string') return parseUUID(value);
  if (typeof value === 'bigint') return requireUnsigned128(value, 'UUID');
  if (exactText !== undefined) return parseUnsigned128(exactText, 'UUID');
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new Error(`Expected UUID, received ${String(value)}`);
}

export function formatAddressValue(type: AddressDataType, value: unknown): string {
  if (typeof value !== 'bigint') throw new Error(`Invalid internal ${type} value`);
  if (type === 'IPv4') {
    if (value < IPV4_MAPPED_PREFIX || value > IPV4_MAPPED_PREFIX + UINT32_MASK) {
      throw new Error('Invalid internal IPv4 value');
    }
    return formatIPv4Number(value & UINT32_MASK);
  }
  if (type === 'IPv6') return formatIPv6(value);
  return formatUUID(value);
}

export function encodeAddressValue(type: AddressDataType, value: unknown): Buffer {
  const normalized = normalizeAddressValue(type, value);
  const buffer = Buffer.allocUnsafe(type === 'IPv4' ? 4 : 16);
  if (type === 'IPv4') {
    buffer.writeUInt32LE(Number(normalized & UINT32_MASK));
  } else if (type === 'IPv6') {
    buffer.writeBigUInt64BE(normalized >> 64n, 0);
    buffer.writeBigUInt64BE(normalized & UINT64_MASK, 8);
  } else {
    buffer.writeBigUInt64LE(normalized & UINT64_MASK, 0);
    buffer.writeBigUInt64LE(normalized >> 64n, 8);
  }
  return buffer;
}

export function decodeAddressValue(
  type: AddressDataType,
  data: Buffer,
  offset = 0,
): { readonly value: bigint; readonly nextOffset: number } {
  const width = type === 'IPv4' ? 4 : 16;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + width > data.byteLength) {
    throw new Error(`Not enough bytes to decode ${type}`);
  }
  if (type === 'IPv4') {
    return {
      value: IPV4_MAPPED_PREFIX | BigInt(data.readUInt32LE(offset)),
      nextOffset: offset + width,
    };
  }
  if (type === 'IPv6') {
    return {
      value: (data.readBigUInt64BE(offset) << 64n) | data.readBigUInt64BE(offset + 8),
      nextOffset: offset + width,
    };
  }
  return {
    value: (data.readBigUInt64LE(offset + 8) << 64n) | data.readBigUInt64LE(offset),
    nextOffset: offset + width,
  };
}

export function addressValueWidth(type: AddressDataType): number {
  return type === 'IPv4' ? 4 : 16;
}

export function parseIPv4Address(value: string): bigint | undefined {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,4}$/.test(part) || Number(part) > 255)) return undefined;
  const address = parts.reduce((result, part) => (result << 8n) | BigInt(Number(part)), 0n);
  return IPV4_MAPPED_PREFIX | address;
}

function parseIPv4(value: string): bigint {
  const address = parseIPv4Address(value);
  if (address === undefined) throw new Error('Invalid IPv4 address ' + JSON.stringify(value));
  return address;
}

export function parseIPv6OrIPv4Address(value: string): bigint | undefined {
  const first = value.slice(0, value.indexOf('.'));
  if (/^(?:0|[1-9]\d{0,2})$/.test(first) && value.includes('.')) {
    const ipv4 = parseIPv4Address(value);
    if (ipv4 !== undefined) return ipv4;
  }
  return parseIPv6Address(value);
}

function parseIPv4Numeric(value: string): bigint {
  if (!/^\+?\d+$/.test(value)) throw new Error(`Invalid IPv4 value ${JSON.stringify(value)}`);
  const numeric = BigInt(value);
  if (numeric > UINT32_MASK) throw new Error(`IPv4 value ${value} is outside UInt32 range`);
  return IPV4_MAPPED_PREFIX | numeric;
}

function formatIPv4Number(value: bigint): string {
  return [24n, 16n, 8n, 0n]
    .map((shift) => Number((value >> shift) & 0xffn))
    .join('.');
}

export function parseIPv6Address(value: string): bigint | undefined {
  const words: number[] = [];
  let zeroStart = -1;
  let position = 0;
  let groupStart = true;
  while (position < value.length && words.length < 8) {
    if (value[position] === ':') {
      if (++position === value.length) return undefined;
      groupStart = true;
      if (value[position] === ':') {
        if (zeroStart >= 0) return undefined;
        zeroStart = words.length;
        position++;
        continue;
      }
      if (words.length === 0) return undefined;
    }
    if (value[position] === '.') {
      if (words.length <= 1 && zeroStart < 0 || groupStart) return undefined;
      position++;
      const first = words.pop()!;
      const decimal = first.toString(16);
      if (!/^\d+$/.test(decimal) || Number(decimal) > 255) return undefined;
      const octets = [Number(decimal)];
      for (let index = 1; index < 4; index++) {
        const start = position;
        while (position < value.length && /[0-9]/.test(value[position]!) && position - start < 4) position++;
        if (position === start || Number(value.slice(start, position)) > 255) return undefined;
        octets.push(Number(value.slice(start, position)));
        if (index < 3 && value[position++] !== '.') return undefined;
      }
      words.push(octets[0]! * 256 + octets[1]!, octets[2]! * 256 + octets[3]!);
      break;
    }
    if (!groupStart) break;
    groupStart = false;
    const start = position;
    while (position < value.length && /[0-9a-fA-F]/.test(value[position]!) && position - start < 4) position++;
    if (position === start) break;
    words.push(Number.parseInt(value.slice(start, position), 16));
  }
  if (position !== value.length || words.length < 8 && zeroStart < 0 || words.length > 8) return undefined;
  if (zeroStart >= 0) words.splice(zeroStart, 0, ...Array<number>(8 - words.length).fill(0));
  if (words.length !== 8) return undefined;
  return words.reduce((result, part) => (result << 16n) | BigInt(part), 0n);
}

export function formatIPv6(value: bigint, zeroedTailBytes = 0): string {
  requireUnsigned128(value, 'IPv6');
  if (!Number.isInteger(zeroedTailBytes) || zeroedTailBytes < 0 || zeroedTailBytes > 16) {
    throw new Error('Invalid IPv6 tail length');
  }
  const shift = BigInt(zeroedTailBytes * 8);
  value = value >> shift << shift;
  const pieces = Array.from({ length: 8 }, (_unused, index) =>
    Number((value >> BigInt((7 - index) * 16)) & 0xffffn).toString(16),
  );
  let bestStart = -1;
  let bestLength = 1;
  for (let index = 0; index < pieces.length;) {
    if (pieces[index] !== '0') { index++; continue; }
    let end = index + 1;
    while (end < pieces.length && pieces[end] === '0') end++;
    if (end - index > bestLength) { bestStart = index; bestLength = end - index; }
    index = end;
  }
  let result = '';
  for (let index = 0; index < pieces.length; index++) {
    if (bestStart >= 0 && index >= bestStart && index < bestStart + bestLength) {
      if (index === bestStart) result += ':';
      continue;
    }
    if (index !== 0) result += ':';
    if (index === 6 && bestStart === 0 && (bestLength === 6 || bestLength === 5 && pieces[5] === 'ffff')) {
      return result + formatIPv4Number(value & UINT32_MASK);
    }
    result += pieces[index];
  }
  if (bestStart >= 0 && bestStart + bestLength === pieces.length) result += ':';
  return result;
}

function parseUUID(value: string): bigint {
  if (!/^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.test(value)) {
    throw new Error(`Invalid UUID ${JSON.stringify(value)}`);
  }
  const hex = value.replaceAll('-', '').toLowerCase();
  const firstHalf = BigInt(`0x${hex.slice(0, 16)}`);
  const secondHalf = BigInt(`0x${hex.slice(16)}`);
  return (secondHalf << 64n) | firstHalf;
}

function formatUUID(value: bigint): string {
  requireUnsigned128(value, 'UUID');
  const firstHalf = (value & UINT64_MASK).toString(16).padStart(16, '0');
  const secondHalf = (value >> 64n).toString(16).padStart(16, '0');
  const hex = `${firstHalf}${secondHalf}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parseUnsigned128(value: string, type: AddressDataType): bigint {
  if (!/^\+?\d+$/.test(value)) throw new Error(`Invalid ${type} numeric value ${JSON.stringify(value)}`);
  return requireUnsigned128(BigInt(value), type);
}

function requireUnsigned128(value: bigint, type: AddressDataType): bigint {
  if (value < 0n || value > UINT128_MAX) throw new Error(`${type} value is outside UInt128 range`);
  return value;
}

function isExactNumericValue(value: unknown): value is { readonly kind: 'exactNumericLiteral'; readonly text: string } {
  return typeof value === 'object' && value !== null &&
    (value as { readonly kind?: unknown }).kind === 'exactNumericLiteral' &&
    typeof (value as { readonly text?: unknown }).text === 'string';
}
