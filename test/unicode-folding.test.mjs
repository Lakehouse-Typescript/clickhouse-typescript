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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-unicode-folding-'));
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
  if (expectError) assert.notEqual(result.status, 0, sql);
  else assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('Unicode case folding and accent removal preserve their distinct forms', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT caseFoldUTF8('Straße ① ﬃ İ') AS folded,caseFoldUTF8('é') AS decomposed," +
      "removeDiacriticsUTF8('café Ångström ấ') AS accents,removeAccentsUTF8('❤️') AS alias," +
      "removeDiacriticsUTF8('각') AS hangul,caseFoldUTF8(CAST(NULL,'Nullable(String)')) AS n",
    );
    assert.deepEqual(result.rows, [{ folded: 'strasse ① ffi i̇', decomposed: 'é', accents: 'cafe Angstrom a',
      alias: '❤', hangul: '각', n: null }]);
    for (const expression of ["caseFoldUTF8(unhex('ff'))", "removeDiacriticsUTF8(unhex('c328'))",
      "caseFoldUTF8(toFixedString('a',2))", "removeDiacriticsUTF8(1)", "caseFoldUTF8()"] ) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('Unicode folding agrees with ClickHouse', { skip: !binary }, async () => {
  const inputs = ['Straße ① ﬃ İ', 'é', 'café Ångström ấ', '❤️', '각', 'किं', 'Σςσ', 'KⅠⅣ',
    '𐐀𐐨', 'a\u0301\u0327', '🧑🏽‍💻', ''];
  await withEngine(async (engine) => {
    const sql = 'SELECT ' + inputs.map((input, index) => {
      const value = "unhex('" + Buffer.from(input).toString('hex') + "')";
      return 'caseFoldUTF8(' + value + ') AS f' + index + ',removeDiacriticsUTF8(' + value + ') AS a' + index;
    }).join(',') + ",toTypeName(caseFoldUTF8(CAST('A','LowCardinality(String)'))) AS t";
    assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
  });
});
