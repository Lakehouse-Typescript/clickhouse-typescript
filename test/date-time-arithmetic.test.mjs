import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-date-time-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    try { await run(engine); }
    finally { await engine.closeReplication(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const expressions = [
  "toDate('1970-01-01') + toTime(-1)",
  "toTime(3600) + toDate('2024-03-31')",
  "toDate('2024-10-27') + toTime64('-01:02:03.123456',6)",
  "toTime64('01:02:03.123',3) + toDate32('1900-01-01')",
  "toDate32('1969-12-31') + toTime64('23:59:59.999999999',9)",
  "toDate32('2299-12-31') + toTime(3599999)",
  "toDateTime('2024-03-31 01:30:00','Europe/Berlin') + toTime(3600)",
  "toTime(-3600) + toDateTime('2024-10-27 02:30:00','Europe/Berlin')",
  "toDateTime('1970-01-01 00:00:00','UTC') - toTime(1)",
  "toDateTime64('1969-12-31 23:59:59.999999',6,'UTC') + toTime64('00:00:00.000001',6)",
  "toDateTime64('2024-10-27 02:30:00.123456',6,'Europe/Berlin') - toTime64('-00:00:01.234',3)",
  "toDateTime64('2024-01-01 00:00:00.123456789',9,'UTC') - toTime(1)",
  "toDateTime(0,'UTC') + toTime64(1,3)",
  "plus(toDate('2024-01-01'),toTime(1))",
  "minus(toDateTime64(1,6,'UTC'),toTime64(1,3))",
  "CAST(NULL AS Nullable(DateTime('UTC'))) + toTime(1)",
  "toDate32('1969-12-31') + CAST(NULL AS Nullable(Time64(3)))",
];

function select(items) {
  return 'SELECT ' + items.map((expression, index) => expression + ' AS c' + index).join(',');
}

test('date and time arithmetic selects the native result types and overflow behavior', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(select([
      "toTypeName(toDate('2024-01-01')+toTime(1))",
      "toTypeName(toDate32('1900-01-01')+toTime(1))",
      "toTypeName(toDateTime('2024-01-01 00:00:00','UTC')+toTime64(1,3))",
      "toTypeName(toDateTime64(1,6,'UTC')-toTime64(1,3))",
      "toString(toDate('2024-01-01')+toTime(-1))",
      "toUnixTimestamp(toDateTime(0,'UTC')-toTime(1))",
    ]) + " SETTINGS session_timezone='UTC'");
    assert.deepEqual(result.rows, [{ c0: 'DateTime', c1: 'DateTime64(0)', c2: "DateTime64(3, 'UTC')",
      c3: "DateTime64(6, 'UTC')", c4: '2023-12-31 23:59:59', c5: 4294967295 }]);
    assert.equal((await engine.execute("SELECT toUnixTimestamp(toDateTime(0,'UTC')-toTime(1)) AS v " +
      "SETTINGS date_time_overflow_behavior='saturate'")).rows[0].v, 0);
    await assert.rejects(engine.execute("SELECT toDateTime(0,'UTC')-toTime(1) " +
      "SETTINGS date_time_overflow_behavior='throw'"), /out of bounds/);
    await assert.rejects(engine.execute("SELECT 1 SETTINGS date_time_overflow_behavior='invalid'"), /setting/);
    for (const sql of ["SELECT toDate('2024-01-01')-toTime(1)",
      "SELECT toTime(1)-toDateTime(1)", 'SELECT toTime(1)+toTime(2)']) {
      await assert.rejects(engine.execute(sql), /Time/);
    }
    const sessionSettings = new Map();
    await engine.execute("SET date_time_overflow_behavior='saturate'", { sessionSettings });
    assert.equal((await engine.execute("SELECT toUnixTimestamp(toDateTime(0,'UTC')-toTime(1)) AS v",
      { sessionSettings })).rows[0].v, 0);
  });
});

test('date and time arithmetic matches ClickHouse types and binary values', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const queries = ['UTC', 'Europe/Berlin', 'America/New_York'].map((zone) =>
      select(expressions) + ` SETTINGS session_timezone='${zone}'`);
    for (const mode of ['ignore', 'saturate']) {
      queries.push(select([
        "toDate('1970-01-01') + toTime(-1)", "toDateTime(0,'UTC') - toTime(1)",
        "toDateTime64('9999-12-31 23:59:59.999',3,'UTC') + toTime64(1,3)",
      ]) + ` SETTINGS session_timezone='UTC',date_time_overflow_behavior='${mode}'`);
    }
    for (const sql of queries) {
      const native = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '--query', sql + ' FORMAT RowBinaryWithNamesAndTypes'], { timeout: 60_000 });
      assert.ifError(native.error);
      assert.equal(native.status, 0, native.stderr.toString());
      const result = await engine.execute(sql, { nativeOutput: true });
      assert.deepEqual(encodeRowBinary(result, 'RowBinaryWithNamesAndTypes'), native.stdout, sql);
    }
  });
});
