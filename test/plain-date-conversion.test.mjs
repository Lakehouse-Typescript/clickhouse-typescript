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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-date-casts-'));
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

test('date functions and casts share parsing and numeric conversion rules', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toDate('20240229') AS compact,CAST('2024-02-30','Date32') AS rollover," +
      "toDate32(-1) AS before_epoch,toDate(toFloat64(65536.5),'UTC') AS timestamp," +
      "CAST(toDate32('1900-01-01'),'Date') AS wrapped," +
      "toDate(toDateTime('2024-01-01 00:30:00','UTC'),'America/Los_Angeles') AS zoned," +
      "toDate32(toFloat64('nan')) AS minimum,toDate32(toFloat64('inf')) AS maximum"
    );
    assert.deepEqual(result.rows, [{
      compact: '2024-02-29', rollover: '2024-03-01', before_epoch: '1969-12-31',
      timestamp: '1970-01-01', wrapped: '2079-06-07', zoned: '2023-12-31',
      minimum: '0000-01-01', maximum: '9999-12-31',
    }]);
    for (const expression of [
      "toDate('bad')", "CAST('bad','Date32')", "toDate(toFloat64('inf'))",
      "toDate(toDecimal32('1.25',2))", "toDate32(toUUID('550e8400-e29b-41d4-a716-446655440000'))",
      "toDate(65536,'Not/AZone')", "toDate('2024-01-01',toFixedString('UTC',3))",
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('date conversions match ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    "toDate('2024-1-1')", "toDate('2024/02!29')", "toDate('2024-13-01')",
    "CAST('0000-01-01','Date')", "CAST('9999-12-31','Date')",
    "toDate32('0000-01-01')", "toDate32('2024-02-30')", "toDate32('2024-01-01 12:34:56.123')",
    "toDate(toFixedString('20240229',12))", "CAST(toFixedString('2024-02-29',12),'Date32')",
    'toDate(toInt8(-1))', 'toDate(toInt64(-100000))', 'toDate32(toFloat64(-1.5))',
    'toDate(toFloat64(65535.5))', 'toDate(toFloat64(65536.5))',
    "toDate(toUInt64('18446744073709551615'),'America/Los_Angeles')",
    "toDate32(toUInt64('18446744073709551615'),'Asia/Tokyo')",
    "toDate32(toFloat64('nan'))", "toDate32(toFloat64('-inf'))",
    "toDate32(toFloat64('inf'),'Asia/Tokyo')", "toDate32(toFloat64(2932896.5),'Asia/Tokyo')",
    'toDate(true)', 'toDate32(false)', "toDate(CAST('2024-02-29','LowCardinality(String)'))",
    "toDate32(CAST(NULL,'Nullable(String)'))", 'toDate(NULL)', "toDate(0,CAST(NULL,'Nullable(String)'))",
    "toDate('2024-01-01',CAST('UTC','LowCardinality(String)'))",
    "toDate(toDateTime('2024-01-01 00:30:00','UTC'),'America/Los_Angeles')",
    "toDate32(toDateTime64('1969-12-31 23:59:59.500',3,'UTC'),'Asia/Tokyo')",
    "CAST(toDateTime64('1969-12-31 23:59:59.500',3,'UTC'),'Date')",
    "CAST(toDate32('1900-01-01'),'Date')", "toDate(toTime64('-00:00:00.500',3))",
    "toDate32(toTime('25:00:00'),'America/Los_Angeles')",
    "toDate(1704069000,'America/Los_Angeles')", "toDate32(1704069000,'Asia/Tokyo')",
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
