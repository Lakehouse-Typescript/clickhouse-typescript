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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-numeric-unary-'));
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

test('numeric unary functions preserve wrapped types and floating zero', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      abs(toFloat32('-0')) AS absolute_zero,
      negate(toLowCardinality(toFloat64(0))) AS low_zero,
      abs(toLowCardinality(toNullable(toInt8(-2)))) AS absolute,
      negate(toLowCardinality(toInt8(-2))) AS negated,
      sign(toLowCardinality(toInt8(-2))) AS signed,
      abs(CAST(toInt8(-2) AS Variant(Int8,String))) AS variant_abs,
      negate(CAST(NULL AS Variant(Int8,String))) AS variant_null,
      sign(CAST(toInt8(-2) AS Variant(Int8,String))) AS variant_sign,
      dynamicType(abs(CAST(toInt8(-2) AS Dynamic))) AS dynamic_abs,
      dynamicType(negate(CAST(toInt8(-2) AS Dynamic))) AS dynamic_negate,
      dynamicType(sign(CAST(toInt8(-2) AS Dynamic))) AS dynamic_sign`, { nativeOutput: true });
    assert.deepEqual(result.columnTypes.slice(0, 8), [
      'Float32', 'LowCardinality(Float64)', 'LowCardinality(Nullable(UInt8))',
      'LowCardinality(Int8)', 'LowCardinality(Int8)', 'Nullable(UInt8)', 'Nullable(Int8)', 'Nullable(Int8)',
    ]);
    assert.deepEqual(result.rows[0], {
      absolute_zero: 0, low_zero: 0, absolute: 2, negated: 2, signed: -1,
      variant_abs: 2, variant_null: null, variant_sign: -1,
      dynamic_abs: 'UInt8', dynamic_negate: 'Int8', dynamic_sign: 'Int8',
    });
    for (const name of ['abs', 'negate', 'sign']) {
      await assert.rejects(engine.execute(`SELECT ${name}(CAST('bad' AS Dynamic))`));
      await assert.rejects(engine.execute(`SELECT ${name}(CAST('bad' AS Variant(Int8,String)))`));
      const ignored = await engine.execute(
        `SELECT ${name}(CAST('bad' AS Variant(Int8,String))) AS v SETTINGS variant_throw_on_type_mismatch=0`,
      );
      assert.equal(ignored.rows[0].v, null);
    }
  });
});

test('numeric unary functions match ClickHouse types and binary values', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const inputs = [
      "toFloat32('-0')", "toFloat64('nan')", 'toInt8(-128)', "toInt64('-9223372036854775808')",
      "toDecimal32('-1.25',2)", 'toLowCardinality(toFloat64(0))',
      "toLowCardinality(toFloat32('nan'))", 'toLowCardinality(toNullable(toInt8(-2)))',
      'CAST(toInt8(-2) AS Variant(Int8,String))', 'CAST(NULL AS Variant(Int8,String))',
      'CAST(toInt8(-2) AS Dynamic)', 'CAST(NULL AS Dynamic)',
    ];
    const expressions = inputs.flatMap((input) => ['abs', 'negate', 'sign'].map((name) => `${name}(${input})`));
    const sql = 'SELECT ' + expressions.map((expression, index) => `${expression} AS v${index}`).join(',');
    const result = await engine.execute(sql, { nativeOutput: true });
    const reference = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '-q', sql + ' FORMAT RowBinary'], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference.stdout);
    const types = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '-q', 'SELECT ' + expressions.map((expression) => `toTypeName(${expression})`).join(',') + ' FORMAT TSV'],
    { timeout: 30_000 });
    assert.ifError(types.error);
    assert.equal(types.status, 0, types.stderr.toString());
    assert.deepEqual(result.columnTypes, types.stdout.toString().trimEnd().split('\t'));
  });
});
