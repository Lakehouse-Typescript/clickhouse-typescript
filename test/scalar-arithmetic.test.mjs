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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-scalar-arithmetic-'));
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

test('scalar arithmetic promotes floats and checks Decimal overflow', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      toFloat32(2)+toUInt64(3) AS sum,
      toUInt64(3)-toFloat64(2) AS difference,
      toFloat32(-1)*toUInt64(0) AS zero,
      toUInt64(3)/toFloat32(2) AS quotient`, { nativeOutput: true });
    assert.deepEqual(result.columnTypes, ['Float64', 'Float64', 'Float64', 'Float64']);
    assert.deepEqual(result.rows[0], { sum: 5, difference: 1, zero: -0, quotient: 1.5 });

    for (const operator of ['+', '-', '*', '/']) {
      for (const other of ['toUInt128(1)', "toDecimal128('1',0)", "toDecimal256('1',0)"]) {
        for (const [left, right] of [['toBFloat16(1)', other], [other, 'toBFloat16(1)']]) {
          const sql = `SELECT ${left}${operator}${right}`;
          await assert.rejects(engine.execute(sql), undefined, sql);
        }
      }
    }

    await assert.rejects(engine.execute("SELECT toDecimal128('1',35)/toDecimal32('2',4)"));
    await assert.rejects(engine.execute("SELECT toDecimal32('999999999',0)*toDecimal32('9',0)"));
    const unchecked = await engine.execute(
      "SELECT toDecimal32('999999999',0)*toDecimal32('9',0) AS product," +
      "toDecimal128('1',35)/toDecimal32('2',4) AS quotient SETTINGS decimal_check_overflow=0",
      { nativeOutput: true },
    );
    assert.deepEqual(unchecked.rows[0], { product: 410065399n, quotient: -1042355038140769519506191114765231n });
  });
});

test('scalar arithmetic matches ClickHouse types and binary values', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'toFloat32(2)+toUInt64(3)', 'toUInt64(3)-toFloat64(2)', 'toFloat32(-1)*toUInt64(0)',
      'toUInt64(3)/toFloat32(2)', "toInt128('170141183460469231731687303715884105727')/toInt128(3)",
      'toBFloat16(1)+toUInt64(3)', 'toBFloat16(1)*toInt16(-3)',
      "toDecimal32('1.25',2)/toDecimal32('2.0',1)",
      "toDecimal128('1',35)/toDecimal32('2',3)",
    ];
    const unchecked = [
      "toDecimal32('999999999',0)*toDecimal32('9',0)",
      "toDecimal128('1',35)/toDecimal32('2',4)",
      "toDecimal32('100000000',0)+toDecimal32('0.1',1)",
    ];
    for (const [items, settings] of [[expressions, ''], [unchecked, ' SETTINGS decimal_check_overflow=0']]) {
      const sql = 'SELECT ' + items.map((expression, index) => `${expression} AS v${index}`).join(',') + settings;
      const result = await engine.execute(sql, { nativeOutput: true });
      const reference = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '-q', sql + ' FORMAT RowBinary'], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference.stdout);
      const typeSql = 'SELECT ' + items.map((expression) => `toTypeName(${expression})`).join(',') + settings;
      const types = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '-q', typeSql + ' FORMAT TSV'], { timeout: 30_000 });
      assert.ifError(types.error);
      assert.equal(types.status, 0, types.stderr.toString());
      assert.deepEqual(result.columnTypes, types.stdout.toString().trimEnd().split('\t'));
    }
  });
});
