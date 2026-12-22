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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-wide-float-'));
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

test('wide integer and Decimal conversions retain ClickHouse rounding', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      reinterpretAsUInt64(toFloat64(toUInt128('103911534117601632255'))) AS converted,
      reinterpretAsUInt64(modulo(toUInt128('103911534117601632255'),toFloat64('1e100'))) AS remainder,
      reinterpretAsUInt64(positiveModulo(toUInt128('103911534117601632255'),toFloat64('1e100'))) AS positive,
      reinterpretAsUInt64(toFloat64(toDecimal128('1039.11534117601632255',17))) AS decimal,
      reinterpretAsUInt32(toFloat32(toUInt64('4611686293305294849'))) AS single,
      reinterpretAsUInt16(toBFloat16(toUInt64('4647714540568444927'))) AS bfloat`);
    assert.deepEqual(result.rows[0], {
      converted: 4906258651300144670n, remainder: 4906258651300144670n,
      positive: 4906258651300144670n, decimal: 4652284893047245694n, single: 1585446913, bfloat: 24192,
    });
  });
});

test('floating-point casts preserve wide integer conversion behavior', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      toInt128(toFloat32('-0.5')) AS single_fraction,
      toInt128(toFloat64('-0.5')) AS double_fraction,
      toInt128(toFloat32('1e20')) AS single_large,
      toInt128(toFloat64('1e20')) AS double_large,
      toInt128(toBFloat16('-1.5')) AS bfloat_negative`);
    assert.deepEqual(result.rows[0], {
      single_fraction: -18446744073709551616n, double_fraction: 0n,
      single_large: 9223372036854775808n, double_large: 100000000000000000003n,
      bfloat_negative: 18446744073709551615n,
    });
  });
});

test('floating-point casts to wide integers match ClickHouse', { skip: !binary }, async () => {
  const expressions = [];
  for (const source of ['Float32', 'Float64', 'BFloat16']) {
    for (const value of ['-0.5', '0.5', '-1.5', '1.5', '-9223372036854775808',
      '9223372036854775808', '1e20', '-1e20', '1e30', '-1e30']) {
      for (const target of ['Int128', 'UInt128', 'Int256', 'UInt256']) {
        expressions.push(`to${target}(to${source}('${value}'))`);
      }
    }
  }
  expressions.push("toInt128(toFloat64('1e100'))", "toUInt256(toFloat64('-1e100'))");
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 20) {
      const group = expressions.slice(offset, offset + 20);
      const sql = 'SELECT ' + group.map((expression, index) => expression + ' AS v' + index).join(',');
      const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
        '-q', sql + ' FORMAT RowBinaryWithNamesAndTypes'], { timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinaryWithNamesAndTypes'),
        reference.stdout, group.join('\n'));
    }
  });
});

test('wide integer conversions match ClickHouse near rounding boundaries', { skip: !binary }, async () => {
  const expressions = [];
  for (const width of [128, 256]) {
    const shift = BigInt(width - 55);
    for (let index = 0n; index < 40n; index += 1n) {
      const value = (((1n << 52n) + index) << shift) + (1n << (shift - 1n)) + 1n;
      const integer = `toUInt${width}('${value}')`;
      expressions.push(`toFloat64(${integer})`, `modulo(${integer},toFloat64('1e100'))`);
    }
  }
  for (const width of [64, 128]) {
    const shift = BigInt(width - 25);
    for (let index = 0n; index < 12n; index += 1n) {
      for (const delta of [-1n, 1n, -(1n << (shift - 35n)), 1n << (shift - 35n)]) {
        const value = (((1n << 23n) + index) << shift) + (1n << (shift - 1n)) + delta;
        const integer = `toUInt${width}('${value}')`;
        expressions.push(`toFloat32(${integer})`, `toBFloat16(${integer})`);
      }
    }
  }
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 20) {
      const group = expressions.slice(offset, offset + 20);
      const sql = 'SELECT ' + group.map((expression, index) => expression + ' AS v' + index).join(',');
      const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
        '-q', sql + ' FORMAT RowBinaryWithNamesAndTypes'], { timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinaryWithNamesAndTypes'),
        reference.stdout, group.join('\n'));
    }
  });
});
