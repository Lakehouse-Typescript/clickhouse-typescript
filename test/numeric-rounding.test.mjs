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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-numeric-rounding-'));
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

const cases = [
  ['round(toInt8(-128),-1)', 'Int8', '78'],
  ['roundBankers(toInt8(-25),-1)', 'Int8', 'EC'],
  ['floor(toInt8(-128),-1)', 'Int8', '6E'],
  ['ceil(toUInt8(255),-1)', 'UInt8', '00'],
  ['trunc(toInt8(-128),-1)', 'Int8', '88'],
  ["round(toDecimal32('1.25',2),1)", 'Decimal(9, 2)', '82000000'],
  ["roundBankers(toDecimal32('1.25',2),1)", 'Decimal(9, 2)', '78000000'],
  ["floor(toDecimal32('-1.25',2),1)", 'Decimal(9, 2)', '7EFFFFFF'],
  ["ceil(toDecimal32('-1.25',2),1)", 'Decimal(9, 2)', '88FFFFFF'],
  ["trunc(toDecimal32('-1.25',2),1)", 'Decimal(9, 2)', '88FFFFFF'],
  ["round(toFloat32('9.95'),1)", 'Float32', '00002041'],
  ["round(toFloat64('-0.1'))", 'Float64', '0000000000000080'],
  ["round(toLowCardinality(toFloat32('-0.1')))", 'LowCardinality(Float32)', '00000000'],
  ['ceil(true,-1)', 'Bool', '0A'],
  ['ceil(true,-2)', 'Bool', '64'],
  ['round(toInt8(-25),20)', 'Int8', 'E7'],
  ['round(CAST(toInt8(-25) AS Dynamic),-19)', 'Dynamic', '0700'],
  ['round(CAST(toInt8(-25) AS Variant(Int8,String)),-19)', 'Nullable(Int8)', '0000'],
  ["round(toFloat64('-0'),toLowCardinality(toInt8(-1)))", 'LowCardinality(Float64)', '0000000000000000'],
];

test('rounding preserves ClickHouse widths, scales and wrapped values', async () => {
  await withEngine(async (engine) => {
    for (const [expression, type, bytes] of cases) {
      const result = await engine.execute('SELECT ' + expression + ' AS v', { nativeOutput: true });
      assert.deepEqual(result.columnTypes, [type], expression);
      assert.equal(encodeRowBinary(result, 'RowBinary').toString('hex').toUpperCase(), bytes, expression);
    }
    for (const expression of [
      'round(toInt8(1),32768)',
      'round(materialize(toInt8(-25)),20)',
      'round(CAST(toInt8(-25) AS Dynamic),-20)',
      'round(CAST(toInt8(-25) AS Variant(Int8,String)),20)',
    ]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
    }
    await assert.rejects(engine.execute('SELECT round(toInt8(number),20) FROM numbers(3)'));
  });
});

test('rounding matches ClickHouse for row-dependent scales', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const sql = `SELECT
      round(toInt8(number)-20,toInt8(number)-2) AS integer_value,
      roundBankers(toFloat32(number)-2.5,toInt8(number)-2) AS float_value,
      floor(toDecimal32('1.25',2),toInt8(number)-2) AS decimal_value
      FROM numbers(5)`;
    const result = await engine.execute(sql, { nativeOutput: true });
    const reference = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '-q', sql + ' FORMAT RowBinary'], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference.stdout);
  });
});
