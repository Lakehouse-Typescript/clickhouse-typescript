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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-compare-'));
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

test('substring comparison uses zero padding, signed bytes and unsigned offsets', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT compareSubstrings('a',unhex('6100'),0,0,9) AS padded," +
      "compareSubstrings('',unhex('00'),0,0,1) AS empty," +
      "compareSubstrings(unhex('ff'),unhex('00'),0,0,1) AS signed," +
      "compareSubstrings('abc','xyz',0,0,0) AS zero," +
      "compareSubstrings('abc','xyz',1,1,2) AS offset," +
      "compareSubstrings('z','a',toUInt256('18446744073709551616'),0,1) AS wrapped," +
      "compareSubstrings(NULL,'x',0,0,1) AS n",
    );
    assert.deepEqual(result.rows, [{ padded: 0, empty: -1, signed: -1, zero: 0, offset: -1, wrapped: 1, n: null }]);
    for (const expression of ["compareSubstrings('a','b')", "compareSubstrings('a','b',toInt8(0),0,1)",
      "compareSubstrings('a','b',materialize(0),0,1)", "compareSubstrings(1,'b',0,0,1)",
      "compareSubstrings('a','b',0,0,1.5)"]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('substring comparison agrees with ClickHouse for bytes and fixed strings', { skip: !binary }, async () => {
  const literal = (input) => "unhex('" + Buffer.from(input).toString('hex') + "')";
  const inputs = ['', 'abc', 'é你', Buffer.from('00ff00', 'hex'), Buffer.from('610000', 'hex'), Buffer.from('7f80', 'hex')];
  const expressions = [];
  for (const a of inputs) for (const b of inputs) for (const [x, y, size] of [[0, 0, 8], [1, 0, 2], [0, 1, 0], [9, 2, 1]]) {
    expressions.push('compareSubstrings(' + [literal(a), literal(b), x, y, size].join(',') + ')');
    expressions.push('compareSubstrings(materialize(' + literal(a) + '),materialize(' + literal(b) + '),' + x + ',' + y + ',' + size + ')');
  }
  expressions.push("compareSubstrings(toFixedString('abc',5),'abc',0,0,9)",
    "compareSubstrings('abc',toFixedString('abc',5),0,0,9)",
    "compareSubstrings(toFixedString('a',3),toFixedString('ab',5),0,0,9)");
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 24) {
      const group = expressions.slice(offset, offset + 24);
      const sql = 'SELECT ' + group.map((expression, index) => expression + ' AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
  });
});

test('substring comparison preserves nullable and low-cardinality types', { skip: !binary }, async () => {
  const expressions = [
    "compareSubstrings(CAST('abc','LowCardinality(String)'),'ab',0,0,3)",
    "compareSubstrings(CAST('abc','LowCardinality(String)'),'ab',CAST(NULL,'Nullable(UInt8)'),0,3)",
    "compareSubstrings(CAST('abc','Nullable(String)'),'ab',0,0,3)",
    "compareSubstrings('abc','ab',toUInt256('18446744073709551616'),0,3)",
  ];
  await withEngine(async (engine) => {
    const sql = 'SELECT ' + expressions.map((expression, index) =>
      'toTypeName(' + expression + ') AS t' + index + ',' + expression + ' AS v' + index).join(',');
    assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
  });
});
