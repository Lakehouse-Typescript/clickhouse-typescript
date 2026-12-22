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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-padding-'));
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

test('padding handles bytes, code points, aliases and integer bounds', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT leftPad('ab',7,'xy') AS l,rightPadUTF8('é你',5,'😀x') AS r," +
      "lpad('a',3) AS a,RPAD('a',3,'') AS b,hex(leftPad('é',3,'你')) AS bytes," +
      "rightPad('abcdef',3,'x') AS truncated,leftPad('a',toUInt128('18446744073709551617'),'x') AS wrapped," +
      "leftPad(NULL,1) AS n",
    );
    assert.deepEqual(result.rows, [{ l: 'xyxyxab', r: 'é你😀x😀', a: '  a', b: 'a  ', bytes: 'E4C3A9',
      truncated: 'abc', wrapped: 'a', n: null }]);
    for (const expression of ["leftPad('a',-1)", "rightPad('a',1000001)", "leftPad('a',1.5)",
      "leftPad(123,2)", "leftPad('a',2,materialize('x'))", "leftPad('a',2,toFixedString('x',1))",
      "leftPad('a')", "rightPad('a',2,'x','y')"]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('padding agrees with ClickHouse for Unicode and malformed bytes', { skip: !binary }, async () => {
  const literal = (input) => "unhex('" + Buffer.from(input).toString('hex') + "')";
  const inputs = ['', 'abc', 'é你😀x', Buffer.from('8061c0af62ff', 'hex'), Buffer.from('eda08080f180', 'hex')];
  const pads = ['', 'x', 'xy', 'é你😀', Buffer.from('80c0a1f580', 'hex')];
  const expressions = [];
  for (const name of ['leftPad', 'rightPad', 'leftPadUTF8', 'rightPadUTF8']) {
    for (const input of inputs) for (const pad of pads) for (const length of [0, 1, 2, 4, 8]) {
      const source = literal(input);
      expressions.push(name + '(' + source + ',' + length + ',' + literal(pad) + ')');
      expressions.push(name + '(materialize(' + source + '),materialize(' + length + '),' + literal(pad) + ')');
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

test('padding preserves nullable and low-cardinality result types', { skip: !binary }, async () => {
  const expressions = [
    "leftPad(toFixedString('ab',4),3,'x')", "leftPad(CAST('abc','Nullable(String)'),4,'x')",
    "leftPad('abc',CAST(NULL,'Nullable(UInt8)'),'x')", "leftPad('abc',4,CAST(NULL,'Nullable(String)'))",
    "leftPad(CAST('abc','LowCardinality(String)'),4,'x')", "leftPad('abc',4,CAST('x','LowCardinality(String)'))",
    "leftPad(materialize('abc'),4,CAST('x','LowCardinality(String)'))",
    "leftPad(CAST('abc','LowCardinality(String)'),materialize(4),'x')",
    "leftPad(CAST('abc','LowCardinality(String)'),CAST(NULL,'Nullable(UInt8)'),'x')",
  ];
  await withEngine(async (engine) => {
    const sql = 'SELECT ' + expressions.map((expression, index) =>
      'toTypeName(' + expression + ') AS t' + index + ',hex(' + expression + ') AS v' + index).join(',');
    assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
  });
});
