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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-translate-'));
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

test('translation maps, deletes and preserves bytes and types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT translate('abcéabc','ac','X') AS bytes,translate('aba','aa','XY') AS duplicate," +
      "translateUTF8('a你😀a','你a😀','好😀') AS unicode," +
      "hex(translateUTF8(unhex('c06161'),'a','x')) AS malformed," +
      "toTypeName(translate(toFixedString('abc',5),'ab','XY')) AS fixed," +
      "translate('abc',CAST(NULL,'Nullable(String)'),'x') AS n",
    );
    assert.deepEqual(result.rows, [{ bytes: 'XbéXb', duplicate: 'YbY', unicode: '😀好😀',
      malformed: 'C06178', fixed: 'FixedString(5)', n: null }]);
    for (const expression of ["translate('a','a','xy')", "translate('é','é','x')",
      "translate('abc',materialize('a'),'x')", "translateUTF8('abc','a',materialize('x'))",
      "translateUTF8(toFixedString('abc',5),'a','x')", "translate(toFixedString('abc',5),'ab','x')",
      "translateUTF8('a',unhex('c061'),'x')", "translateUTF8('a','a',unhex('80'))", "translate('a',1,'x')"]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('translation agrees with ClickHouse for Unicode and malformed bytes', { skip: !binary }, async () => {
  const literal = (input) => "unhex('" + Buffer.from(input).toString('hex') + "')";
  const inputs = ['', 'abcabc', 'é你😀aé', Buffer.from('80c06161e28062ff63', 'hex')];
  const mappings = [
    ['ab', 'XY'], ['aa', 'xy'], ['abc', ''], ['é你😀', '😀é'], ['aéa', '你xy'],
    [Buffer.from('61', 'hex'), Buffer.from('7880', 'hex')],
  ];
  const expressions = [];
  for (const name of ['translate', 'translateUTF8']) for (const input of inputs) for (const [from, to] of mappings) {
    if (name === 'translate' && (!/^[\x00-\x7f]*$/.test(String(from)) || !/^[\x00-\x7f]*$/.test(String(to)))) continue;
    const args = [literal(input), literal(from), literal(to)].join(',');
    expressions.push(name + '(' + args + ')', name + '(materialize(' + literal(input) + '),' + literal(from) + ',' + literal(to) + ')');
  }
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 24) {
      const group = expressions.slice(offset, offset + 24);
      const sql = 'SELECT ' + group.map((expression, index) => 'hex(' + expression + ') AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
  });
});

test('translation preserves fixed, nullable and low-cardinality types', { skip: !binary }, async () => {
  const expressions = [
    "translate(toFixedString('abc',5),'ab','XY')", "translate('abc',toFixedString('a',2),toFixedString('x',2))",
    "translate(CAST('abc','Nullable(String)'),'ab','XY')", "translate('abc',CAST(NULL,'Nullable(String)'),'x')",
    "translate(CAST('abc','LowCardinality(String)'),'ab','XY')", "translateUTF8('abc',CAST('a','LowCardinality(String)'),'x')",
  ];
  await withEngine(async (engine) => {
    const sql = 'SELECT ' + expressions.map((expression, index) =>
      'toTypeName(' + expression + ') AS t' + index + ',hex(' + expression + ') AS v' + index).join(',');
    assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
  });
});
