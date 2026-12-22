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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-accurate-casts-'));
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

function native(sql) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '-q', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('accurate casts check numeric range and precision and support typed defaults', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT accurateCast(toInt16(127),'Int8') AS exact,accurateCastOrNull(toInt16(128),'Int8') AS overflow," +
      "accurateCastOrNull(toFloat64(1.5),'Int8') AS fraction,accurateCastOrNull(toFloat64(0.1),'Float32') AS loss," +
      "accurateCastOrNull(toUInt64('9007199254740993'),'Float64') AS wide," +
      "accurateCastOrNull('256','UInt8') AS text,accurateCastOrDefault('bad','Int8',toInt8(-7)) AS fallback," +
      "accurateCastOrDefault('bad','Nullable(Int8)',CAST(42,'Nullable(Int8)')) AS nullable_default," +
      "accurateCastOrDefault(CAST(NULL,'Nullable(Int16)'),'Nullable(Int8)',CAST(42,'Nullable(Int8)')) AS source_null," +
      "toString(accurateCastOrDefault('bad','Date32')) AS date_default," +
      "accurateCastOrNull(12,concat('UInt','8')) AS constant_type",
    );
    assert.deepEqual(result.rows, [{ exact: 127, overflow: null, fraction: null, loss: null, wide: null,
      text: null, fallback: -7, nullable_default: 42, source_null: null, date_default: '1900-01-01', constant_type: 12 }]);
    for (const expression of [
      "accurateCast(toInt16(128),'Int8')", "accurateCast('bad','Int8')",
      "accurateCastOrDefault('bad','Int8',42)", "accurateCastOrNull(1,'Array(UInt8)')",
      "accurateCastOrNull(1,'FixedString(3)')", "accurateCastOrNull(toBFloat16(1.25),'Decimal32(2)')",
      "accurateCastOrNull(toFixedString('bad',5),'Int8')", "accurateCast(toFixedString('256',5),'UInt8')",
      "accurateCastOrNull(1,number)", "accurateCastOrNull(1)",
    ]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
    }
  });
});

test('accurate casts preserve nested values and temporal precision', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT accurateCast([toInt16(1),toInt16(2)],'Array(UInt8)') AS a," +
      "accurateCastOrNull(tuple(toInt16(1),toInt16(256)),'Tuple(UInt8,UInt8)') AS bad_tuple," +
      "accurateCastOrNull(tuple(toInt16(1),toInt16(2)),'Tuple(UInt8,UInt8)') AS tuple_value," +
      "accurateCastOrNull(toTime64('00:00:01.259',3),'Time64(2)') AS lost_time," +
      "accurateCastOrNull(toTime64('00:00:01.259',3),'DateTime64(2)') AS lost_datetime," +
      "accurateCastOrNull(toFloat64(1.5),'Date') AS fractional_date," +
      "accurateCastOrNull(toInt64(-1),'Date') AS negative_date," +
      "toString(accurateCastOrNull(toFloat32(0.29),'Decimal32(2)')) AS decimal_value",
    );
    assert.deepEqual(result.rows, [{ a: [1, 2], bad_tuple: null, tuple_value: [1, 2],
      lost_time: null, lost_datetime: null, fractional_date: null, negative_date: null, decimal_value: '0.29' }]);
    await assert.rejects(engine.execute("SELECT accurateCast([toInt16(1),toInt16(256)],'Array(UInt8)')"));
  });
});

test('accurate casts agree with ClickHouse for scalar and temporal conversions', { skip: !binary }, async () => {
  const expressions = [
    "accurateCast(toInt16(-128),'Int8')", "accurateCastOrNull(toInt16(-129),'Int8')",
    "accurateCastOrNull(toUInt64('18446744073709551615'),'Int64')",
    "accurateCastOrNull(toUInt64('9007199254740993'),'Float64')",
    "accurateCastOrNull(toInt32(16777217),'Float32')", "accurateCastOrNull(toFloat64(1.25),'Float32')",
    "accurateCastOrNull(toFloat64('inf'),'Float32')", "accurateCastOrNull(toFloat64('nan'),'Int64')",
    "accurateCastOrNull(toFloat64(0.1),'Float32')", "accurateCastOrNull(toFloat32(0.29),'Decimal32(2)')",
    "accurateCastOrNull(toInt32(20000000),'Decimal32(2)')",
    "accurateCastOrNull(toInt64(21474837),'Decimal32(2)')",
    "accurateCastOrNull(toDecimal32('1.259',3),'Int8')",
    "accurateCastOrNull(toDecimal32('1.259',3),'DateTime64(2)')",
    "accurateCastOrNull('123','Int8')", "accurateCastOrNull('256','UInt8')",
    "accurateCastOrNull('-0','UInt8')", "accurateCastOrNull('1e2','Float64')",
    "accurateCastOrNull('TRUE','Bool')", "accurateCastOrNull('bad','Bool')",
    "accurateCastOrNull(toFixedString('123',5),'Int8')",
    "accurateCastOrNull(toFixedString('256',5),'UInt8')",
    "accurateCastOrNull(toFixedString('1.259',6),'Decimal32(2)')",
    "accurateCastOrNull('abcdef','FixedString(3)')",
    "accurateCastOrDefault('bad','Int8',toInt8(42))",
    "accurateCastOrDefault('bad','Nullable(Int8)',CAST(42,'Nullable(Int8)'))",
    "accurateCastOrDefault(CAST(NULL,'Nullable(Int16)'),'Int8')",
    "accurateCastOrDefault('bad','Date32')", "accurateCastOrNull(toFloat64(-1.5),'Date32')",
    "accurateCastOrNull(toInt64(-719528),'Date32')", "accurateCastOrNull(toInt64(2932896),'Date32')",
    "accurateCastOrNull(toInt64(4294967296),'Date')", "accurateCastOrNull(toFloat64(1.5),'Time')",
    "accurateCastOrNull(toFloat64(1.2345),'DateTime64(3)')",
    "accurateCastOrNull(toTime64('00:00:01.259',3),'Time64(2)')",
    "accurateCastOrNull(toTime64('00:00:01.250',3),'DateTime64(2)')",
    "accurateCastOrNull(toTime64('24:00:00.000',3),'Date')",
    "accurateCastOrNull(toDateTime64('2024-02-29 12:34:56.789',3,'UTC'),'Time64(2)')",
    "accurateCastOrNull(toDateTime64('2024-02-29 12:34:56.789',3,'UTC'),'DateTime64(2)')",
    "accurateCastOrNull(toDateTime64('1969-12-31 23:59:58.750',3,'UTC'),'Int64')",
    "accurateCastOrNull(toDateTime64('1969-12-31 23:59:58.750',3,'UTC'),'Float64')",
    "accurateCastOrNull(toDate32('1900-01-01'),'Date')",
    "accurateCastOrNull(tuple(toInt16(1),toInt16(256)),'Tuple(UInt8,UInt8)')",
    "accurateCastOrNull(tuple(toInt16(1),toInt16(2)),'Tuple(UInt8,UInt8)')",
    "accurateCast([toInt16(1),toInt16(2)],'Array(UInt8)')",
    "accurateCast('[256,128]','Array(UInt8)')",
    "accurateCastOrNull('(1,256)','Tuple(UInt8,UInt8)')",
    "accurateCast(CAST((1,2),'Tuple(a UInt16,b UInt16)'),'Tuple(b UInt8,a UInt8)')",
    "accurateCastOrNull(CAST((1,2),'Tuple(a UInt16,b UInt16)'),'Tuple(a UInt8,c Nullable(UInt8))')",
    "accurateCast(CAST((1,2),'Tuple(a UInt16,b UInt16)'),'Tuple(c UInt8,d UInt8)')",
    "accurateCastOrDefault(toDateTime64('2024-01-01',3,'UTC'),'DateTime64(2)',toDateTime64('2020-01-01',2))",
    "accurateCastOrDefault(CAST('bad','LowCardinality(String)'),'Int8')",
  ];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 8) {
      const group = expressions.slice(offset, offset + 8);
      const sql = 'SELECT ' + group.map((expression, index) =>
        'toTypeName(' + expression + ') AS t' + index + ',' + expression + ' AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'),
        native(sql), group.join('\n'));
    }
  });
});

test('accurate date and fixed-string casts follow ClickHouse parsing', { skip: !binary }, async () => {
  const dates = [
    '', '1', '20240101', '20240230', '2024-1-1', '2024/01!02', '2024.01.01',
    '2024 01 01', '2024-02-30', '2024-04-31', '2024-00-01', '2024-13-01',
    '2024-12-32', '0000-00-00', '0000-01-01', '1899-12-31', '1969-12-31',
    '2149-06-07', '9999-12-31', '2024-01-01 ', '2024-01-01 00:00:00',
    '2024-01-01 00:00:00.123', '2024-01-01T12345678',
  ];
  const expressions = ['Date', 'Date32'].flatMap((type) => dates.map((date) =>
    "accurateCastOrNull('" + date + "','" + type + "')"));
  expressions.push(
    "accurateCast(toFixedString('20240229',12),'Date')",
    "accurateCastOrNull(toFixedString('2024-02-29',12),'Date32')",
    "accurateCastOrNull(toFixedString('2024-02-29 12:34:56',19),'Date')",
    "accurateCastOrNull(toFixedString('550e8400-e29b-41d4-a716-446655440000',40),'UUID')",
    "accurateCastOrNull(toFixedString('abcdefghijklmnop',16),'UUID')",
    "accurateCastOrNull(toFixedString('abcdefghijklmnop',16),'IPv6')",
    "accurateCastOrNull(toFixedString('::1',3),'IPv6')",
    "accurateCastOrNull(toFixedString('::1',4),'IPv6')",
    "accurateCastOrNull(toFixedString('true',4),'Bool')",
    "accurateCastOrNull(toFixedString('true',5),'Bool')",
    "accurateCastOrNull(toFixedString('',3),'Int8')",
    "accurateCastOrNull(toFixedString('',3),'Int64')",
    "accurateCastOrNull(toFixedString('',3),'Decimal32(2)')",
  );
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 8) {
      const group = expressions.slice(offset, offset + 8);
      const sql = 'SELECT ' + group.map((expression, index) =>
        'toTypeName(' + expression + ') AS t' + index + ',' + expression + ' AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'),
        native(sql), group.join('\n'));
    }
    for (const expression of [
      "accurateCastOrNull(toFixedString('bad',6),'Date')",
      "accurateCastOrDefault(toFixedString('bad',6),'UUID')",
      "accurateCastOrNull(toFixedString('127.0.0.1',9),'IPv4')",
      "accurateCastOrNull(toFixedString('',3),'Float64')",
    ]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
    }
  });
});
