import { bytesOf, stringFromBytes } from './support.js';

const SPACE = 32;
const LESS = 60;
const GREATER = 62;

function isSpace(byte: number | undefined): boolean {
  return byte !== undefined && (byte === SPACE || byte >= 9 && byte <= 13);
}

/**
 * The text of an HTML document without tags, comments, scripts and styles, as extractTextFromHTML defines it: a tag
 * separates words, runs of whitespace become one space, and CDATA sections stay as they are.
 */
export function htmlText(value: unknown): string | Uint8Array {
  const html = bytesOf(value);
  const output = Buffer.allocUnsafe(html.length * 2);
  let length = 0;
  let position = 0;
  let pendingSpace = false;

  const copyText = (end: number): void => {
    while (position < end) {
      const start = position;
      while (position < end && isSpace(html[position])) position += 1;
      if (position > start) pendingSpace = true;
      const word = position;
      while (position < end && !isSpace(html[position])) position += 1;
      if (position === word) return;
      if (pendingSpace && length > 0 && output[length - 1] !== SPACE) output[length++] = SPACE;
      pendingSpace = false;
      length += html.copy(output, length, word, position);
    }
  };
  const startsWith = (text: string): boolean => html.toString('latin1', position, position + text.length) === text;
  const find = (text: string, from: number): number => html.indexOf(text, from);
  /**
   * Skips a script or style element. An element without a proper end tag takes the rest of the document. A start tag
   * without an end only loses its name.
   */
  const skipElement = (name: string): boolean => {
    if (!startsWith(`<${name}`)) return false;
    let cursor = position + name.length + 1;
    if (!isSpace(html[cursor]) && html[cursor] !== GREATER) return false;
    position = cursor;
    cursor = html.indexOf(GREATER, cursor);
    if (cursor < 0) return true;
    for (;;) {
      const end = find(`</${name}`, cursor);
      const data = find('<![CDATA[', cursor);
      const dataEnd = data < 0 || data > end ? -1 : find(']]>', data);
      if (dataEnd >= 0) {
        cursor = dataEnd + 3;
        continue;
      }
      if (end < 0) break;
      cursor = end + name.length + 2;
      while (isSpace(html[cursor])) cursor += 1;
      if (html[cursor] !== GREATER) continue;
      position = cursor + 1;
      return true;
    }
    position = html.length;
    return true;
  };

  while (position < html.length) {
    const tag = html.indexOf(LESS, position);
    copyText(tag < 0 ? html.length : tag);
    if (tag < 0) break;
    position = tag;
    if (startsWith('<!--')) {
      const end = find('-->', position + 5);
      if (end >= 0) position = end + 3;
      else {
        const close = html.indexOf(GREATER, position);
        position = close < 0 ? position + 4 : close + 1;
      }
    } else if (startsWith('<![CDATA[')) {
      position += 9;
      const end = find(']]>', position);
      if (end >= 0) {
        length += html.copy(output, length, position, end);
        position = end + 3;
      }
    } else if (!skipElement('script') && !skipElement('style')) {
      const end = html.indexOf(GREATER, position);
      position = end < 0 ? html.length : end + 1;
    }
    pendingSpace = true;
  }
  return stringFromBytes(Buffer.from(output.subarray(0, length)));
}
