import { sipHash64 } from '../../storage/siphash.js';
import { type QueryToken, queryTokens } from '../query-tokens.js';

/** Words with many digits, white space or a great length are most likely generated names. */
const LONG_NAME = 36;
const LITERALS: ReadonlySet<string> = new Set(['Number', 'StringLiteral', 'HereDoc']);

function isSignificant({ type }: QueryToken): boolean {
  return type !== 'Whitespace' && type !== 'Comment';
}

function isGeneratedName(bytes: Uint8Array, { type, begin, end }: QueryToken): boolean {
  if (type !== 'QuotedIdentifier' && (type !== 'BareWord' || bytes[end] === 0x28)) return false;
  if (end - begin >= LONG_NAME) return true;
  let digits = 0;
  for (let index = begin; index < end; index += 1) {
    const byte = bytes[index]!;
    if (byte === 0x20 || byte >= 9 && byte <= 13) return true;
    if (byte >= 0x30 && byte <= 0x39) digits += 1;
  }
  return digits > 2;
}

/** Replaces literals, lists of literals and generated names. The result ends at the first token that is not SQL. */
export function normalizeQuery(bytes: Uint8Array, keepNames: boolean): Uint8Array {
  const parts: Uint8Array[] = [];
  const push = (text: string): void => { parts.push(Buffer.from(text)); };
  let literals = 0;
  let comma = false;
  let space = false;
  let afterSpace = true;
  const finishLiterals = (): void => {
    if (literals > 1) push('..');
    if (comma) push(',');
    if (space) push(' ');
    literals = 0;
    comma = false;
    space = false;
  };
  for (const token of queryTokens(bytes)) {
    if (!isSignificant(token)) {
      if (!afterSpace) {
        if (literals === 0) push(' ');
        else space = true;
      }
      afterSpace = true;
      continue;
    }
    afterSpace = false;
    if (LITERALS.has(token.type)) {
      if (literals === 0) push('?');
      literals += 1;
      comma = false;
      space = false;
      continue;
    }
    if (token.type === 'Comma' && literals > 0) {
      comma = true;
      continue;
    }
    // A sign behind a comma belongs to the next literal.
    if (comma && (token.type === 'Plus' || token.type === 'Minus')) continue;
    finishLiterals();
    if (token.type.startsWith('Error')) break;
    if (!keepNames && isGeneratedName(bytes, token)) push('`?`');
    else parts.push(bytes.subarray(token.begin, token.end));
  }
  finishLiterals();
  return Buffer.concat(parts);
}

const LITERAL_MARK = Buffer.from([0]);
const NAME_MARK = Buffer.from([1]);

/** The parts of a query that its hash depends on. */
function* hashedParts(bytes: Uint8Array, keepNames: boolean, afterErrors: boolean): Generator<Uint8Array> {
  let literals = 0;
  let comma = false;
  for (const token of queryTokens(bytes)) {
    if (!isSignificant(token)) continue;
    if (LITERALS.has(token.type)) {
      if (literals === 0) yield LITERAL_MARK;
      literals += 1;
      comma = false;
      continue;
    }
    if (token.type === 'Comma' && literals > 0) {
      comma = true;
      continue;
    }
    if (literals > 1) yield LITERAL_MARK;
    if (comma) yield Buffer.from(',');
    literals = 0;
    comma = false;
    if (!afterErrors && token.type.startsWith('Error')) return;
    yield !keepNames && isGeneratedName(bytes, token) ? NAME_MARK : bytes.subarray(token.begin, token.end);
  }
  if (literals > 1) yield LITERAL_MARK;
  if (comma) yield Buffer.from(',');
}

export function normalizedQueryHash(bytes: Uint8Array, keepNames: boolean): bigint {
  return sipHash64(Buffer.concat([...hashedParts(bytes, keepNames, false)]));
}

export function unorderedQueryHash(bytes: Uint8Array): bigint {
  let sum = 0n;
  for (const part of hashedParts(bytes, false, true)) sum += sipHash64(part);
  return BigInt.asUintN(64, sum);
}
