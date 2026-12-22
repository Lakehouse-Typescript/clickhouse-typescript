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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-overlay-'));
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

test('overlay and repetition follow ClickHouse indexing and bounds', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT overlay('abc','X',0) AS end,overlay('abc','XY',2,0) AS insert," +
      "overlay('abc','XY',2,-1) AS default_length,overlayUTF8('é你😀z','x',2,1) AS unicode," +
      "hex(overlay('é','X',2,1)) AS bytes,repeat('ab',3) AS repeated,space(-3) AS empty," +
      "repeat('ab',toUInt256('18446744073709551618')) AS wrapped,space(true) AS blank,repeat(NULL,2) AS n",
    );
    assert.deepEqual(result.rows, [{ end: 'abcX', insert: 'aXYbc', default_length: 'aXY', unicode: 'éx😀z',
      bytes: 'C358', repeated: 'ababab', empty: '', wrapped: 'abab', blank: ' ', n: null }]);
    for (const expression of ["overlay('abc','x',toUInt128(1))", "overlay(toFixedString('abc',4),'x',1)",
      "overlay('abc','x',1,1.5)", "repeat(toFixedString('ab',4),2)", "repeat('x',1.5)",
      "repeat('',1000001)", 'space(1000001)', 'space(toUInt128(3))', 'space(1.5)']) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('overlay agrees with ClickHouse for byte and code-point offsets', { skip: !binary }, async () => {
  const literal = (input) => "unhex('" + Buffer.from(input).toString('hex') + "')";
  const inputs = ['', 'abc', 'é你😀z', Buffer.from('80c06161e28062ff63', 'hex'), Buffer.from('808081', 'hex')];
  const replacements = ['', 'X', 'é😀', Buffer.from('c08061ff', 'hex')];
  const expressions = [];
  for (const name of ['overlay', 'overlayUTF8']) for (const input of inputs) for (const replacement of replacements) {
    for (const offset of [-9, -2, -1, 0, 1, 2, 9]) for (const length of [undefined, -1, 0, 2, 9]) {
      const args = [literal(input), literal(replacement), String(offset), ...(length === undefined ? [] : [String(length)])];
      expressions.push(name + '(' + args.join(',') + ')');
      expressions.push(name + '(' + args.map((arg) => 'materialize(' + arg + ')').join(',') + ')');
    }
  }
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 24) {
      const group = expressions.slice(offset, offset + 24);
      const sql = 'SELECT ' + group.map((expression, index) => 'hex(' + expression + ') AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
  });
});

test('repetition and overlay preserve nullable and low-cardinality types', { skip: !binary }, async () => {
  const expressions = [
    "repeat(CAST('ab','LowCardinality(String)'),2)", "repeat(CAST('ab','Nullable(String)'),2)",
    "repeat('ab',CAST(NULL,'Nullable(UInt8)'))", "space(CAST(NULL,'Nullable(UInt8)'))",
    "repeat(unhex('61ff'),3)", "repeat('ab',toInt128(-2))", "space(materialize(3))",
    "overlay(CAST('abc','LowCardinality(String)'),'x',1)", "overlayUTF8(CAST('abc','Nullable(String)'),'x',1)",
    "overlay('abc','x',toUInt64('18446744073709551615'))", "overlay('abc','x',1,toUInt64('18446744073709551615'))",
  ];
  await withEngine(async (engine) => {
    const sql = 'SELECT ' + expressions.map((expression, index) =>
      'toTypeName(' + expression + ') AS t' + index + ',hex(' + expression + ') AS v' + index).join(',');
    assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
  });
});
