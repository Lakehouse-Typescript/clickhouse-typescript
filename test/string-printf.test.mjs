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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-printf-'));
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

test('printf formats numeric and byte-string values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT printf('%%%s %04d', 'item', 42) AS a,printf('%#08x',toInt64(42)) AS b," +
      "printf('%hhd',toInt64(255)) AS c,printf('%.0f',toFloat64(2.5)) AS d," +
      "printf('%.3a',toFloat64(1000000)) AS e,printf('%5.2s','漢a') AS f,printf('%s',NULL) AS n",
    );
    assert.deepEqual(result.rows, [{ a: '%item 0042', b: '0x00002a', c: '-1', d: '2',
      e: '0x1.e85p+19', f: '   漢', n: null }]);
    for (const expression of ["printf('')", "printf('x',1)", "printf('%s')", "printf('%',1)",
      "printf('%s',1)", "printf('%d','x')", "printf('%f',1)", "printf('%q',1)",
      "printf('%2$d',1)", "printf('%*d',1)", "printf(toFixedString('%s',2),'x')",
      "printf('%s',[1])", "printf('%d',toInt128(1))"]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) native('SELECT ' + expression, true);
    }
  });
});

test('printf agrees with ClickHouse for flags, types and dynamic formats', { skip: !binary }, async () => {
  const expressions = [
    "printf('hello')", "printf('%%')", "printf('%1$d %1$d',1,2)", "printf('%s: %d','name',-42)",
    "printf('%d',toUInt64('18446744073709551615'))", "printf('%u',toInt8(-42))",
    "printf('%#08X',toInt64(42))", "printf('%#.3hhx',toInt64(256))", "printf('%#hho',toInt64(256))",
    "printf('%hhd',toInt64(255))", "printf('%hhu',toInt64(-1))", "printf('%Ld',toUInt64('18446744073709551615'))",
    "printf('%Lx',toInt64(-42))", "printf('%+.3d',1)", "printf('%08.3d',42)", "printf('%-08d',42)",
    "printf('%c',toInt64(255))", "printf('%05c',65)", "printf('%d',true)",
    "printf('%.0f',toFloat64(2.5))", "printf('%.1f',toFloat64(1.25))",
    "printf('%+08.2f',toFloat64(12.345))", "printf('%#.0f',toFloat64(12))",
    "printf('%#.6g',toFloat64(100))", "printf('%g',toFloat64(1000000))",
    "printf('%10.3e',toFloat64(12.345))", "printf('%.3a',toFloat64(1000000))",
    "printf('%012A',toFloat64(1))", "printf('%a',toFloat64(-0.0))",
    "printf('%+08f',toFloat64('inf'))", "printf('%A',toFloat64('nan'))",
    "printf('%s',toFixedString('é',4))", "printf('%.1s','éé')", "printf('%.1s','漢a')",
    "printf('%4s','漢a')", "printf('%4s','é')", "printf('%4s',unhex('ff61'))",
    "printf('%.2s',unhex('610062'))", "printf('%s',CAST('x','LowCardinality(String)'))",
    "printf(CAST('%s','LowCardinality(String)'),'x')", "printf('%s',CAST(NULL,'Nullable(String)'))",
  ];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 8) {
      const group = expressions.slice(offset, offset + 8);
      const sql = 'SELECT ' + group.map((expression, index) =>
        'toTypeName(' + expression + ') AS t' + index + ',' + expression + ' AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
    const sql = "SELECT number,printf(if(number%2=0,'%04d','%x'),toInt64(number+15)) AS value FROM numbers(6)";
    assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
  });
});
