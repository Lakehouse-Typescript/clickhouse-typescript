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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-calendar-changes-'));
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

test('calendar changes preserve precision and bound invalid components', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      changeMonth(toDate('2023-01-31'),2) AS month,
      changeYear(toDate('2024-02-29'),2023) AS year,
      changeDay(toDate('2024-02-01'),31) AS day,
      changeHour(toDate32('1900-01-01'),12) AS hour,
      changeMinute(toDateTime64('1969-12-31 23:59:59.123456',6,'UTC'),1) AS minute,
      changeSecond(toDateTime64('2024-01-01 12:34:56.123456',6,'UTC'),60) AS minimum,
      toTypeName(changeHour(toLowCardinality(toDate32('2024-01-01')),1)) AS type`);
    assert.deepEqual(result.rows, [{
      month: '2023-03-03', year: '2023-03-01', day: '2024-03-02', hour: '1900-01-01 12:00:00.000',
      minute: '1969-12-31 23:01:59.123456', minimum: '0000-01-01 00:00:00.000000',
      type: 'DateTime64(3)',
    }]);
    const dynamic = await engine.execute("SELECT changeDay(toDate('2024-01-01'),number+1) AS day FROM numbers(3)");
    assert.deepEqual(dynamic.rows.map((row) => row.day), ['2024-01-01', '2024-01-02', '2024-01-03']);
    for (const sql of [
      "SELECT changeYear('2024-01-01',2020)", "SELECT changeDay(today(),1.5)",
      'SELECT changeDay(today(),toInt128(1))', 'SELECT changeMonth(today())',
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('calendar component changes match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    "changeMonth(toDate('2023-01-31'),2)", "changeYear(toDate('2024-02-29'),2023)",
    "changeDay(toDate32('0000-01-01'),31)", "changeHour(toDate32('9999-12-31'),23)",
    "changeYear(toDateTime64('2024-01-01 12:34:56.123456789',9,'UTC'),2262)",
    "changeMinute(toDateTime64('1969-12-31 23:59:59.123456',6,'UTC'),1)",
    "changeHour(toDateTime('2024-03-31 01:30:00','Europe/Berlin'),2)",
    "changeHour(toDateTime64('2024-10-27 01:30:00.123',3,'Europe/Berlin'),2)",
    "changeMonth(toLowCardinality(toDate32('2024-01-31')),2)",
    "changeDay(toDate('2024-01-01'),toLowCardinality(toNullable(2)))",
  ];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 5) {
      const group = expressions.slice(offset, offset + 5);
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
