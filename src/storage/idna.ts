import { domainToASCII } from 'node:url';
import { decodePunycode, encodePunycode } from './punycode.js';

// Internationalized domain names (UTS #46). ClickHouse uses the ada library, and Node.js uses the same library inside its
// URL parser, so the mapping and validity tables come from there. The parser adds rules for URL hosts that the plain
// algorithm does not have. The code below hides the affected characters from it.

const PREFIX = 'xn--';
/** Characters that the URL host parser rejects, removes or decodes. */
// eslint-disable-next-line no-control-regex
const HOST_SPECIAL = /[\0-\x20"#%/:<>?@[\\\]^`{|}\x7f]/;
// eslint-disable-next-line no-control-regex
const ASCII = /^[\0-\x7f]*$/;
const STAND_INS = "!$&'()*+,;_~";
/** Keeps the parser from reading a last label with digits as an IPv4 address. */
const SUFFIX = '.a';
/** White space and separators are not allowed in a label with right-to-left characters. */
// eslint-disable-next-line no-control-regex
const SPACES = /[\t-\r\x1c-\x20]/;
const IGNORED = /[\u00ad\u034f\u180b-\u180d\u180f\u200b\u2060\u2064\ufe00-\ufe0f\ufeff\u{e0100}-\u{e01ef}]/gu;
const ARABIC_NUMBER = /^[\u0600-\u0605\u0660-\u0669\u066b\u066c\u06dd\u0890\u0891\u08e2\u{10d30}-\u{10d39}\u{10d40}-\u{10d49}\u{10e60}-\u{10e7e}]/u;

const rightToLeft = new Map<string, boolean>();

/** Whether a valid character has the Bidi class R, AL or AN: only those cannot stand between Latin letters. */
function isRightToLeft(character: string): boolean {
  let result = rightToLeft.get(character);
  if (result === undefined) {
    // The joiners depend on their neighbours, not on the direction.
    result = character !== '\u200c' && character !== '\u200d' && domainToASCII(`b${character}b${SUFFIX}`) === '';
    rightToLeft.set(character, result);
  }
  return result;
}

/** The first rule of RFC 5893, which newer versions of ada apply less strictly than ClickHouse's version. */
function hasValidDirection(label: string): boolean {
  // The library skips this rule after it has accepted a joiner.
  if (/[\u200c\u200d]/.test(label)) return true;
  const characters = [...label];
  if (!characters.some((character) => character > '\x7f' && isRightToLeft(character))) return true;
  const first = characters[0]!;
  return first > '\x7f' && isRightToLeft(first) && !ARABIC_NUMBER.test(first) && !SPACES.test(label);
}

function convertLabel(label: string, restore: ReadonlyMap<string, string>): string | undefined {
  const replace = (text: string): string => restore.size === 0 ? text :
    Array.from(text, (character) => restore.get(character) ?? character).join('');
  if (!label.startsWith(PREFIX)) return replace(label);
  const decoded = decodePunycode(label.slice(PREFIX.length));
  if (decoded === undefined) return undefined;
  const text = replace(decoded);
  if (!hasValidDirection(text)) return undefined;
  return restore.size === 0 ? label : PREFIX + encodePunycode(text);
}

function isValidAsciiLabel(label: string): boolean {
  if (!label.startsWith(PREFIX)) return true;
  const decoded = decodePunycode(label.slice(PREFIX.length));
  return decoded !== undefined && !ASCII.test(decoded) && domainToAscii(decoded) === PREFIX + encodePunycode(decoded);
}

/** The ToASCII algorithm. Returns `undefined` for a name that cannot be converted. */
export function domainToAscii(domain: string): string | undefined {
  if (ASCII.test(domain)) {
    const lower = domain.toLowerCase();
    return lower.split('.').every(isValidAsciiLabel) ? lower : undefined;
  }
  // Compatibility characters such as `℀` map to text with special characters.
  let text = Array.from(domain, (character) => {
    if (character <= '\x7f') return character;
    const mapped = character.normalize('NFKC');
    return HOST_SPECIAL.test(mapped) ? mapped : character;
  }).join('');
  // These two compose with a stroke, which the stand-ins would prevent.
  if (/[<>]/.test(text) && text.includes('\u0338')) text = text.replace(IGNORED, '').normalize('NFC');
  const restore = new Map<string, string>();
  if (HOST_SPECIAL.test(text)) {
    const free = [...STAND_INS].filter((character) => !text.includes(character));
    const standIns = new Map<string, string>();
    text = Array.from(text, (character) => {
      if (!HOST_SPECIAL.test(character)) return character;
      let standIn = standIns.get(character);
      if (standIn === undefined) {
        standIn = free.pop();
        if (standIn === undefined) throw new Error('Too many different special characters in a domain name');
        standIns.set(character, standIn);
        restore.set(standIn, character);
      }
      return standIn;
    }).join('');
  }
  const converted = domainToASCII(text + SUFFIX);
  if (converted === '') return undefined;
  const labels: string[] = [];
  for (const label of converted.slice(0, -SUFFIX.length).split('.')) {
    const result = convertLabel(label, restore);
    if (result === undefined) return undefined;
    labels.push(result);
  }
  // A name of which nothing is left counts as an error.
  return labels.join('.') || undefined;
}

/** The ToUnicode algorithm. A label that is not valid stays as it is. */
export function domainToText(domain: string): string {
  return domain.split('.').map((label) => {
    if (!label.startsWith(PREFIX) || !ASCII.test(label) || !isValidAsciiLabel(label)) return label;
    return decodePunycode(label.slice(PREFIX.length))!;
  }).join('.');
}
