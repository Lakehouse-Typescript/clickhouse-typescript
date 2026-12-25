const MAX_ENTRIES = 4_096;

/**
 * Remembers the results of a function of one short text, such as a type or a function name. Queries ask the same questions
 * about the same few types for every row. Results are shared, so callers must not change them. Errors are not remembered.
 */
export function memoizeByText<Text extends string, Result>(compute: (text: Text) => Result): (text: Text) => Result {
  const results = new Map<Text, Result>();
  return (text) => {
    const known = results.get(text);
    if (known !== undefined || results.has(text)) return known as Result;
    const result = compute(text);
    if (results.size >= MAX_ENTRIES) results.clear();
    results.set(text, result);
    return result;
  };
}
