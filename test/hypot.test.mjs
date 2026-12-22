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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-hypot-'));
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

test('hypot handles numeric types, nulls, and extreme values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT hypot(3,4) AS normal,hypot(-3,-4) AS negative,
      hypot(toDecimal32('3.0',1),toDecimal32('4.0',1)) AS decimal,
      hypot(true,false) AS boolean,hypot(NULL,4) AS missing,
      hypot(toFloat64('nan'),toFloat64('inf')) AS infinity,hypot(CAST(3 AS Dynamic),4) AS dynamic`);
    assert.deepEqual(result.rows[0], {
      normal: 5, negative: 5, decimal: 5, boolean: 1, missing: null, infinity: Infinity, dynamic: 5,
    });
    for (const sql of [
      'SELECT hypot()', 'SELECT hypot(1)', "SELECT hypot('3',4)", 'SELECT hypot(toInt128(3),4)',
      "SELECT hypot(CAST('x' AS Dynamic),4)",
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('hypot matches ClickHouse types and floating-point results', { skip: !binary }, async () => {
  const bitValues = [
    [1n, 2n], [0x000fffffffffffffn, 0x0010000000000000n],
    [0x7fefffffffffffffn, 0x7fefffffffffffffn], [0x8000000000000000n, 0n],
  ];
  let seed = 47n;
  const next = () => {
    seed = BigInt.asUintN(64, seed * 6364136223846793005n + 1442695040888963407n);
    return seed & 0x7fefffffffffffffn;
  };
  for (let index = 0; index < 100; index += 1) bitValues.push([next(), next()]);
  const literal = (bits) => `reinterpretAsFloat64(toUInt64('${bits}'))`;
  const expressions = [
    'hypot(NULL,4)', 'hypot(true,false)', "hypot(toFloat64('nan'),toFloat64('inf'))",
    "hypot(toDecimal64('0.123456',6),toDecimal32('3.14',2))",
    'hypot(toLowCardinality(toNullable(3)),4)', 'hypot(CAST(3 AS Dynamic),4)',
    'hypot(CAST(3 AS Variant(UInt8,String)),4)',
    ...bitValues.map(([a, b]) => `hypot(${literal(a)},${literal(b)})`),
  ];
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
