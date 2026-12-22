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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-positive-modulo-'));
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

test('positiveModulo adjusts the computed remainder and checks signed limits', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      positiveModulo(toFloat64('-1.4898207635520423e-187'),toFloat64('3.6033474691525406e287')) AS large,
      positiveModulo(toInt8(-128),toInt8(-128)) AS equal,
      positiveModuloOrNull(-1,0) AS missing,
      positiveModulo(toDecimal32('-1.0',1),toInt8(-128)) AS decimal`);
    assert.deepEqual(result.rows[0], { large: 3.6033474691525406e287, equal: 0, missing: null, decimal: 118n });
    for (const sql of [
      'SELECT positiveModulo(toInt8(-1),toInt8(-128))',
      'SELECT positiveModuloOrNull(toFloat64(-1),toInt8(-128))',
      "SELECT positiveModulo(toFloat64(-1),toFloat32('-3.4028234663852886e38'))",
      "SELECT positiveModulo(toFloat64(-1),toBFloat16('-3.3895313892515355e38'))",
      'SELECT positiveModulo(toBFloat16(3),toInt128(2))',
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('positiveModulo floating-point results match ClickHouse', { skip: !binary }, async () => {
  const mask = 0xffefffffffffffffn;
  const literal = (bits) => `reinterpretAsFloat64(toUInt64('${bits & mask}'))`;
  const expressions = [
    'positiveModulo(CAST(-7 AS Dynamic),3)', 'positiveModuloOrNull(CAST(3 AS Dynamic),0)',
    "positiveModulo(CAST(toDecimal32('-7.5',1) AS Dynamic),toInt8(2))",
    'positiveModulo(CAST(3 AS Variant(UInt8,String)),2)',
    'positiveModuloOrNull(CAST(3 AS Variant(UInt8,String)),0)',
    'positiveModulo(CAST(toLowCardinality(toUInt8(3)) AS Dynamic),2)',
    'positiveModulo(CAST(NULL AS Dynamic),NULL)',
  ];
  for (let index = 0n; index < 300n; index += 1n) {
    const a = index * 6364136223846793005n + 1442695040888963407n;
    const b = index * 2862933555777941757n + 3037000493n;
    expressions.push(`positiveModulo(${literal(a)},${literal(b)})`);
  }
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 25) {
      const group = expressions.slice(offset, offset + 25);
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
