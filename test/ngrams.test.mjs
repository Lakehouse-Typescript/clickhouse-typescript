import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ngrams-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function native(sql, expectError = false) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '-q', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  if (expectError) assert.notEqual(result.status, 0);
  else assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('ngrams returns overlapping code-point windows with native null and padding behavior', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT ngrams('abcde',3) AS ascii,ngrams('é你😀x',2) AS unicode," +
      "ngrams(toFixedString('abc',5),2) AS fixed,ngrams('',1) AS empty," +
      "ngrams('abc',toUInt64('18446744073709551615')) AS large," +
      "ngrams(CAST(NULL AS Nullable(String)),2) AS nullable,ngrams(NULL,1) AS literal," +
      "ngrams('abc',toNullable(2)) AS size,toTypeName(ngrams(NULL,1)) AS type",
    );
    assert.deepEqual(result.rows, [{ ascii: ['abc', 'bcd', 'cde'], unicode: ['é你', '你😀', '😀x'],
      fixed: ['ab', 'bc', 'c\0', '\0\0'], empty: [], large: [], nullable: [], literal: null,
      size: ['ab', 'bc'], type: 'Nullable(Nothing)' }]);
    for (const expression of ["ngrams('abc')", "ngrams('abc',1,2)", "ngrams('abc',0)",
      "ngrams('abc',toInt8(2))", "ngrams('abc',2.0)", "ngrams('abc',materialize(2))",
      "ngrams('abc',CAST(NULL AS Nullable(UInt8)))", 'ngrams(123,2)']) {
      const sql = 'SELECT ' + expression;
      await assert.rejects(engine.execute(sql), undefined, expression);
      if (binary) native(sql, true);
    }
  });
});

test('ngrams agrees with ClickHouse for Unicode and arbitrary bytes', { skip: !binary }, async () => {
  let seed = 23990;
  const random = (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * limit);
  };
  const letters = ['a', 'é', '你', '😀', '\0', 'Ω', '\n'];
  const inputs = ['', 'abc', 'é你😀x'].map((value) => Buffer.from(value));
  for (let i = 0; i < 45; i++) {
    let text = '';
    for (let length = random(24); length > 0; length--) text += letters[random(letters.length)];
    inputs.push(Buffer.from(text), Buffer.from(Array.from({ length: random(24) }, () => random(256))));
  }
  const expressions = inputs.flatMap((input) => [1, 2, 3, 8].map((size) =>
    "ngrams(unhex('" + input.toString('hex') + "')," + size + ')'));
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 24) {
      const group = expressions.slice(offset, offset + 24);
      const sql = 'SELECT ' + group.map((expression, index) => expression + ' AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
  });
});
