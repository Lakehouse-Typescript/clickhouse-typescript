import type { ErrorName } from '../../../error-codes.js';
import { ClickHouseError } from '../../../error-definitions.js';
import { DEFAULT_INSERT_VALUE } from '../../../sql/ast.js';
import type { DataType } from '../../../storage/types.js';
import { blankValueForType } from '../../../storage/merge-tree.js';
import type { FormatSettings } from '../settings.js';
import { fail } from './byte-reader.js';
import { type InputSettings, inputSettings } from './input-settings.js';
import { createTypeReader, type TypeReader } from './type-input.js';

export interface InputColumn {
  readonly name: string;
  readonly type: string;
}

export type InputRow = Record<string, unknown>;

/** Produces rows one by one. `false` means the end of the data. */
export interface RowReader {
  readRow(row: InputRow): boolean;
  /** Moves to the next row after a parse error; formats without it cannot skip rows. */
  sync?(): void;
}

/** Errors that `input_format_allow_errors_num` and `input_format_allow_errors_ratio` can skip. */
export const PARSE_ERRORS: ReadonlySet<ErrorName> = new Set<ErrorName>([
  'CANNOT_PARSE_INPUT_ASSERTION_FAILED', 'CANNOT_PARSE_QUOTED_STRING', 'CANNOT_PARSE_DATE', 'CANNOT_PARSE_DATETIME',
  'CANNOT_PARSE_NUMBER', 'CANNOT_PARSE_UUID', 'CANNOT_PARSE_BOOL', 'CANNOT_READ_ARRAY_FROM_TEXT', 'CANNOT_READ_ALL_DATA',
  'TOO_LARGE_STRING_SIZE', 'ARGUMENT_OUT_OF_BOUND', 'INCORRECT_DATA', 'CANNOT_PARSE_IPV4', 'CANNOT_PARSE_IPV6',
  'UNKNOWN_ELEMENT_OF_ENUM', 'CANNOT_PARSE_ESCAPE_SEQUENCE', 'ATTEMPT_TO_READ_AFTER_EOF',
]);

/** The target columns with their readers and the rules for fields that are absent. */
export class InputTable {
  readonly input: InputSettings;
  readonly readers: readonly TypeReader[];
  private readonly positions = new Map<string, number>();
  private readonly lowerPositions = new Map<string, number>();
  /** Lower case names that several columns have. */
  private readonly ambiguous = new Set<string>();
  private readonly omittedDefaults: boolean;
  private readonly matching: string;
  readonly skipUnknown: boolean;
  private readonly omittedNull: boolean;

  constructor(readonly columns: readonly InputColumn[], readonly settings: FormatSettings, overrides: Partial<InputSettings> = {}) {
    this.input = inputSettings(settings, overrides);
    this.readers = columns.map((column) => createTypeReader(column.type, this.input));
    columns.forEach((column, index) => {
      this.positions.set(column.name, index);
      const lower = column.name.toLowerCase();
      if (this.lowerPositions.has(lower)) this.ambiguous.add(lower);
      else this.lowerPositions.set(lower, index);
    });
    this.omittedDefaults = settings.flag('input_format_defaults_for_omitted_fields', true);
    this.matching = settings.text('input_format_column_name_matching_mode', 'auto');
    this.skipUnknown = settings.flag('input_format_skip_unknown_fields', true);
    this.omittedNull = settings.flag('input_format_force_null_for_omitted_fields');
  }

  position(name: string): number | undefined {
    if (this.matching === 'ignore_case') {
      const lower = name.toLowerCase();
      if (this.ambiguous.has(lower)) fail('INCORRECT_DATA', `Ambiguous field (\`${name}\`) when processing data`);
      return this.lowerPositions.get(lower);
    }
    return this.positions.get(name) ?? (this.matching === 'match_case' ? undefined : this.lowerPositions.get(name.toLowerCase()));
  }

  /** A reader for a type inside of a column type. */
  readerFor(type: string): TypeReader {
    return createTypeReader(type, this.input);
  }

  set(row: InputRow, index: number, value: unknown): void {
    const column = this.columns[index]!;
    if (value === DEFAULT_INSERT_VALUE && column.type === 'Dynamic') {
      row[column.name] = null;
      return;
    }
    row[column.name] = value === DEFAULT_INSERT_VALUE && !this.omittedDefaults ? blankValueForType(column.type as DataType) : value;
  }

  private setOmittedNull(row: InputRow, index: number): void {
    const { name, type } = this.columns[index]!;
    if (!/^(?:LowCardinality\()?Nullable\(/.test(type)) {
      fail('TYPE_MISMATCH', `Cannot insert NULL value into a column \`${name}\` of type '${type}'`);
    }
    row[name] = DEFAULT_INSERT_VALUE;
  }

  /** Gives the columns without a value their default. */
  finish(row: InputRow): void {
    for (let index = 0; index < this.columns.length; index += 1) {
      if (row[this.columns[index]!.name] !== undefined) continue;
      if (this.omittedNull) this.setOmittedNull(row, index);
      else this.set(row, index, DEFAULT_INSERT_VALUE);
    }
  }

  unknownField(name: string): never {
    return fail('INCORRECT_DATA', `Unknown field found while parsing format: ${name}`);
  }
}

/** Reads all rows and applies the limits for rows with errors. */
export function readAllRows(reader: RowReader, table: InputTable): InputRow[] {
  const allowedCount = table.settings.number('input_format_allow_errors_num', 0);
  const allowedRatio = table.settings.number('input_format_allow_errors_ratio', 0);
  const rows: InputRow[] = [];
  let total = 0;
  let errors = 0;
  while (true) {
    const row: InputRow = {};
    try {
      total += 1;
      if (!reader.readRow(row)) return rows;
      table.finish(row);
      rows.push(row);
    } catch (error) {
      if (!(error instanceof ClickHouseError) || !PARSE_ERRORS.has(error.errorName)) throw error;
      const located = new ClickHouseError(error.errorName, `${error.message}: (at row ${total})\n`, { cause: error });
      if (reader.sync === undefined || (allowedCount === 0 && allowedRatio === 0)) throw located;
      errors += 1;
      if (errors > allowedCount && errors / total > allowedRatio) {
        throw new ClickHouseError(error.errorName, `${located.message}(Already have ${errors} errors out of ${total} rows, which is ` +
          `${errors / total} of all rows): (at row ${total})\n`, { cause: error });
      }
      reader.sync();
    }
  }
}
