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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-numeric-helpers-'));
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

test('numeric helpers preserve nulls and handle special values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT sign(-3) AS negative,sign(0) AS zero,
      sign(toFloat64('nan')) AS nan,sign(toDecimal32('-1.2',1)) AS decimal,
      sign(NULL) AS missing,factorial(-3) AS negative_factorial,factorial(5) AS factorial,
      isNullable(toNullable(1)) AS nullable,isNullable([NULL]) AS array_nullable,
      isZeroOrNull(CAST(NULL AS Nullable(Int32))) AS null_zero,isZeroOrNull(2) AS nonzero,
      ifNotFinite(toFloat64('inf'),42) AS fallback,ifNotFinite(NULL,2) AS null_fallback`);
    assert.deepEqual(result.rows[0], {
      negative: -1, zero: 0, nan: 1, decimal: -1, missing: null, negative_factorial: 1n, factorial: 120n,
      nullable: 1, array_nullable: 0, null_zero: 1, nonzero: 0, fallback: 42, null_fallback: 2,
    });
    for (const sql of [
      'SELECT factorial(21)', 'SELECT factorial(3.)', 'SELECT factorial(toInt128(3))',
      'SELECT sign(\'x\')', 'SELECT sign(toBFloat16(1))', 'SELECT isZeroOrNull(toInt128(0))', 'SELECT isZeroOrNull(\'0\')',
      'SELECT ifNotFinite(\'1\',0)', 'SELECT isnullable(1)', 'SELECT ifnotfinite(1,2)',
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('numeric helper types and values match ClickHouse', { skip: !binary }, async () => {
  const groups = [
    ['SIGN(-1)', "sign(toFloat64('nan'))", "sign(toDecimal128('-1.20',2))", 'sign(NULL)',
      'sign(toLowCardinality(toNullable(2)))', 'FACTORIAL(20)', 'factorial(-10)'],
    ['isNullable(NULL)', 'isNullable([NULL])', 'isNullable(toLowCardinality(toNullable(1)))',
      'isZeroOrNull(NULL)', 'isZeroOrNull(toLowCardinality(toNullable(0)))', "isZeroOrNull(toFloat64('nan'))"],
    ['ifNotFinite(NULL,2)', "ifNotFinite(toFloat32('nan'),2)", 'ifNotFinite(toNullable(1.),2.)',
      "ifNotFinite(toLowCardinality(toNullable(toFloat64('inf'))),0.)",
      "ifNotFinite(toFloat64('nan'),'fallback')", "ifNotFinite(toFloat64('-0'),toLowCardinality(2))"],
  ];
  await withEngine(async (engine) => {
    for (const group of groups) {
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
