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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-time-slots-'));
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

test('time slots round timestamps and retain decimal precision', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      timeSlot(toDateTime64('2024-01-01 12:34:56.123',3,'UTC')) AS rounded,
      toString(timeSlots(toDateTime('2024-01-01 12:20:00','UTC'),toUInt32(600),toUInt32(300))) AS slots,
      toString(timeSlots(toDateTime64('2024-01-01 00:00:00.125',3,'UTC'),
        toDecimal64('1.000',3),toDecimal64('0.500',3))) AS wide,
      toTypeName(timeSlots(toDateTime64(0,3,'UTC'),toDecimal64('1.000',3))) AS type`);
    assert.deepEqual(result.rows, [{
      rounded: '2024-01-01 12:30:00',
      slots: "['2024-01-01 12:20:00','2024-01-01 12:25:00','2024-01-01 12:30:00']",
      wide: "['2024-01-01 00:00:00.000','2024-01-01 00:00:00.500','2024-01-01 00:00:01.000']",
      type: "Array(DateTime64(3, 'UTC'))",
    }]);
    const dynamic = await engine.execute(`SELECT timeSlot(toDateTime(1704067200+number*901,'UTC')) AS slot
      FROM numbers(3)`);
    assert.deepEqual(dynamic.rows.map((row) => row.slot), [
      '2024-01-01 00:00:00', '2024-01-01 00:00:00', '2024-01-01 00:30:00',
    ]);
    for (const sql of [
      "SELECT timeSlot('2024-01-01')",
      "SELECT timeSlot(toDateTime(0),'Not/AZone')",
      'SELECT timeSlots(toDateTime(0),1)',
      'SELECT timeSlots(toDateTime(0),toUInt32(1),toUInt32(0))',
      'SELECT timeSlots(toDateTime64(0,3),toDecimal64(1,3),toDecimal64(0,3))',
      'SELECT timeSlots(toDateTime(0),toUInt32(1),number) FROM numbers(2)',
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('time slots match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    "timeSlot(toDateTime64('1969-12-31 23:59:59.999',3,'UTC'))",
    "timeSlot(toDateTime64('2024-03-31 01:45:00.123',3,'Europe/Berlin'))",
    "timeSlot(toDateTime(0,'UTC'),'Asia/Kathmandu')",
    "timeSlots(toDateTime('2024-01-01 12:20:00','UTC'),toUInt32(600),toUInt32(300))",
    "timeSlots(toDateTime64('2024-01-01 00:00:00.125',3,'UTC'),toDecimal64('1.000',3),toDecimal64('0.500',3))",
    "timeSlots(toDateTime64('1969-12-31 23:59:59.750',3,'UTC'),toDecimal64('1.000',3),toDecimal64('0.500',3))",
    "timeSlots(toDateTime(0,'UTC'),CAST(NULL AS Nullable(UInt32)),toUInt32(300))",
  ];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 4) {
      const group = expressions.slice(offset, offset + 4);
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
