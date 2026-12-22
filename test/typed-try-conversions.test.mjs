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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-typed-conversions-'));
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

test('date, time and UUID conversions provide typed fallbacks', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toDateOrNull('20240229') AS d,toDate32OrZero('bad') AS d32," +
      "toDateOrDefault('bad',toDate('2000-01-02')) AS fallback," +
      "toUnixTimestamp(toDateTimeOrNull(123,'UTC')) AS seconds," +
      "toTime64OrNull('-12:34:56.1234',3) AS t," +
      "toUUIDOrDefault('bad',toUUID('550e8400-e29b-41d4-a716-446655440000')) AS id"
    );
    assert.deepEqual(result.rows, [{ d: '2024-02-29', d32: '1900-01-01', fallback: '2000-01-02',
      seconds: 123, t: '-12:34:56.123', id: '550e8400-e29b-41d4-a716-446655440000' }]);
    for (const expression of [
      'toDateOrZero(1)', 'toDate32OrNull(1)', 'toDateTimeOrNull(toFloat64(1.5))',
      "toDateTime64OrDefault('bad')", "toDateTimeOrDefault('bad',toDateTime(1))",
      "toDateOrDefault('bad','2000-01-01')", "toTime64OrNull('12:00:00',10)",
      "toDateTime64OrNull('2024-01-01',toUInt16(3))",
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('typed conversions agree with ClickHouse on values and result types', { skip: !binary }, async () => {
  const expressions = [
    "toDateOrNull('20240229')", "toDateOrNull('2024-02-30')", "toDateOrNull('bad')",
    "toDate32OrNull('0000-01-01')", "toDate32OrZero('2024-13-01')",
    "toDate32OrZero('bad')", "toDateOrZero(toFixedString('bad',5))",
    "toDateOrNull(toInt64(-1))", "toDateOrNull(toUInt64('4294967296'))",
    "toDateOrNull(true)", "toDateOrNull(toUInt32(65536))",
    "toDateTimeOrNull(123,'UTC')", "toDateTimeOrNull(toInt64(-1),'UTC')",
    "toDateTimeOrNull('2024-01-01 12:34:56.123','UTC')",
    "toDateTimeOrZero('bad','UTC')", "toDateTime64OrNull(toInt64(-1),6,'UTC')",
    "toDateTime64OrNull('2024-01-01 12:34:56.123456',6,'UTC')",
    "toDateTime64OrZero('bad',3,'UTC')", "toDateTime64OrNull('',3,'UTC')",
    "toTimeOrNull('1:02')", "toTimeOrZero('bad')", "toTime64OrNull('-12:34:56.1234',3)",
    "toTime64OrNull('bad',6)", "toTime64OrZero('12:34:56.1234',6)",
    "toUUIDOrNull('550e8400e29b41d4a716446655440000')", "toUUIDOrNull('bad')",
    "toUUIDOrZero(toFixedString('abcdefghijklmnop',16))",
    "toUUIDOrNull(toFixedString('bad',5))",
    "toDateOrDefault('bad',toDate('2000-01-02'))",
    "toDate32OrDefault('bad',toDate32('2000-01-02'))",
    "toDateOrDefault(toDate32('1900-01-01'))",
    "toDate32OrDefault(toInt64(-1))", "toDateOrDefault(NULL)",
    "toDateTimeOrDefault('bad','UTC',toDateTime('2000-01-02','UTC'))",
    "toDateTime64OrDefault('bad',3,'UTC',toDateTime64('2000-01-02',3,'UTC'))",
    "toDateTime64OrDefault('02/03/2024',3,'UTC')",
    "toUUIDOrDefault('bad',toUUID('550e8400-e29b-41d4-a716-446655440000'))",
    "toUUIDOrDefault(1)", "toUUIDOrDefault(toUUID('550e8400-e29b-41d4-a716-446655440000'))",
    "toDateOrNull(CAST(NULL,'Nullable(String)'))", "toDateOrZero(CAST('bad','Nullable(String)'))",
    "toDateOrNull(CAST('2024-01-01','LowCardinality(String)'))",
    "toDateTimeOrZero(CAST('bad','LowCardinality(String)'),'UTC')",
    "toDateTime64OrNull(CAST('2024-01-01','LowCardinality(String)'),3,'UTC')",
    "toUUIDOrDefault(CAST('bad','LowCardinality(String)'))",
    "toTimeOrNull(CAST('12:34:56','LowCardinality(String)'))",
  ];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 8) {
      const group = expressions.slice(offset, offset + 8);
      const sql = 'SELECT ' + group.flatMap((expression, index) => [
        'toTypeName(' + expression + ') AS t' + index, expression + ' AS v' + index,
      ]).join(',');
      const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
        '-q', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'),
        reference.stdout, group.join('\n'));
    }
  });
});
