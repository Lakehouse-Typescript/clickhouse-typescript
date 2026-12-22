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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-concat-'));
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

test('concatenation handles separators, serialization, NULLs and structured values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT concat() AS empty,concat('a',true,2) AS text,concatWithSeparator('|','a',1,true) AS sep," +
      "concat_ws(',', 'a',NULL,'b') AS n,concat([1,2],[3]) AS arr," +
      "concat(tuple(1,'a'),tuple(2,'b')) AS tup,hex(concat(toFixedString('a',3),'b')) AS fixed," +
      "concat(toFixedString('a',3)) AS single,concatAssumeInjective('a','b') AS injective",
    );
    assert.deepEqual(result.rows, [{ empty: '', text: 'atrue2', sep: 'a|1|true', n: null, arr: [1, 2, 3],
      tup: [1, 'a', 2, 'b'], fixed: '61000062', single: 'a', injective: 'ab' }]);
    for (const expression of ["concatAssumeInjective('a')", 'concatWithSeparator()',
      "concatWithSeparator(1,'a')", "concatWithSeparator(materialize(','),'a')"]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('concatenation agrees with ClickHouse for types and raw bytes', { skip: !binary }, async () => {
  const expressions = [
    'concat()', "concat('a')", 'concat(1)', 'concat(true)', "concat(toFixedString('a',3))",
    "concat(toFixedString('a',3),'b')", "concat('a',unhex('ff00'),toDecimal32('1.20',2),true)",
    "concat([1,2],[3])", "concat([toUInt8(1)],[toUInt16(300)])", "concat(['a'],['b'])",
    "concat(tuple(1,'a'),tuple(2,'b'))", "concat(map('a',1),map('b',2))", "concat([1,2])",
    "concatAssumeInjective()", "concatAssumeInjective([1,2],[3])", "concatAssumeInjective('a',true,2)",
    "concatWithSeparator(',')", "concatWithSeparator(materialize(','))", "concatWithSeparator('|',1,2,true)",
    "concatWithSeparator('|',tuple('x',2),['a','b'],map('x',1))", "concatWithSeparator('|',toDecimal32('1.20',2),[toDecimal32('1.20',2)])",
    "concatWithSeparator(toFixedString(',',3),toFixedString('a',3),'b')", "concat_ws(',', 'a',NULL,'b')",
    "concatWithSeparatorAssumeInjective(',', 'a','b')", "concat(CAST('a','LowCardinality(String)'),'b')",
    "concatWithSeparator(',',materialize('a'),CAST('b','LowCardinality(String)'))",
    "concatWithSeparator(materialize(','),CAST(NULL,'Nullable(String)'))",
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
