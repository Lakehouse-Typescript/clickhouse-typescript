import { decodeByteString } from '../../storage/byte-string.js';

export function integerFunctionArgument(value: unknown, functionName: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error(`${functionName} expects an integer offset or length`);
}

export function splitFunctionMaximum(value: unknown, functionName: string): number | undefined {
  const maximum = integerFunctionArgument(value, functionName);
  if (maximum <= 0n) return undefined;
  return Number(maximum > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : maximum);
}

export function splitStringFunctionValue(input: string, separator: string, maximum: number | undefined): string[] {
  const parts = separator === ''
    ? input === '' ? [] : Array.from(input)
    : input.split(separator);
  return maximum === undefined ? parts : parts.slice(0, maximum);
}

export function substringFunctionValue(
  input: string | Uint8Array,
  offset: bigint,
  requestedLength: bigint | undefined,
  utf8: boolean,
): string | Buffer {
  if (offset === 0n) return '';
  const units = utf8 ? Array.from(typeof input === 'string' ? input : Buffer.from(input).toString('utf8')) :
    typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  const unitCount = BigInt(units.length);
  const rawStart = offset > 0n ? offset - 1n : unitCount + offset;
  const rawEnd = requestedLength === undefined ? unitCount :
    requestedLength < 0n ? unitCount + requestedLength : rawStart + requestedLength;
  const clamp = (value: bigint): bigint => value < 0n ? 0n : value > unitCount ? unitCount : value;
  const start = clamp(rawStart);
  const end = clamp(rawEnd);
  if (end <= start) return '';
  if (utf8) return (units as string[]).slice(Number(start), Number(end)).join('');
  return decodeByteString((units as Buffer).subarray(Number(start), Number(end)));
}

export function stringSearchPosition(
  haystack: string | Uint8Array,
  needle: string | Uint8Array,
  startPosition: bigint,
  utf8: boolean,
  caseInsensitive: boolean,
): number {
  const start = startPosition <= 1n ? 0n : startPosition - 1n;
  if (utf8) {
    const haystackCharacters = Array.from(typeof haystack === 'string' ? haystack : Buffer.from(haystack).toString('utf8'));
    const needleCharacters = Array.from(typeof needle === 'string' ? needle : Buffer.from(needle).toString('utf8'));
    if (start > BigInt(haystackCharacters.length)) return 0;
    const firstCandidate = Number(start);
    if (needleCharacters.length === 0) return firstCandidate + 1;
    const needleText = needleCharacters.join('');
    for (let index = firstCandidate; index + needleCharacters.length <= haystackCharacters.length; index += 1) {
      const candidate = haystackCharacters.slice(index, index + needleCharacters.length).join('');
      if (caseInsensitive
        ? candidate.toLowerCase() === needleText.toLowerCase()
        : candidate === needleText) return index + 1;
    }
    return 0;
  }

  let haystackBytes: Uint8Array = typeof haystack === 'string' ? Buffer.from(haystack, 'utf8') : Buffer.from(haystack);
  let needleBytes: Uint8Array = typeof needle === 'string' ? Buffer.from(needle, 'utf8') : Buffer.from(needle);
  if (caseInsensitive) {
    haystackBytes = asciiLowercaseBytes(haystackBytes);
    needleBytes = asciiLowercaseBytes(needleBytes);
  }
  const haystackBuffer = Buffer.from(haystackBytes);
  const needleBuffer = Buffer.from(needleBytes);
  if (start > BigInt(haystackBuffer.length)) return 0;
  const startIndex = Number(start);
  if (needleBuffer.length === 0) return startIndex + 1;
  const position = haystackBuffer.indexOf(needleBuffer, startIndex);
  return position < 0 ? 0 : position + 1;
}

function asciiLowercaseBytes(value: Uint8Array): Buffer {
  const result = Buffer.from(value);
  for (let index = 0; index < result.length; index += 1) {
    const byte = result[index]!;
    if (byte >= 0x41 && byte <= 0x5a) result[index] = byte + 0x20;
  }
  return result;
}

export function trimStringValue(
  input: string,
  trimCharacters: readonly string[],
  leftOnly: boolean,
  rightOnly: boolean,
): string {
  const characters = Array.from(input);
  const trimSet = new Set(trimCharacters);
  let start = 0;
  let end = characters.length;
  if (!rightOnly) while (start < end && trimSet.has(characters[start]!)) start += 1;
  if (!leftOnly) while (end > start && trimSet.has(characters[end - 1]!)) end -= 1;
  return characters.slice(start, end).join('');
}
