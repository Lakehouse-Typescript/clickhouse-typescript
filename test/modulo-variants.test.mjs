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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-modulo-'));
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

test('modulo variants handle zero, signed overflow, and mixed integers', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT modOrNull(5,0) AS zero,
      moduloOrNull(toInt8(-128),toInt16(-1)) AS overflow,
      moduloOrZero(toInt8(-128),toInt16(-1)) AS fallback,
      moduloOrNull(toInt8(-128),toUInt8(255)) AS unsigned_divisor,
      moduloLegacy(toInt32(-1),toUInt32(10)) AS legacy,
      moduloOrNull(toInt32(-1),toUInt32(10)) AS current,
      isNaN(moduloOrZero(toFloat64(5),toFloat64(0))) AS nan`);
    assert.deepEqual(result.rows[0], {
      zero: null, overflow: null, fallback: 0, unsigned_divisor: -128, legacy: 5, current: -1n, nan: 1,
    });
    for (const sql of [
      'SELECT moduloLegacy(1,0)', 'SELECT moduloOrZero(toDecimal32(1,1),2)',
      'SELECT moduloOrNull(toBFloat16(1),toInt128(2))', 'SELECT moduloorzero(1,2)',
      'SELECT moduloOrNull(1)', "SELECT moduloOrNull('x',2)",
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('compiled modulo checks the signed dividend width in aggregates', async () => {
  await withEngine(async (engine) => {
    for (const width of [8, 16, 32, 64]) {
      const table = 'mod_' + width;
      const min = -(1n << BigInt(width - 1));
      await engine.execute(`CREATE TABLE ${table} (v Nullable(Int${width}), d Int16) ENGINE=Memory`);
      await engine.execute(`INSERT INTO ${table} VALUES (NULL,-1),(-7,-3),(${min},2),(${min + 1n},-1)`);
      const sql = `SELECT sum(v % d) AS s FROM ${table}`;
      assert.deepEqual((await engine.execute(sql)).rows, [{ s: -1n }]);
      await assert.rejects(engine.execute(`SELECT sum(v % 0) FROM ${table}`), /Division by zero/);
      await engine.execute(`INSERT INTO ${table} VALUES (${min},-1)`);
      await assert.rejects(engine.execute(sql), /Division of minimal signed number by minus one/);
    }
  });
});

test('modulo variants match ClickHouse types and values', { skip: !binary }, async () => {
  const expressions = [];
  for (const name of ['moduloOrNull', 'moduloOrZero', 'moduloLegacy']) {
    for (const [left, right] of [
      ['NULL', '2'], ['true', 'false'], ['toInt8(-128)', 'toInt16(-1)'],
      ['toInt8(-128)', 'toUInt8(255)'], ['toInt32(-1)', 'toUInt32(10)'],
      ['toUInt64(15)', 'toInt64(-10)'], ['toInt128(-15)', 'toUInt128(10)'],
      ['toUInt128(15)', 'toInt128(-10)'], ['toInt256(-15)', 'toInt128(10)'],
      ['toFloat32(-7.5)', 'toFloat32(3)'], ["toFloat64('inf')", '2'],
      ['toBFloat16(3.5)', 'toUInt64(2)'], ['toLowCardinality(toNullable(3))', '2'],
      ['toLowCardinality(3)', 'toLowCardinality(2)'], ['CAST(3 AS Dynamic)', '2'],
      ['CAST(3 AS Variant(UInt8,String))', '2'], ['CAST(NULL AS Dynamic)', 'NULL'],
    ]) {
      if (name === 'moduloLegacy' && (right === 'false' || right === 'toInt16(-1)')) continue;
      expressions.push(`${name}(${left},${right})`);
    }
  }
  expressions.push('MODORNULL(1,0)', 'modOrNull(7,3)');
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
