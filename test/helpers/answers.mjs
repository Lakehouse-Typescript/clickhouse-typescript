import assert from 'node:assert/strict';
import { withFormatServer } from './format-server.mjs';

/**
 * Checks queries against `[query, answer]` pairs that come from ClickHouse 26.10.2.103. An answer is the rows in
 * the TabSeparated format, with "; " between rows and a space between values, without blanks at the
 * end, or the number of the error.
 */
export async function checkAnswers(answers, setup = []) {
  await withFormatServer(async (request) => {
    for (const sql of setup) {
      const { error, body } = await request(sql);
      assert.equal(error, undefined, `${sql}: ${body}`);
    }
    const wrong = [];
    for (const [sql, expected] of answers) {
      const { error, body } = await request(sql, { default_format: 'TabSeparated', session_timezone: 'UTC' });
      const text = body.toString();
      const answer = error ?? text.trimEnd().split('\n').join('; ').replaceAll('\t', ' ');
      if (answer !== (typeof expected === 'string' ? expected.trimEnd() : expected)) wrong.push({ sql, expected, answer: error === undefined ? answer : `${error} ${text}` });
    }
    assert.deepEqual(wrong, []);
  });
}
