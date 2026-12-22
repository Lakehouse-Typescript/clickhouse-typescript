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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-clamp-'));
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

test('clamp restricts values and validates bounds', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT clamp(-3,0,7) AS low,clamp(5,1,10) AS middle,
      clamp(15,0,7) AS high,clamp('z','a','m') AS text,clamp([2],[1],[3]) AS items,
      clamp(NULL,2,1) AS missing,clamp(CAST(NULL AS Nullable(Int32)),0,2) AS nullable,
      clamp(toFloat64('nan'),0.,1.) AS nan,toUInt8(clamp(true,2,3)) AS bool_byte`);
    assert.deepEqual(result.rows[0], {
      low: 0, middle: 5, high: 7, text: 'm', items: [2], missing: null, nullable: null, nan: 1, bool_byte: 2,
    });
    const dynamic = await engine.execute('SELECT clamp(number,1,3) AS value FROM numbers(6)', { nativeOutput: true });
    assert.deepEqual(dynamic.rows.map((row) => row.value), [1n, 1n, 2n, 3n, 3n, 3n]);
    for (const sql of [
      'SELECT clamp()', 'SELECT clamp(1,0)', 'SELECT clamp(1,0,2,3)', 'SELECT CLAMP(1,0,2)',
      'SELECT clamp(1,2,0)', 'SELECT clamp(CAST(NULL AS Nullable(Int32)),2,1)',
      "SELECT clamp(1,'a',2)", 'SELECT clamp(1)(1,0,2)',
      'SELECT clamp(toUInt256(1),toInt8(0),toUInt256(2))',
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('clamp types and values match ClickHouse', { skip: !binary }, async () => {
  const groups = [
    ['clamp(true,2,3)', 'clamp(0,true,2)', 'clamp(toInt16(-3),0,7)',
      "clamp(toDecimal32('1.23',2),0,2)", "clamp(toFloat64('nan'),0.,1.)",
      "clamp(toFloat64('-inf'),0.,1.)"],
    ["clamp('z','a','m')", "clamp(toFixedString('b',2),'a','z')",
      "clamp(toLowCardinality(toNullable(2)),0,1)", 'clamp(CAST(NULL AS Nullable(Int32)),0,2)',
      'clamp(NULL,2,1)'],
    ['clamp([2],[1],[3])', "clamp(tuple(2,'b'),tuple(1,'a'),tuple(3,'z'))",
      "clamp(map('b',2),map('a',1),map('z',3))",
      "clamp(toDate('2020-01-02'),toDate32('2019-01-01'),toDate('2022-01-01'))"],
  ];
  await withEngine(async (engine) => {
    for (const group of groups) {
      const sql = 'SELECT ' + group.map((expression, index) => expression + ' AS v' + index).join(',');
      const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
        '-q', sql + ' FORMAT RowBinaryWithNamesAndTypes'], { timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinaryWithNamesAndTypes'),
        reference.stdout, group.join('\n'));
    }
    const sql = 'SELECT clamp(number,1,3) AS a,clamp(toLowCardinality(number),0,2) AS b FROM numbers(4)';
    const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
      '-q', sql + ' FORMAT RowBinaryWithNamesAndTypes'], { timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinaryWithNamesAndTypes'),
      reference.stdout);
  });
});
