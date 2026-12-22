import type { QueryResult } from './engine.js';

export function queryResultColumnValue(
  result: Pick<QueryResult, 'columns' | 'rows' | 'columnValues'>,
  rowIndex: number,
  columnIndex: number,
): unknown {
  if (result.columnValues !== undefined) return result.columnValues[rowIndex]?.[columnIndex];
  const name = result.columns[columnIndex];
  return name === undefined ? undefined : result.rows[rowIndex]?.[name];
}
