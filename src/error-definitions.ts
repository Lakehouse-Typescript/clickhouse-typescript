import { ERROR_CODES, type ErrorName } from './error-codes.js';

export class RowBinaryIncompleteError extends Error {
  constructor(readonly requiredLength: number) {
    super('RowBinary body ended before its declared value was complete');
  }
}

/** An error that carries the numeric code and the name ClickHouse clients look for. */
export class ClickHouseError extends Error {
  readonly code: number;

  constructor(readonly errorName: ErrorName, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ClickHouseError';
    this.code = ERROR_CODES[errorName];
  }
}

/** A table got another definition than the one that a statement was prepared for. The statement can be prepared again. */
export class TableChangedError extends ClickHouseError {
  constructor(database: string, table: string, statement: string) {
    super('ABORTED', `Table ${database}.${table} changed during ${statement}; retry the statement`);
  }
}

/** A state ended before its last field. `required` is the byte length that the reader needs to get past this point. */
export class IncompleteStateError extends ClickHouseError {
  constructor(readonly required: number) {
    super('CANNOT_READ_ALL_DATA', `Cannot read all data. Bytes expected: at least ${required}`);
  }
}

/** Match ClickHouseError and optionally narrow its code. */
export function isClickHouseError<
  Value extends ClickHouseError['code'],
>(
  error: unknown, code: Value, ...others: Value[]
): error is ClickHouseError & { readonly code: Value };
export function isClickHouseError(
  error: unknown, ...codes: ClickHouseError['code'][]
): error is ClickHouseError;
export function isClickHouseError(
  error: unknown, ...codes: ClickHouseError['code'][]
): error is ClickHouseError {
  return error instanceof ClickHouseError &&
    (codes.length === 0 || codes.includes(error.code));
}
