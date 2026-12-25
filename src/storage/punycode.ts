// Punycode (RFC 3492) with the strictness of the ada library that ClickHouse uses: digits must be lower case.

const BASE = 36;
const MINIMUM = 1;
const MAXIMUM = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_CODE = 0x80;
const LIMIT = 0x7fff_ffff;

function adapt(delta: number, count: number, first: boolean): number {
  delta = first ? Math.floor(delta / DAMP) : delta >> 1;
  delta += Math.floor(delta / count);
  let bias = 0;
  while (delta > ((BASE - MINIMUM) * MAXIMUM) / 2) {
    delta = Math.floor(delta / (BASE - MINIMUM));
    bias += BASE;
  }
  return bias + Math.floor((BASE - MINIMUM + 1) * delta / (delta + SKEW));
}

const threshold = (position: number, bias: number): number =>
  position <= bias ? MINIMUM : position >= bias + MAXIMUM ? MAXIMUM : position - bias;

const digitText = (digit: number): string => String.fromCharCode(digit < 26 ? digit + 0x61 : digit - 26 + 0x30);

export function encodePunycode(text: string): string {
  const codes = Array.from(text, (character) => character.codePointAt(0)!);
  const basic = codes.filter((code) => code < INITIAL_CODE);
  let output = String.fromCharCode(...basic);
  if (basic.length > 0) output += '-';
  let handled = basic.length;
  let current = INITIAL_CODE;
  let delta = 0;
  let bias = INITIAL_BIAS;
  while (handled < codes.length) {
    let next = LIMIT;
    for (const code of codes) if (code >= current && code < next) next = code;
    delta += (next - current) * (handled + 1);
    current = next;
    for (const code of codes) {
      if (code < current) delta += 1;
      if (code !== current) continue;
      let rest = delta;
      for (let position = BASE; ; position += BASE) {
        const limit = threshold(position, bias);
        if (rest < limit) break;
        output += digitText(limit + (rest - limit) % (BASE - limit));
        rest = Math.floor((rest - limit) / (BASE - limit));
      }
      output += digitText(rest);
      bias = adapt(delta, handled + 1, handled === basic.length);
      delta = 0;
      handled += 1;
    }
    delta += 1;
    current += 1;
  }
  return output;
}

/** Decodes to code points, which can lie outside the Unicode range. Returns `undefined` for input that is not valid. */
export function decodePunycodeCodes(input: string): number[] | undefined {
  // eslint-disable-next-line no-control-regex
  if (!/^[\0-\x7f]*$/.test(input)) return undefined;
  const separator = input.lastIndexOf('-');
  const codes = Array.from(input.slice(0, Math.max(separator, 0)), (character) => character.charCodeAt(0));
  let current = INITIAL_CODE;
  let index = 0;
  let bias = INITIAL_BIAS;
  let offset = separator + 1;
  while (offset < input.length) {
    const start = index;
    let weight = 1;
    for (let position = BASE; ; position += BASE) {
      if (offset >= input.length) return undefined;
      const byte = input.charCodeAt(offset);
      offset += 1;
      const digit = byte >= 0x61 && byte <= 0x7a ? byte - 0x61 : byte >= 0x30 && byte <= 0x39 ? byte - 0x30 + 26 : -1;
      if (digit < 0 || digit > Math.floor((LIMIT - index) / weight)) return undefined;
      index += digit * weight;
      const limit = threshold(position, bias);
      if (digit < limit) break;
      if (weight > Math.floor(LIMIT / (BASE - limit))) return undefined;
      weight *= BASE - limit;
    }
    const count = codes.length + 1;
    bias = adapt(index - start, count, start === 0);
    const step = Math.floor(index / count);
    if (step > LIMIT - current) return undefined;
    current += step;
    index %= count;
    codes.splice(index, 0, current);
    index += 1;
  }
  return codes;
}

export const isScalarValue = (code: number): boolean => code < 0xd800 || code >= 0xe000 && code <= 0x10ffff;

/** Decodes to text, or returns `undefined` when the input or a code point is not valid. */
export function decodePunycode(input: string): string | undefined {
  const codes = decodePunycodeCodes(input);
  return codes?.every(isScalarValue) === true ? codes.map((code) => String.fromCodePoint(code)).join('') : undefined;
}
