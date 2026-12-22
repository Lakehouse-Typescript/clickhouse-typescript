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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-intdiv-'));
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

test('integer division follows operand widths and floating-point precision', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      intDiv(toUInt8(255),toInt16(2)) AS wrapped,
      intDivOrNull(toUInt8(128),toInt16(-1)) AS overflow,
      intDiv(toInt8(-1),toUInt8(255)) AS unsigned_divisor,
      intDiv(toUInt64('18446744073709551615'),toInt64(1)) AS wide,
      intDiv(toBFloat16(1024),toInt32(257)) AS bfloat,
      intDiv(toFloat32(1024),toInt32(257)) AS single,
      intDiv(toBFloat16(1000),toInt32(3)) AS rounded,
      intDiv(toDecimal32('3.25',2),toDecimal32('1.25',2)) AS decimal,
      intDiv(toDecimal64('7.50',2),toDecimal32('2.0',1)) AS decimal_scales,
      intDiv(toInt128(-1),toFloat32(3)) AS wide_float,
      intDivOrZero(toDecimal64('-2.50',2),toFloat32(1.25)) AS decimal_float,
      intDivOrZero(toFloat64('nan'),0) AS zero,
      tupleIntDiv((toUInt8(255),toInt8(-1)),(toInt16(2),toUInt8(255))) AS tuple_value`);
    assert.deepEqual(result.rows[0], {
      wrapped: 0, overflow: null, unsigned_divisor: 1, wide: -1n, bfloat: 4, single: 3,
      rounded: 332, decimal: 2, decimal_scales: 3n, wide_float: -18446744073709551616n,
      decimal_float: -2n, zero: 0n, tuple_value: [0, 1],
    });
    for (const sql of [
      'SELECT intDiv(toUInt8(128),toInt16(-1))',
      "SELECT intDivOrZero(toFloat64('inf'),2)",
      'SELECT intDivOrNull(toInt8(127),toFloat32(1))',
      'SELECT intDiv(toInt8(-128),toFloat32(1))',
      'SELECT intDivOrNull(toDecimal32(1,1),2)',
      "SELECT intDiv(toDecimal32('1',0),toDecimal32('0.01',2))",
      "SELECT intDivOrZero(toUInt8(255),toDecimal32('1',0))",
      'SELECT intDiv(toBFloat16(1),toInt128(2))',
      'SELECT intdiv(1,2)',
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('integer division matches ClickHouse types and values', { skip: !binary }, async () => {
  const expressions = [];
  for (const name of ['intDiv', 'intDivOrNull', 'intDivOrZero']) {
    for (const [left, right] of [
      ['NULL', '2'], ['true', 'false'], ['toUInt8(255)', 'toInt16(2)'],
      ['toInt8(-128)', 'toUInt8(255)'], ['toInt16(-1)', 'toUInt16(65535)'],
      ['toUInt64(15)', 'toInt64(-10)'], ['toInt128(-15)', 'toUInt128(10)'],
      ['toUInt128(15)', 'toInt128(-10)'], ['toInt256(-15)', 'toInt128(10)'],
      ['toBFloat16(1024)', 'toInt32(257)'], ['toFloat32(1024)', 'toInt32(257)'],
      ['toBFloat16(1000)', 'toInt32(3)'], ['toFloat32(-7.5)', 'toFloat32(3)'],
      ['toLowCardinality(toNullable(3))', '2'], ['toLowCardinality(3)', 'toLowCardinality(2)'],
      ['CAST(3 AS Dynamic)', '2'], ['CAST(3 AS Variant(UInt8,String))', '2'],
      ['CAST(NULL AS Dynamic)', 'NULL'],
    ]) {
      if (name === 'intDiv' && right === 'false') continue;
      if (name === 'intDiv' && left === 'toInt8(-128)') continue;
      expressions.push(`${name}(${left},${right})`);
    }
    if (name !== 'intDivOrNull') {
      expressions.push(
        `${name}(toDecimal32('3.25',2),toDecimal32('1.25',2))`,
        `${name}(toDecimal64('-2.50',2),toFloat32(1.25))`,
      );
      if (name === 'intDivOrZero') expressions.push("intDivOrZero(toDecimal32('1.25',2),toDecimal32('0',2))");
    }
  }
  expressions.push(
    'intDivOrNull(toUInt8(128),toInt16(-1))', 'intDivOrZero(toFloat64(\'nan\'),0)',
    'tupleIntDiv((toUInt8(255),toInt8(-1)),(toInt16(2),toUInt8(255)))',
  );
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 16) {
      const group = expressions.slice(offset, offset + 16);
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
