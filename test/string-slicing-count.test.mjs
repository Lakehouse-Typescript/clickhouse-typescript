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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-slicing-'));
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

test('string slicing, counting and match settings follow ClickHouse', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT firstLine('abc\\rdef') AS line,left('abcde',-2) AS l,right('abcde',-2) AS r," +
      "leftUTF8('é你😀x',2) AS lu,rightUTF8('é你😀x',2) AS ru," +
      "substringIndex('a,b,c',',',-2) AS i,substringIndexUTF8('a你b你c','你',1) AS u," +
      "countSubstrings('aaaa','aa') AS c,countSubstringsCaseInsensitive('aAa','aa') AS ci," +
      "countSubstringsCaseInsensitiveUTF8('éÉaAé','é',2) AS cu," +
      "countMatches('aAa','a*') AS m,countMatchesCaseInsensitive('aAa','a?') AS mi," +
      "countSubstrings('abc','') AS empty,left(NULL,1) AS n",
    );
    assert.deepEqual(result.rows, [{ line: 'abc', l: 'abc', r: 'cde', lu: 'é你', ru: '😀x', i: 'b,c', u: 'a',
      c: 2n, ci: 1n, cu: 2n, m: 2n, mi: 3n, empty: 0n, n: null }]);
    const legacy = await engine.execute("SELECT countMatches('aAa','a*') AS n SETTINGS count_matches_stop_at_empty_match=1");
    assert.deepEqual(legacy.rows, [{ n: 1n }]);
    const bytes = await engine.execute(
      "SELECT hex(rightUTF8(unhex('61626380'),2)) AS constant," +
      "hex(rightUTF8(materialize(unhex('61626380')),2)) AS materialized," +
      "countSubstringsCaseInsensitiveUTF8('k','K') AS forward," +
      "countSubstringsCaseInsensitiveUTF8('K','K') AS reverse," +
      "countSubstringsCaseInsensitiveUTF8('xǅ','xǆ') AS titlecase," +
      "countSubstringsCaseInsensitiveUTF8('ა','Ა') AS georgian," +
      "countSubstringsCaseInsensitiveUTF8('ƛ','Ƛ') AS newer," +
      "countSubstringsCaseInsensitiveUTF8('xß','xẞ') AS sharp_s",
    );
    assert.deepEqual(bytes.rows, [{ constant: '6263', materialized: '626380', forward: 1n, reverse: 0n,
      titlecase: 0n, georgian: 0n, newer: 0n, sharp_s: 1n }]);
    for (const expression of ["substringIndex('abc','xx',1)", "substringIndexUTF8('abc','',1)",
      "substringIndex('abc',materialize(','),1)", "substringIndex('abc',',',1.5)",
      "leftUTF8(toFixedString('abc',4),1)", "left('abc',toUInt128(2))", "left('abc',toFloat64('inf'))",
      "countSubstrings('abc','a',-1)", "countMatches('abc',materialize('a'))", "firstLine(1)"]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('string slicing and counting agree with ClickHouse for Unicode and bytes', { skip: !binary }, async () => {
  const literal = (input) => "unhex('" + Buffer.from(input).toString('hex') + "')";
  const inputs = ['', 'abc', 'a,b,c,', 'é你😀é你x', 'a\r\nb\nc', 'aAaAa',
    Buffer.from('80f09f988061c0af62ff63', 'hex'), Buffer.from('61eda08062e28063', 'hex')];
  const expressions = [];
  for (const input of inputs) {
    const s = literal(input);
    expressions.push('firstLine(' + s + ')');
    for (const name of ['left', 'right', 'leftUTF8', 'rightUTF8']) {
      for (const size of [-9, -3, -1, 0, 1, 2, 4, 20]) expressions.push(name + '(' + s + ',' + size + ')');
    }
    for (const name of ['substringIndex', 'substringIndexUTF8']) {
      const delimiters = name.endsWith('UTF8') ? [',', 'é', '你', '\0'] : [',', '\0'];
      for (const delimiter of delimiters) for (const size of [-3, -1, 0, 1, 2, 8]) {
        expressions.push(name + '(' + s + ',' + literal(delimiter) + ',' + size + ')');
      }
    }
    for (const name of ['countSubstrings', 'countSubstringsCaseInsensitive', 'countSubstringsCaseInsensitiveUTF8']) {
      for (const needle of ['', 'a', 'é', '你', ',']) for (const start of [0, 2, 5]) {
        expressions.push(name + '(' + s + ',' + literal(needle) + ',' + start + ')');
      }
    }
  }
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 24) {
      const group = expressions.slice(offset, offset + 24);
      const sql = 'SELECT ' + group.map((expression, index) => expression + ' AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
  });
});

test('regular expression counts agree with ClickHouse and honor empty-match settings', { skip: !binary }, async () => {
  const literal = (input) => "unhex('" + Buffer.from(input).toString('hex') + "')";
  const inputs = ['', 'abc', 'aAa', 'é😀a', 'a\nb', Buffer.from('61ff62eda08063', 'hex')];
  const patterns = ['', '.', 'a', 'a*', 'a?', '^', '$', '^|.', '\\b.', '[aA]', 'é', '.*', '[0-9]+'];
  await withEngine(async (engine) => {
    for (const legacy of [0, 1]) {
      const expressions = inputs.flatMap((input) => patterns.flatMap((pattern) =>
        ['countMatches', 'countMatchesCaseInsensitive'].map((name) => name + '(' + literal(input) + ',' + literal(pattern) + ')')));
      for (let offset = 0; offset < expressions.length; offset += 24) {
        const group = expressions.slice(offset, offset + 24);
        const sql = 'SELECT ' + group.map((expression, index) => expression + ' AS v' + index).join(',') +
          ' SETTINGS count_matches_stop_at_empty_match=' + legacy;
        assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
      }
    }
  });
});
