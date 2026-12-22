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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-calendar-trunc-'));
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

test('calendar truncation and age preserve types and count complete units', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      dateTrunc('year',toDate32('1900-05-15')) AS year,
      toTypeName(dateTrunc('day',toDate32('1900-05-15'))) AS day_type,
      DATE_TRUNC('week',toDate('2024-05-15')) AS week,
      toString(dateTrunc('microsecond',toDateTime64('1969-12-31 23:59:59.999999999',9,'UTC'))) AS micros,
      age('month',toDate('2024-01-31'),toDate('2024-02-29')) AS months,
      dateDiff('month',toDate('2024-01-31'),toDate('2024-02-29')) AS boundaries,
      age('week',toDate32('1900-01-01'),toDate32('2000-01-01')) AS weeks,
      age('hour',toDateTime64('2024-03-31 01:30:00',3,'Europe/Berlin'),
        toDateTime64('2024-03-31 03:29:59.999',3,'Europe/Berlin')) AS hours,
      toTypeName(dateTrunc('year',toLowCardinality(toDate('2024-05-15')))) AS low_type,
      toTypeName(age(toLowCardinality('day'),toDate('2024-01-01'),toDate('2024-01-02'))) AS age_low`);
    assert.deepEqual(result.rows, [{
      year: '1900-01-01', day_type: 'DateTime64(0)', week: '2024-05-13',
      micros: '1969-12-31 23:59:59.999999', months: 0n, boundaries: 1n, weeks: 5216n, hours: 0n,
      low_type: 'LowCardinality(Date)', age_low: 'LowCardinality(Int64)',
    }]);
    const rows = await engine.execute(`SELECT number,age('hour',toDateTime(number*3600,'UTC'),
      toDateTime(7200,'UTC')) AS hours FROM numbers(3)`);
    assert.deepEqual(rows.rows.map((row) => row.hours), [2n, 1n, 0n]);
    const legacy = await engine.execute(`SELECT
      toTypeName(dateTrunc('year',toDate32('1900-05-15'))) AS year_type,
      toTypeName(dateTrunc('day',toDateTime64('2024-05-15 14:37:42.123',3,'UTC'))) AS day_type
      SETTINGS function_date_trunc_return_type_behavior=1`);
    assert.deepEqual(legacy.rows, [{ year_type: 'Date', day_type: "DateTime('UTC')" }]);
    for (const sql of [
      "SELECT dateTrunc('months',toDate('2024-01-01'))",
      "SELECT dateTrunc('hour',toDate('2024-01-01'))",
      "SELECT dateTrunc('day',now(),'')",
      "SELECT dateTrunc(if(number=0,'day','year'),now()) FROM numbers(2)",
      "SELECT age('fortnight',today(),today())",
      "SELECT age(if(number=0,'day','year'),today(),today()) FROM numbers(2)",
      "SELECT CAST(1 AS LowCardinality(UInt8))",
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
    const enabled = await engine.execute(`SELECT toTypeName(CAST(1 AS LowCardinality(UInt8))) AS type
      SETTINGS allow_suspicious_low_cardinality_types=1`);
    assert.deepEqual(enabled.rows, [{ type: 'LowCardinality(UInt8)' }]);
  });
});

test('calendar truncation and age match ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    "dateTrunc('year',toDate32('1900-05-15'))",
    "dateTrunc('week',toDate('2024-05-15'))",
    "dateTrunc('quarter',toDateTime64('2024-05-15 14:37:42.123456789',9,'Europe/Berlin'))",
    "dateTrunc('microsecond',toDateTime64('1969-12-31 23:59:59.999999999',9,'UTC'))",
    "dateTrunc('hour',toDateTime64('2024-10-27 01:30:00.123',3,'UTC'),'Europe/Berlin')",
    "dateTrunc('year',toLowCardinality(CAST('2024-05-15' AS Nullable(Date))))",
    "dateTrunc(toLowCardinality('day'),toDateTime(0),'UTC')",
    "dateTrunc('day',toLowCardinality(toDateTime(0)),CAST(NULL AS Nullable(String)))",
    "age('week',toDate32('1900-01-01'),toDate32('2000-01-01'))",
    "age('month',toDate('2024-02-29'),toDate('2024-01-31'))",
    "age('nanosecond',toDateTime64('1969-12-31 23:59:59.999999999',9,'UTC'),toDateTime64(0,9,'UTC'))",
    "dateDiff('day',toDateTime('2024-01-01 23:30:00','UTC'),toDateTime('2024-01-02 00:30:00','UTC'),'Asia/Tokyo')",
    "age(toLowCardinality('day'),toDate('2024-01-01'),toDate('2024-01-02'))",
    "dateDiff('day',toLowCardinality(CAST(NULL AS Nullable(Date))),toDate('2024-01-02'))",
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
