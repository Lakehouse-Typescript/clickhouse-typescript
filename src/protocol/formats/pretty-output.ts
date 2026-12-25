import { isJsonDataType, isTupleDataType, tupleFields } from '../../storage/types.js';
import { formatReadableNumber } from '../../sql/readable-functions.js';
import { displayWidth, textBeforeWidth } from './display-width.js';
import type { FormatSettings } from './settings.js';
import { type ByteSink, decodeAnyBytes } from './sink.js';
import { alignsRight } from './tabular-output.js';
import type { FormatTable } from './table.js';
import type { TypeText } from './scalar-text.js';
import { typeText } from './text-output.js';
import { textOutputSettings, type TextOutputSettings } from './text-settings.js';

export type PrettyStyle = 'full' | 'compact' | 'space';

const RESET = '\u001b[0m';
const BOLD = '\u001b[1m';
const GRAY = '\u001b[90m';
const UNDERLINE = '\u001b[4m';
const TRAILING = '\u001b[31m\u001b[4m';

interface Column {
  readonly name: string;
  readonly nameWidth: number;
  readonly right: boolean;
  readonly children: readonly Column[];
  /** Positions of the leaf columns below this one; a leaf has one position, its own. */
  readonly firstLeaf: number;
  readonly leafCount: number;
  width: number;
}

interface Leaf {
  readonly column: Column;
  readonly text: TypeText;
  readonly number: boolean;
  readonly value: (row: readonly unknown[] | ((column: number) => unknown)) => unknown;
}

interface Cell {
  readonly lines: readonly string[];
  readonly widths: readonly number[];
  readonly cut: readonly boolean[];
  /** The start of the whole text, for the readable form of long numbers. */
  readonly text: string;
  /** The text ends with a line break. */
  readonly open: boolean;
}

function isNumberType(type: string): boolean {
  let inner = type;
  for (;;) {
    const match = /^(?:Nullable|LowCardinality)\((.*)\)$/s.exec(inner);
    if (match === null) break;
    inner = match[1]!;
  }
  return /^(?:U?Int\d+|Float\d+|BFloat16|Decimal)/.test(inner);
}

/** `12345678` becomes ` -- 12.35 million`; numbers that look like 64-bit identifiers or hashes get no tip. */
function readableTip(text: string, threshold: number): string {
  if (threshold <= 0) return '';
  const value = Number(text);
  const magnitude = Math.abs(value);
  if (!Number.isFinite(value) || magnitude <= threshold || magnitude > 1e17 && magnitude < 18_446_750_000_000_000_000) return '';
  return ' -- ' + formatReadableNumber('formatreadablequantity', value, 2);
}

/** Underlines every third digit of long numbers. */
function highlightDigits(text: string): string {
  const match = /^(-?)(\d{5,})(.*)$/s.exec(text);
  if (match === null) return text;
  const digits = match[2]!;
  let result = match[1]!;
  for (let index = 0; index < digits.length; index += 1) {
    const place = digits.length - index;
    result += place > 1 && place % 3 === 1 ? UNDERLINE + digits[index]! + RESET : digits[index]!;
  }
  return result + match[3]!;
}

function highlightTrailing(text: string): string {
  const end = /[ \t\n\r\f\v]+$/.exec(text)?.index;
  return end === undefined ? text : text.slice(0, end) + TRAILING + text.slice(end) + RESET;
}

/** Shows control characters as their Unicode pictures. */
function controlPictures(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, (character) =>
    character === '\u007f' ? '\u2421' : String.fromCharCode(0x2400 + character.charCodeAt(0)));
}

/** Long expressions used as names lose their middle; plain identifiers are never cut. */
function shownName(source: string, settings: FormatSettings, options: PrettyOptions): { readonly name: string; readonly width: number } {
  const name = controlPicturesIf(source.replaceAll('\n', '␊'), options);
  const limit = settings.number('output_format_pretty_max_column_name_width_cut_to', 24);
  const minimum = settings.number('output_format_pretty_max_column_name_width_min_chars_to_cut', 4);
  const width = displayWidth(name);
  if (limit === 0 || width <= limit + minimum || /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return { name, width };
  const skipped = textBeforeWidth(name, 0, width - Math.floor((limit - 1) / 2)).length;
  return { name: textBeforeWidth(name, 0, Math.floor(limit / 2)) + (options.ascii ? '~' : '⋯') + name.slice(skipped), width: limit };
}

interface PrettyOptions {
  /** Serialization settings of table cells; ClickHouse uses the default JSON settings there. */
  readonly text: TextOutputSettings;
  readonly color: boolean;
  readonly digitGroups: boolean;
  readonly trailingSpaces: boolean;
  readonly controlCharacters: boolean;
  readonly tipThreshold: number;
  readonly ascii: boolean;
}

function prettyOptions(source: FormatSettings, escapes: boolean): PrettyOptions {
  const color = escapes && ['1', 'true'].includes(source.text('output_format_pretty_color', 'auto').toLowerCase());
  return {
    text: textOutputSettings(source, {
      jsonIndent: ' ', quoteIntegers: false, quoteFloats: false, quoteDecimals: false, quoteDenormals: true,
      escapeSlashes: true, mapAsTuples: false, namedTuples: true, skipNullFields: false, validateUtf8: false, escapeDots: false,
    }),
    color,
    digitGroups: color && source.flag('output_format_pretty_highlight_digit_groups', true),
    trailingSpaces: color && source.flag('output_format_pretty_highlight_trailing_spaces', true),
    controlCharacters: source.flag('output_format_pretty_display_control_characters', true),
    tipThreshold: source.number('output_format_pretty_single_large_number_tip_threshold', 1_000_000),
    ascii: source.text('output_format_pretty_grid_charset', 'UTF-8') !== 'UTF-8',
  };
}

/** `fallback` is the variant that the Pretty formats use for wide tables; it prints nested values like their cells. */
export function writeVertical(sink: ByteSink, table: FormatTable, source: FormatSettings, fallback?: PrettyOptions): void {
  const options = fallback ?? prettyOptions(source, true);
  const settings = fallback?.text ?? textOutputSettings(source, { jsonIndent: '    ' });
  const maxRows = source.number('output_format_pretty_max_rows', 1000);
  const columns = table.columns.map((name, index) => ({
    ...shownName(name, source, options), cell: fallback !== undefined && !isJsonDataType(table.types[index]!),
    text: typeText(table.types[index]!, settings),
    number: isNumberType(table.types[index]!), string: /(?:^|\()(?:Fixed)?String/.test(table.types[index]!) &&
      /^(?:(?:Nullable|LowCardinality)\()*(?:Fixed)?String/.test(table.types[index]!),
  }));
  const widths = columns.map((column) => column.width);
  const longest = Math.max(0, ...widths);
  const names = columns.map((column, index) =>
    (options.color ? BOLD + column.name + ':' + RESET : column.name + ':') + ' '.repeat(longest - widths[index]! + 1));
  const fields = (value: (column: number) => unknown): void => {
    columns.forEach((column, index) => {
      sink.utf8(names[index]!);
      const item = value(index);
      let text = decodeAnyBytes(sink.capture(() => {
        if (column.cell) column.text.cell(sink, item);
        else column.text.pretty(sink, item, 0);
      }));
      const missing = item === null || item === undefined;
      const tip = column.number && !missing ? readableTip(text, options.tipThreshold) : '';
      if (column.number && options.digitGroups) text = highlightDigits(text);
      if (column.string && options.trailingSpaces && !missing) text = highlightTrailing(text);
      sink.anyText(controlPicturesIf(text, options, true));
      if (tip !== '') sink.utf8(options.color ? GRAY + tip + RESET : tip);
      sink.byte(10);
    });
  };
  const title = (text: string, length = text.length): void => {
    sink.utf8(`${text}\n${'─'.repeat(length)}\n`);
  };
  const shown = Math.min(table.rowCount, maxRows);
  for (let row = 0; row < shown; row += 1) {
    if (row !== 0) sink.byte(10);
    // ClickHouse measures the title of the following row.
    title(`Row ${row + 1}:`, 5 + String(row + 2).length);
    fields((column) => table.value(row, column));
    sink.boundary();
  }
  if (table.rowCount > shown) sink.utf8(`${shown > 0 ? '\n' : ''}Showed first ${shown}.\n`);
  const { totals, extremes } = table;
  if (totals !== undefined) {
    sink.ascii('\n\n');
    title('Totals:');
    fields((column) => totals[column]);
  }
  if (extremes !== undefined) {
    sink.ascii(totals === undefined ? '\n\n' : '\n');
    title('Min:');
    fields((column) => extremes.min[column]);
    sink.byte(10);
    title('Max:');
    fields((column) => extremes.max[column]);
  }
}

function controlPicturesIf(text: string, options: PrettyOptions, colored = false): string {
  if (!options.controlCharacters) return text;
  if (!colored || !options.color) return controlPictures(text);
  // The colour sequences written by this module must stay.
  // eslint-disable-next-line no-control-regex
  return text.split(/(\u001b\[\d+m)/).map((part, index) => index % 2 === 1 ? part : controlPictures(part)).join('');
}

interface Grid {
  readonly vertical: string;
  readonly horizontal: string;
  readonly cut: string;
}

const LIGHT: Grid = { vertical: '│', horizontal: '─', cut: '⋯' };
const ASCII: Grid = { vertical: '|', horizontal: '-', cut: '~' };

class PrettyWriter {
  private readonly options: PrettyOptions;
  private readonly columns: readonly Column[];
  private readonly leaves: readonly Leaf[];
  private readonly depth: number;
  private readonly rowNumbers: boolean;
  private readonly multiline: boolean;
  private readonly maxPad: number;
  private readonly padding: string;
  private readonly grid: Grid;

  constructor(
    private readonly sink: ByteSink, private readonly table: FormatTable, private readonly source: FormatSettings,
    private readonly style: PrettyStyle, escapes: boolean,
  ) {
    this.options = prettyOptions(source, escapes);
    this.rowNumbers = source.flag('output_format_pretty_row_numbers', true);
    this.multiline = source.flag('output_format_pretty_multiline_fields', true);
    this.maxPad = source.number('output_format_pretty_max_column_pad_width', 250);
    this.padding = source.flag('output_format_pretty_use_nbsp_for_padding') ? '\u00a0' : ' ';
    this.grid = this.options.ascii ? ASCII : LIGHT;
    const leaves: Leaf[] = [];
    this.columns = table.columns.map((name, index) =>
      this.column(name, table.types[index]!, leaves, (row) => typeof row === 'function' ? row(index) : row[index]));
    this.leaves = leaves;
    const depthOf = (column: Column): number => 1 + Math.max(0, ...column.children.map(depthOf));
    this.depth = Math.max(1, ...this.columns.map(depthOf));
  }

  private column(name: string, type: string, leaves: Leaf[], value: Leaf['value']): Column {
    const shown = shownName(name, this.source, this.options);
    const base = { name: shown.name, nameWidth: shown.width, firstLeaf: leaves.length };
    const fields = isTupleDataType(type) && this.source.flag('output_format_pretty_named_tuples_as_subcolumns', true)
      ? tupleFields(type) : [];
    if (fields[0]?.name !== undefined) {
      const children = fields.map((field, index) => this.column(field.name!, field.type, leaves,
        (row) => (value(row) as readonly unknown[])[index]));
      return { ...base, right: false, children, leafCount: leaves.length - base.firstLeaf, width: 0 };
    }
    const column: Column = { ...base, right: alignsRight(type), children: [], leafCount: 1, width: 0 };
    leaves.push({ column, value, text: typeText(type, this.options.text), number: isNumberType(type) });
    return column;
  }

  private cell(leaf: Leaf, row: readonly unknown[] | ((column: number) => unknown), start: number, limit: number): Cell {
    const { sink } = this;
    const value = leaf.value(row);
    const text = controlPicturesIf(decodeAnyBytes(sink.capture(() => leaf.text.cell(sink, value))), this.options);
    const lines = this.multiline && text.includes('\n') ? text.split('\n') : [text];
    const open = lines.length > 1 && lines.at(-1) === '';
    if (open) lines.pop();
    const cut = lines.map(() => false);
    const widths = lines.map((line, index) => {
      const width = displayWidth(line, start);
      if (limit <= 0 || width <= limit) return width;
      lines[index] = textBeforeWidth(line, start, limit);
      cut[index] = true;
      return limit;
    });
    return { lines, widths, cut, text, open };
  }

  write(): void {
    const { table, source } = this;
    const { rowCount } = table;
    const maxRows = source.number('output_format_pretty_max_rows', 1000);
    if (rowCount > 0) {
      if (maxRows === 0) this.sink.utf8(`${this.style === 'space' ? '\n' : ''}Showed 0 out of ${rowCount} rows.\n`);
      else {
        const head = rowCount > maxRows ? Math.ceil(maxRows / 2) : rowCount;
        const tail = rowCount > maxRows ? maxRows - head : 0;
        this.rows(rowCount, head, tail, maxRows, (row) => (column) => table.value(row, column));
      }
    }
    const { totals, extremes } = table;
    if (totals !== undefined) {
      this.sink.ascii('\nTotals:\n');
      this.rows(1, 1, 0, Infinity, () => (column) => totals[column]);
    }
    if (extremes !== undefined) {
      this.sink.ascii('\nExtremes:\n');
      this.rows(2, 2, 0, Infinity, (row) => (column) => (row === 0 ? extremes.min : extremes.max)[column]);
    }
  }

  private rows(count: number, head: number, tail: number, maxRows: number, read: (row: number) => (column: number) => unknown): void {
    const { sink, source } = this;
    const shown = head + tail;
    const indexes = [...Array.from({ length: head }, (_, index) => index),
      ...Array.from({ length: tail }, (_, index) => count - tail + index)];
    const single = count === 1 && this.leaves.length === 1;
    const limit = single && !source.flag('output_format_pretty_max_value_width_apply_for_single_value')
      ? 0 : source.number('output_format_pretty_max_value_width', 10_000);
    const numberWidth = this.rowNumbers ? String(count).length + 2 : 0;
    // Tab stops depend on the position on the screen, so the columns are measured from left to right.
    const outer = this.style === 'space' ? 1 : 2;
    const cells: Cell[][] = indexes.map(() => []);
    let multiline = false;
    const widthOf = (column: Column, position: number): number => {
      let width = 0;
      if (column.children.length > 0) {
        let next = position;
        for (const child of column.children) next += widthOf(child, next) + 3;
        width = next - position - 3;
        column.width = width;
        if (column.nameWidth > width) width += widen(column, column.nameWidth - width);
      } else {
        width = column.nameWidth;
        const leaf = this.leaves[column.firstLeaf]!;
        indexes.forEach((row, index) => {
          const cell = this.cell(leaf, read(row), position, limit);
          cells[index]!.push(cell);
          if (cell.lines.length > 1 || cell.open) multiline = true;
          width = Math.max(width, ...cell.widths);
        });
        width = Math.min(width, this.maxPad);
      }
      column.width = width;
      return width;
    };
    let position = numberWidth + outer;
    for (const column of this.columns) position += widthOf(column, position) + 3;
    const totalWidth = position - numberWidth - 3 + (this.style === 'space' ? 0 : 2);
    const contentWidth = this.leaves.reduce((sum, leaf) => sum + leaf.column.width, 0);
    if (source.flag('output_format_pretty_fallback_to_vertical', true) &&
      this.leaves.length >= source.number('output_format_pretty_fallback_to_vertical_min_columns', 5) &&
      count <= source.number('output_format_pretty_fallback_to_vertical_max_rows_per_chunk', 10) &&
      (multiline || contentWidth >= source.number('output_format_pretty_fallback_to_vertical_min_table_width', 250))) {
      const { totals: _totals, extremes: _extremes, ...rest } = this.table;
      writeVertical(sink, { ...rest, rowCount: count, value: (row, column) => read(row)(column) }, source, prettyOptions(source, true));
      return;
    }

    const prefix = this.padding.repeat(numberWidth);
    this.header(prefix, true);
    indexes.forEach((row, index) => {
      if (tail > 0 && index === head) this.elision(prefix, totalWidth);
      else if (index > 0 && this.style === 'full') this.line(prefix, '├', '┼', '┤');
      this.row(cells[index]!, this.rowNumbers ? String(row + 1) : '', numberWidth);
      sink.boundary();
    });
    const footer = source.flag('output_format_pretty_display_footer_column_names', true) &&
      count >= source.number('output_format_pretty_display_footer_column_names_min_rows', 50);
    if (footer) this.header(prefix, false);
    else if (this.style !== 'space') this.line(prefix, '└', '┴', '┘');
    if (count >= maxRows) {
      if (this.style === 'space') sink.byte(10);
      sink.utf8(`Showed ${shown} out of ${count} rows.\n`);
    }
  }

  private line(prefix: string, left: string, middle: string, right: string): void {
    const { ascii } = this.options;
    const text = this.leaves.map((leaf) => this.grid.horizontal.repeat(leaf.column.width + 2)).join(ascii ? '+' : middle);
    this.sink.utf8(prefix + (ascii ? '+' : left) + text + (ascii ? '+' : right) + '\n');
  }

  private elision(prefix: string, width: number): void {
    if (this.style === 'full') this.line(prefix, '├', '┼', '┤');
    const { horizontal } = this.grid;
    let text = '';
    for (let index = 0; index < width; index += 1) text += index % 2 === 0 ? horizontal : ' ';
    this.sink.utf8(prefix + text + '\n');
    if (this.style === 'full') this.line(prefix, '├', '┼', '┤');
  }

  private row(cells: readonly Cell[], number: string, numberWidth: number): void {
    const { sink, options, padding, style } = this;
    const { color, ascii } = options;
    const height = Math.max(1, ...cells.map((cell) => cell.lines.length));
    const separator = style === 'space' ? padding : this.grid.vertical;
    const mark = (text: string): string => color ? GRAY + text + RESET : text;
    let tip = '';
    const last = this.leaves.length - 1;
    if (this.leaves[last]!.number) {
      tip = readableTip(cells[last]!.text, options.tipThreshold);
      if (color && tip !== '') tip = GRAY + tip + RESET;
    }
    for (let line = 0; line < height; line += 1) {
      let text = '';
      if (numberWidth > 0) {
        if (line > 0) text += padding.repeat(numberWidth);
        else text += padding.repeat(numberWidth - 2 - number.length) + (color ? `${GRAY}${number}. ${RESET}` : number + '. ');
      }
      if (style !== 'space') text += separator;
      for (let index = 0; index < cells.length; index += 1) {
        const cell = cells[index]!;
        const leaf = this.leaves[index]!;
        const { width } = leaf.column;
        if (index > 0) text += separator;
        const content = cell.lines[line];
        if (content === undefined) {
          text += padding.repeat(width + 2);
          continue;
        }
        text += line > 0 ? mark(ascii ? '>' : '↳') : padding;
        const shown = leaf.number && options.digitGroups ? highlightDigits(content)
          : !leaf.number && options.trailingSpaces ? highlightTrailing(content) : content;
        const fill = padding.repeat(Math.max(0, width - cell.widths[line]!));
        text += leaf.column.right ? fill + shown : shown + fill;
        const more = line + 1 < cell.lines.length || cell.open;
        if (cell.cut[line]!) text += mark(this.grid.cut);
        if (more) text += mark(ascii ? '\\' : '↴');
        else if (!cell.cut[line]!) text += padding;
      }
      if (style !== 'space') text += separator;
      sink.anyText(text + tip + '\n');
    }
  }

  /** The names above the rows, or mirrored below them. Named tuples get one more line for each level. */
  private header(prefix: string, top: boolean): void {
    if (this.style === 'space') {
      this.spaceHeader(prefix, top);
      return;
    }
    const levels = Array.from({ length: this.depth }, (_, level) => level);
    const lines = this.style === 'compact'
      ? levels.map((level) => this.compactNames(level, top))
      : [this.heavyBorder(top), ...levels.flatMap((level) => level === 0 ? [this.heavyNames(0)]
        : [this.heavyBranches(level - 1, top), this.heavyNames(level)]), this.heavyEdge(top)];
    for (const line of top ? lines : lines.reverse()) this.sink.utf8(prefix + line + '\n');
  }

  /** The cells of one header level: a column of that level, or undefined below a column without children. */
  private level(level: number): readonly { readonly column: Column | undefined; readonly width: number; readonly first: boolean }[] {
    let cells = this.columns.map((column): { column: Column | undefined; width: number; first: boolean } =>
      ({ column, width: column.width, first: false }));
    for (let current = 0; current < level; current += 1) {
      cells = cells.flatMap((cell): typeof cells => cell.column === undefined || cell.column.children.length === 0
        ? [{ column: undefined, width: cell.width, first: true }]
        : cell.column.children.map((child, index) => ({ column: child, width: child.width, first: index === 0 })));
    }
    return cells;
  }

  private name(column: Column, fill: string): string {
    const rest = fill.repeat(Math.max(0, column.width - column.nameWidth));
    const name = this.options.color ? BOLD + column.name + RESET : column.name;
    return column.right ? rest + name : name + rest;
  }

  private compactNames(level: number, top: boolean): string {
    const { ascii } = this.options;
    const { horizontal } = this.grid;
    const branch = top ? '┬' : '┴';
    const corners = level > 0 ? ['├', '┤'] : top ? ['┌', '┐'] : ['└', '┘'];
    let text = ascii ? '+' : corners[0]!;
    this.level(level).forEach((cell, index) => {
      if (index > 0) text += ascii ? '+' : level > 0 && cell.first ? '┼' : branch;
      text += cell.column === undefined ? horizontal.repeat(cell.width + 2)
        : horizontal + this.name(cell.column, horizontal) + horizontal;
    });
    return text + (ascii ? '+' : corners[1]!);
  }

  private heavyBorder(top: boolean): string {
    const { ascii } = this.options;
    const [left, middle, right] = ascii ? ['+', '+', '+'] : top ? ['┏', '┳', '┓'] : ['┗', '┻', '┛'];
    return left! + this.columns.map((column) => (ascii ? '-' : '━').repeat(column.width + 2)).join(middle) + right!;
  }

  private heavyNames(level: number): string {
    const bar = this.options.ascii ? '|' : '┃';
    const { padding } = this;
    return bar + this.level(level).map((cell) => cell.column === undefined ? padding.repeat(cell.width + 2)
      : padding + this.name(cell.column, padding) + padding).join(bar) + bar;
  }

  /** The line between a level and its children. */
  private heavyBranches(level: number, top: boolean): string {
    const { ascii } = this.options;
    const horizontal = ascii ? '-' : '━';
    const cells = this.level(level);
    const open = cells.map((cell) => cell.column !== undefined && cell.column.children.length > 0);
    const joint = (left: boolean, right: boolean): string => {
      if (ascii) return left || right ? '+' : '|';
      return left ? right ? '╋' : '┫' : right ? '┣' : '┃';
    };
    let text = joint(false, open[0]!);
    cells.forEach((cell, index) => {
      if (index > 0) text += joint(open[index - 1]!, open[index]!);
      text += open[index]! ? cell.column!.children.map((child) => horizontal.repeat(child.width + 2))
        .join(ascii ? '+' : top ? '┳' : '┻') : this.padding.repeat(cell.width + 2);
    });
    return text + joint(open.at(-1)!, false);
  }

  private heavyEdge(top: boolean): string {
    const { ascii } = this.options;
    const [left, middle, right] = ascii ? ['+', '+', '+'] : top ? ['┡', '╇', '┩'] : ['┢', '╈', '┪'];
    return left! + this.leaves.map((leaf) => (ascii ? '-' : '━').repeat(leaf.column.width + 2)).join(middle) + right!;
  }

  private spaceHeader(prefix: string, top: boolean): void {
    const lines = Array.from({ length: this.depth }, (_, level) => {
      const { padding } = this;
      let text = prefix + padding;
      const cells = this.level(level);
      cells.forEach((cell, index) => {
        if (index > 0) text += padding.repeat(3);
        text += cell.column === undefined ? padding.repeat(cell.width) : this.name(cell.column, padding);
      });
      return text + '\n';
    });
    if (!top) this.sink.byte(10);
    for (const line of top ? lines : lines.reverse()) this.sink.utf8(line);
    this.sink.byte(10);
  }
}

/** Distributes extra width evenly over the leaf columns below a long name. */
function widen(column: Column, extra: number, first = 0, leaves = column.leafCount): number {
  let added = 0;
  if (column.children.length === 0) added = Math.floor(extra / leaves) + (first < extra % leaves ? 1 : 0);
  else {
    for (const child of column.children) {
      added += widen(child, extra, first, leaves);
      first += child.leafCount;
    }
  }
  column.width += added;
  return added;
}

export function writePretty(
  sink: ByteSink, table: FormatTable, source: FormatSettings, style: PrettyStyle, escapes: boolean,
): void {
  if (table.columns.length === 0) return;
  new PrettyWriter(sink, table, source, style, escapes).write();
}
