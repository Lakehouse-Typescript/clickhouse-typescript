import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClickHouseEngine, MergeTreeStore } from '../../dist/index.js';
import { describeError } from '../../dist/error-classification.js';
import { decodeNativeBlock, encodeNativeBlock, NativeBufferReader } from '../../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary } from '../../dist/protocol/row-binary.js';
import { formatResult } from '../../dist/protocol/text-formats.js';

export async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-functions-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

/** The rows of a query in the TabSeparated format, joined with ` | `. */
export async function queryText(engine, sql) {
  const body = formatResult(await engine.execute(sql), 'TabSeparated', 0).body;
  return body.toString().replace(/\n+$/, '').replaceAll('\n', ' | ');
}

function isQuery(text) { return /^(?:SELECT|WITH)\b/.test(text); }

/**
 * Compares expressions with the answers of a ClickHouse 26.10 server. An answer holds the type and the value of an expression,
 * or the rows of a complete query.
 */
export async function checkAnswers(answers) {
  await withEngine(async (engine) => {
    for (const [expression, expected] of Object.entries(answers)) {
      const sql = isQuery(expression) ? expression : `SELECT toTypeName(${expression}), ${expression}`;
      let actual;
      try { actual = await queryText(engine, sql); } catch (error) { actual = String(error); }
      assert.equal(actual, expected, expression);
    }
  });
}

/** Checks that each expression fails with the error name and the start of the message that a ClickHouse 26.10 server gives. */
export async function checkErrors(errors) {
  await withEngine(async (engine) => {
    for (const [expression, [name, message]] of Object.entries(errors)) {
      const sql = isQuery(expression) ? expression : `SELECT ${expression}`;
      let actual;
      try { await engine.execute(sql); } catch (error) { actual = describeError(error); }
      assert.equal(actual?.name, name, `${expression}: ${actual?.message}`);
      assert.ok(actual.message.includes(message), `${expression}: ${actual.message}, expected ${message}`);
    }
  });
}

/** Checks that states survive the Native and RowBinary formats, and returns the state type. */
export async function checkStateFormats(engine, sql) {
  const result = await engine.execute(sql);
  const native = await decodeNativeBlock(new NativeBufferReader(encodeNativeBlock(result)), 0);
  assert.deepEqual(native.rows, result.rows, `Native: ${sql}`);
  assert.deepEqual(decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result), result.rows, `RowBinary: ${sql}`);
  return result.columnTypes[0];
}
