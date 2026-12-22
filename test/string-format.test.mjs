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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-format-'));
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

test('format supports escaped braces and numbered or automatic fields', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT format('{1} {0} {1}','World','Hello') AS numbered,format('{{{}}}',42) AS braces," +
      "format('{} {}',true,[1,2]) AS values,format('plain',123) AS plain," +
      "hex(format(toFixedString('{}',4),'x')) AS fixed,format('{}',NULL) AS n",
    );
    assert.deepEqual(result.rows, [{ numbered: 'Hello World Hello', braces: '{42}', values: 'true [1,2]',
      plain: 'plain', fixed: '780000', n: null }]);
    for (const expression of ["format('x')", "format('{} {0}',1)", "format('{1}',1)", "format('{:03}',1)",
      "format('}',1)", "format('{',1)", "format(materialize('{}'),'x')", "format(123,'x')"]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('format agrees with ClickHouse for patterns and serialized values', { skip: !binary }, async () => {
  const expressions = [
    "format('{} {}','a',1)", "format('{1}:{0}:{1}',true,toDecimal32('1.20',2))", "format('{{}}',1)",
    "format('{{{}}}',42)", "format('no fields',1,2)", "format('{00}',1)",
    "format('{}|{}|{}',tuple('x',2),['a','b'],map('k',1))", "format('{}',toFixedString('a',3))",
    "format(toFixedString('{}',4),'x')", "format(unhex('ff7b7d80'),unhex('0061'))",
    "format(CAST('{}','LowCardinality(String)'),'a')", "format('{}',CAST(NULL,'Nullable(String)'))",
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
