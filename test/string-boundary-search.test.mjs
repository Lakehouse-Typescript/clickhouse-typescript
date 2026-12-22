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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-boundary-search-'));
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

test('prefix, suffix and subsequence searches use ClickHouse case mappings', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT startsWithCaseInsensitive('ClickHouse','CLICK') AS a,endsWithCaseInsensitive('ClickHouse','HOUSE') AS b," +
      "startsWithCaseInsensitiveUTF8('kxx','K') AS c,startsWithCaseInsensitiveUTF8('Kxx','k') AS d," +
      "hasSubsequence('ClickHouse','CkHe') AS e,hasSubsequenceCaseInsensitiveUTF8('K','k') AS f," +
      "startsWith([1,2,3],[1,2]) AS g,endsWith([1,NULL],[NULL]) AS h," +
      "startsWithCaseInsensitive(['Ab'],['aB']) AS i,hasSubsequenceUTF8(unhex('61ff62'),'b') AS j",
    );
    assert.deepEqual(result.rows, [{ a: 1, b: 1, c: 1, d: 0, e: 1, f: 1, g: 1, h: 1, i: 0, j: 0 }]);
    for (const expression of ["hasSubsequence(toFixedString('abc',3),'ac')", "startsWithUTF8(toFixedString('a',2),'a')",
      "startsWith([1],['1'])", "hasSubsequence(1,'a')", "endsWithCaseInsensitive('a')"]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('boundary searches agree with ClickHouse for bytes, Unicode and arrays', { skip: !binary }, async () => {
  const expressions = [
    "startsWith('abc','ab')", "endsWith('abc','bc')", "startsWithUTF8('éabc','é')", "endsWithUTF8('a漢','漢')",
    "startsWithCaseInsensitive(toFixedString('Ab',4),'aB')", "endsWithCaseInsensitive('AbC','BC')",
    "startsWithCaseInsensitiveUTF8('Жук','жУ')", "endsWithCaseInsensitiveUTF8('élan','LAN')",
    "startsWithCaseInsensitiveUTF8('kxx','K')", "startsWithCaseInsensitiveUTF8('Kxx','k')",
    "hasSubsequence('abcde','ace')", "hasSubsequenceCaseInsensitive('AbCd','acD')",
    "hasSubsequenceUTF8('картошка','кошка')", "hasSubsequenceCaseInsensitiveUTF8('K','k')",
    "hasSubsequenceUTF8(unhex('61ff62'),'b')", "startsWithUTF8(unhex('c32861'),unhex('c3'))",
    "endsWithUTF8(unhex('61c3'),unhex('c3'))", "startsWithCaseInsensitiveUTF8(unhex('ff61'),unhex('ff'))",
    "startsWith([toUInt8(1),2],[toInt16(1)])", "endsWith([1,NULL],[NULL])", "startsWith([],[])",
    "startsWith([toFloat64('nan')],[toFloat64('nan')])", "startsWithCaseInsensitive(['Ab'],['aB'])",
    "startsWithCaseInsensitiveUTF8([1,2],[1])", "hasSubsequence(CAST('abc','LowCardinality(String)'),'ac')",
    "startsWithCaseInsensitive(CAST(NULL,'Nullable(String)'),'a')",
  ];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 8) {
      const group = expressions.slice(offset, offset + 8);
      const sql = 'SELECT ' + group.map((expression, index) =>
        'toTypeName(' + expression + ') AS t' + index + ',' + expression + ' AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
  });
});
