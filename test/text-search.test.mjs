import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-text-search-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const queries = [
  "SELECT tokens('a b_c 12é') AS a, splitByNonAlpha('a b_c 12é') AS b, tokens('ab_cd','ngrams',2) AS c",
  "SELECT tokens('é🐱a','ngrams',2) AS a, tokens('a b','array') AS b, tokens('','array') AS c",
  "SELECT tokens('a--b,c','splitByString',['--',',']) AS a, tokens('a,b,c','splitByString([\\',\\'])') AS b",
  "SELECT tokens('a1 b22, cc3!','splitByRegexp','[0-9]+') AS a, tokens('a1 b22, cc3!','splitByRegexp','([a-z]+)[0-9]+',1) AS b",
  "SELECT tokens('a_b _ -- 123.45 foo:bar a.b x\\'y _x_ __1_ 中文🐱é','asciiCJK') AS a",
  "SELECT tokens('hello 世界 123','icu','en') AS a, tokens('中文测试','icu','zh') AS b",
  "SELECT hasToken('a_b','a') AS a, hasTokenCaseInsensitive('AbC','abc') AS b, hasTokenCaseInsensitive('ÄBC','äbc') AS c",
  "SELECT hasAnyTokens('a b','a c') AS a, hasAllTokens('a b',['a','b']) AS b, hasPhrase('a b c','b c') AS c",
  "SELECT hasAnyTokens(['a b','c d'],'b c') AS a, hasPhrase(['a b','c d'],'b c') AS b, hasAllTokens('a',[]) AS c",
  "SELECT hasAnyToken('abcd','bc','ngrams(2)') AS a, hasAllToken('abcd',['ab','bc'],'ngrams(2)') AS b",
  "SELECT hasTokenOrNull('abc','a b') AS a, hasAllTokens('a',['a','']) AS b, hasPhrase('a b',['a','','b']) AS c",
  "SELECT tokens(NULL) AS a, hasToken(NULL,'a') AS b, tokens(CAST(NULL,'Nullable(String)')) AS c",
  "SELECT splitByNonAlpha('a--b--',1) AS a, splitByNonAlpha('a--b--',2) AS b, splitByNonAlpha('---',1) AS c SETTINGS splitby_max_substrings_includes_remaining_string=1",
  "SELECT sparseGrams('abcdef') AS a, tokens('abcdef','sparseGrams(3,5)') AS b, sparseGramsUTF8('é🐱abcd') AS c",
];

test('tokenization and searches handle separators, Unicode, arrays and nulls', async () => {
  await withEngine(async (engine) => {
    const expected = [
      { a: ['a','b','c','12é'], b: ['a','b','c','12é'], c: ['ab','b_','_c','cd'] },
      { a: ['é🐱','🐱a'], b: ['a b'], c: [] },
      { a: ['a','b','c'], b: ['a','b','c'] },
      { a: ['a',' b',', cc','!'], b: ['a','b','cc'] },
      { a: ['a_b','123.45','foo:bar','a.b',"x'y",'_x_','__1_','中','文','🐱','é'] },
      { a: ['hello','世界','123'], b: ['中文','测试'] },
      { a: 1, b: 1, c: 0 }, { a: 1, b: 1, c: 1 }, { a: 1, b: 1, c: 0 },
      { a: 1, b: 1 }, { a: null, b: 0, c: 1 }, { a: null, b: null, c: [] },
      { a: ['a--b--'], b: ['a','b--'], c: [] },
      { a: ['abc','bcd','cde','def','cdef'], b: ['abc','bcd','cde','def','cdef'],
        c: ['é🐱a','🐱ab','é🐱ab','abc','é🐱abc','bcd','é🐱abcd'] },
    ];
    for (const [index, sql] of queries.entries()) {
      assert.deepEqual((await engine.execute(sql)).rows, [expected[index]], sql);
    }
  });
});

test('text search validates arguments and keeps nullable return types', async () => {
  await withEngine(async (engine) => {
    for (const sql of [
      "SELECT tokens('abc','ngrams',0)", "SELECT tokens('abc','splitByString',[])",
      "SELECT tokens('abc','splitByRegexp','x*',1)", "SELECT tokens('abc','splitByRegexp','(')",
      "SELECT tokens('abc','SPLITBYNONALPHA')", "SELECT hasToken('abc','a b')",
      "SELECT hasAnyTokens('abc', ['a',NULL])", "SELECT splitByNonAlpha('abc',1.5)",
    ]) await assert.rejects(engine.execute(sql), sql);
    await engine.execute('CREATE TABLE t (s String,n String) ENGINE=Memory');
    await engine.execute("INSERT INTO t VALUES ('abc','abc')");
    await assert.rejects(engine.execute('SELECT hasAnyTokens(s,n) FROM t'));
    const result = await engine.execute(
      "SELECT toTypeName(tokens(NULL)) AS a, toTypeName(tokens(CAST(NULL,'Nullable(String)'))) AS b, " +
      "toTypeName(hasTokenOrNull('a','a')) AS c, toTypeName(hasToken(NULL,'a')) AS d",
    );
    assert.deepEqual(result.rows, [{ a: 'Nullable(Nothing)', b: 'Array(String)', c: 'Nullable(UInt8)', d: 'Nullable(Nothing)' }]);
    const functions = await engine.execute("SELECT name FROM system.functions WHERE name IN ('tokens','hasPhrase','hasAnyTokens') ORDER BY name");
    assert.deepEqual(functions.rows, [{ name: 'hasAnyTokens' }, { name: 'hasPhrase' }, { name: 'tokens' }]);
  });
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('text search results match ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    for (const sql of queries) {
      const reference = spawnSync(binary, ['local', '--query', sql + ' FORMAT JSONEachRow'], { encoding: 'utf8', timeout: 30000 });
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual((await engine.execute(sql)).rows, [JSON.parse(reference.stdout)], sql);
    }
  });
});
