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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-capitalization-'));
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

test('capitalization and Soundex preserve ClickHouse word boundaries', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT initcap('foo_BAr 1ABC ÉCOLE') AS ascii,initcapUTF8('foo_BAr 1ABC ÉCOLE') AS unicode," +
      "initcapUTF8('ßETA ẞETA İSTANBUL KELVIN ١ABC ⅣABC 你ABC') AS special," +
      "soundex('Robert') AS r,soundex('Ashcraft') AS a,SOUNDEX('Tymczak') AS t,soundex('123') AS empty," +
      "toTypeName(initcap(toFixedString('abc',5))) AS fixed,initcap(NULL) AS n",
    );
    assert.deepEqual(result.rows, [{ ascii: 'Foo_Bar 1abc ÉCole', unicode: 'Foo_Bar 1abc École',
      special: 'ßEta ẞeta İstanbul Kelvin ١abc Ⅳabc 你abc', r: 'R163', a: 'A226', t: 'T522', empty: '0000',
      fixed: 'FixedString(5)', n: null }]);
    for (const expression of ["initcap(1)", "initcapUTF8(toFixedString('abc',4))", "soundex(toFixedString('abc',4))", 'soundex()']) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('capitalization and Soundex agree with ClickHouse for Unicode and bytes', { skip: !binary }, async () => {
  const inputs = ['', 'abc ABC 123abc', 'é你😀aBC', 'ßẞ İı K k', 'ǅǄǆ aΒΓ', 'ⅣⅧ²abc', 'Robert Rupert Ashcraft Tymczak',
    Buffer.from('61c06180e28062ff630064', 'hex')];
  const expressions = [];
  for (const name of ['initcap', 'initcapUTF8', 'soundex']) for (const input of inputs) {
    const literal = "unhex('" + Buffer.from(input).toString('hex') + "')";
    expressions.push(name + '(' + literal + ')', name + '(materialize(' + literal + '))');
  }
  expressions.push("initcap(toFixedString('abCD',6))", "initcap(CAST('abc','Nullable(String)'))",
    "soundex(CAST('Robert','LowCardinality(String)'))");
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 24) {
      const group = expressions.slice(offset, offset + 24);
      const sql = 'SELECT ' + group.map((expression, index) =>
        'toTypeName(' + expression + ') AS t' + index + ',hex(' + expression + ') AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
  });
});
