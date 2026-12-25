import { ClickHouseError } from '../../error-definitions.js';
import type { EscapingRule } from './tabular-output.js';

export interface TemplateColumn {
  readonly name: string;
  /** Position in the table; undefined for a field that is skipped. */
  readonly index: number | undefined;
  readonly rule: EscapingRule;
}

const RULES: readonly EscapingRule[] = ['None', 'Escaped', 'Quoted', 'CSV', 'JSON', 'XML', 'Raw'];

const CONTROL_NAMES: Readonly<Record<string, string>> = {
  '\0': '<ASCII NUL>', '\b': '<BACKSPACE>', '\f': '<FORM FEED>', '\n': '<LINE FEED>', '\r': '<CARRIAGE RETURN>', '\t': '<TAB>',
};

function verboseText(text: string): string {
  if (text === '') return '<EMPTY>';
  return `"${text.replaceAll('"', '<DOUBLE QUOTE>').replace(/[\0\b\f\n\r\t]/g, (character) => CONTROL_NAMES[character]!)}"`;
}

/** A parsed `format_template_row` or `format_template_resultset` string: delimiters around `${column:rule}` fields. */
export class TemplateString {
  readonly delimiters: string[] = [];
  readonly columns: TemplateColumn[] = [];

  constructor(readonly source: string, resolve: (name: string) => number | undefined) {
    let delimiter = '';
    let position = 0;
    while (position < source.length) {
      const next = source.indexOf('$', position);
      if (next < 0) break;
      delimiter += source.slice(position, next);
      const mark = source[next + 1];
      if (mark === '$') {
        delimiter += '$';
        position = next + 2;
        continue;
      }
      if (mark !== '{') {
        this.delimiters.push(delimiter);
        this.fail(`At pos ${next + 1}: Expected '{' or '$' after '$'${mark === undefined ? '' : `, got "${source.slice(next + 1)}"`}`,
          this.columns.length);
      }
      this.delimiters.push(delimiter);
      delimiter = '';
      position = this.field(next + 2, resolve);
    }
    this.delimiters.push(delimiter + source.slice(position));
  }

  private field(start: number, resolve: (name: string) => number | undefined): number {
    const { source } = this;
    let position = start;
    let name = '';
    if (source[position] === '"' || source[position] === '`') {
      const quote = source[position]!;
      for (position += 1; position < source.length && source[position] !== quote; position += 1) {
        if (source[position] === '\\') position += 1;
        name += source[position] ?? '';
      }
      position += 1;
    } else {
      while (position < source.length && source[position] !== ':' && source[position] !== '}') name += source[position++];
    }
    let rule: EscapingRule = 'None';
    if (source[position] === ':') {
      const end = source.indexOf('}', position);
      const text = source.slice(position + 1, end < 0 ? undefined : end);
      const known = RULES.find((candidate) => candidate === text);
      if (known === undefined && text !== '') throw new ClickHouseError('BAD_ARGUMENTS', `Unknown escaping rule "${text}".`);
      rule = known ?? 'None';
      position = end < 0 ? source.length : end;
    }
    const closed = source[position] === '}';
    const index = name === '' ? undefined : resolve(name);
    this.columns.push({ name, index, rule });
    if (!closed) this.fail('Unbalanced parentheses', this.columns.length, true);
    return position + 1;
  }

  fail(message: string, near: number, incomplete = false): never {
    let dump = '';
    this.delimiters.forEach((delimiter, index) => {
      dump += `Delimiter ${index}: ${verboseText(delimiter)}\n`;
      const column = this.columns[index];
      if (column === undefined) return;
      const target = column.index === undefined ? '<SKIPPED>' : String(column.index);
      const rule = incomplete && index === this.columns.length - 1 ? '<ERROR>' : column.rule;
      dump += `Column ${index}: "${column.name === '' ? '<SKIPPED>' : column.name}" (mapped to table column ${target}), Format ${rule}\n`;
    });
    if (incomplete) dump += `Delimiter ${this.columns.length}: <ERROR>\n`;
    throw new ClickHouseError('INVALID_TEMPLATE_FORMAT',
      `Invalid format string for Template: ${message} (near column ${near}). Parsed format string:\n\n${dump}`);
  }
}

/** Finds a table column by its name, or by its position when the text is a number. */
export function templateColumnIndex(columns: readonly string[], name: string): number {
  if (/^\d+$/.test(name)) return Number(name);
  const index = columns.indexOf(name);
  if (index < 0) {
    throw new ClickHouseError('NOT_FOUND_COLUMN_IN_BLOCK',
      `Not found column ${name} in block. There are only columns: ${columns.join(', ')}.`);
  }
  return index;
}
