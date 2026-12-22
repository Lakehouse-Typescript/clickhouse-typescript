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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-calendar-construct-'));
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

test('calendar constructors and interval helpers retain ClickHouse boundaries', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      makeDate(2024,60) AS leap, makeDate32(0,366) AS first_year,
      makeDate(2023,2,31) AS overflow, makeDate(2149,6,7) AS beyond,
      makeDateTime(2024,3,31,2,30,0,'Europe/Berlin') AS dst,
      makeDateTime64(1969,12,31,23,59,59,123,3,'UTC') AS negative,
      makeDateTime64(2024,1,1,0,0,0,1234567890,3,'UTC') AS fraction,
      toTypeName(makeDateTime64(2024,1,1,0,0,0,123,6,'UTC')) AS type,
      addDate(toDate('2024-01-31'),INTERVAL 1 MONTH) AS month,
      subDate(toDate('2024-03-01'),INTERVAL 1 DAY) AS day,
      timeDiff(toDateTime64('2024-01-01 00:00:00.999',3,'UTC'),
        toDateTime64('2024-01-01 00:00:01.001',3,'UTC')) AS seconds`);
    assert.deepEqual(result.rows, [{
      leap: '2024-02-29', first_year: '0000-12-31', overflow: '2023-03-03', beyond: '1970-01-01',
      dst: '2024-03-31 01:30:00', negative: '1969-12-31 23:59:59.123',
      fraction: '2024-01-01 00:00:00.999', type: "DateTime64(6, 'UTC')",
      month: '2024-02-29', day: '2024-02-29', seconds: 1n,
    }]);
    const dynamic = await engine.execute(`SELECT makeDate(2024,number+1,1) AS made,
      addDate(toDate('2024-01-01'),toIntervalDay(number)) AS shifted FROM numbers(3)`);
    assert.deepEqual(dynamic.rows.map((row) => [row.made, row.shifted]), [
      ['2024-01-01', '2024-01-01'], ['2024-02-01', '2024-01-02'], ['2024-03-01', '2024-01-03'],
    ]);
    for (const sql of [
      "SELECT makeDate('2024',1,1)", 'SELECT makeDate(2024)', 'SELECT makeDateTime(2024,1,1)',
      "SELECT makeDateTime(2024,1,1,0,0,0,'Not/AZone')",
      "SELECT makeDateTime64(2024,1,1,0,0,0,123,10,'UTC')",
      'SELECT makeDateTime64(2024,1,1,0,0,0,0,number) FROM numbers(2)',
      "SELECT addDate(toDate('2024-01-01'),1)", 'SELECT timeDiff(1,2)',
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('calendar constructors and interval helpers match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    'makeDate(2023,2,31)', 'makeDate32(0,366)', 'makeDate32(9999,12,31)',
    'makeDate(2024.9,2.9,29.9)', 'makeDate(toLowCardinality(toNullable(2024)),1,1)',
    "makeDateTime(2024,3,31,2,30,0,'Europe/Berlin')",
    "makeDateTime(2024,10,27,2,30,0,'Europe/Berlin')",
    "makeDateTime64(1969,12,31,23,59,59,123,3,'UTC')",
    "makeDateTime64(2024,1,1,0,0,0,1234567890,9,'UTC')",
    "makeDateTime64(2300,1,1,0,0,0,1,3,'UTC')",
    "addDate('2024-01-31',INTERVAL 1 MONTH)",
    "subDate(toDateTime64('2024-01-01 00:00:00.123',3,'UTC'),INTERVAL 1 MICROSECOND)",
    "timeDiff(toDateTime64('1969-12-31 23:59:59.999',3,'UTC'),toDateTime(0,'UTC'))",
  ];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 6) {
      const group = expressions.slice(offset, offset + 6);
      const sql = 'SELECT ' + group.flatMap((expression, index) => [
        'toTypeName(' + expression + ') AS t' + index, expression + ' AS v' + index,
      ]).join(',');
      const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
        '-q', sql + ' FORMAT RowBinary'], { timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'),
        reference.stdout, group.join('\n'));
    }
  });
});
