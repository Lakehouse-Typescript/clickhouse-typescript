/** The text of a data type as ClickHouse prints it: one space after commas and around the equal sign of enums. */
export function typeText(type: string): string {
  let text = '';
  for (const part of type.match(/'(?:[^'\\]|\\.|'')*'|`[^`]*`|"[^"]*"|\s+|[(),=]|[^\s(),='`"]+/g) ?? []) {
    if (/^\s/.test(part)) {
      if (text !== '' && !/[(\s]$/.test(text)) text += ' ';
    } else if (part === ',' || part === ')' || part === '(') {
      text = text.trimEnd() + (part === ',' ? ', ' : part);
    } else if (part === '=') {
      text = `${text.trimEnd()} = `;
    } else text += part;
  }
  return text.trimEnd();
}
