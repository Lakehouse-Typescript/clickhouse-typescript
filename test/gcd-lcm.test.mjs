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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-gcd-lcm-'));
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

test('gcd and lcm use the result width for signed operands', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      gcd(toInt64(7),toUInt64('18446744073709551614')) AS divisor,
      lcm(toInt64(7),toUInt64('18446744073709551614')) AS multiple,
      lcm(toUInt64('18446744073709551615'),toUInt64(2)) AS wrapped,
      gcd(toInt8(-128),toUInt8(255)) AS mixed,
      lcm(toInt8(-128),toUInt8(255)) AS mixed_multiple`);
    assert.deepEqual(result.rows[0], {
      divisor: 1n, multiple: 14n, wrapped: 18446744073709551614n, mixed: 1, mixed_multiple: 32640,
    });
    for (const sql of [
      'SELECT gcd(0,5)', 'SELECT lcm(5,0)', 'SELECT gcd(toInt8(-128),toInt8(-1))',
      "SELECT gcd(toInt64('9223372036854775807'),toInt64(1))",
      "SELECT lcm(toInt64(1),toUInt64('9223372036854775808'))",
      'SELECT GCD(12,18)', 'SELECT LCM(12,18)', 'SELECT gcd(toFloat32(6),4)',
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('gcd and lcm match ClickHouse types and values', { skip: !binary }, async () => {
  const expressions = [];
  for (const name of ['gcd', 'lcm']) {
    for (const [left, right] of [
      ['NULL', '2'], ['true', 'true'], ['toInt8(-128)', 'toUInt8(255)'],
      ['toInt64(7)', "toUInt64('18446744073709551614')"],
      ["toUInt64('18446744073709551615')", 'toUInt64(2)'],
      ['toInt128(-15)', 'toUInt128(10)'], ['toUInt256(15)', 'toInt256(-10)'],
      ['toLowCardinality(6)', '4'], ['toLowCardinality(toNullable(6))', 'toLowCardinality(4)'],
      ['CAST(6 AS Dynamic)', '4'], ['CAST(6 AS Variant(UInt8,String))', '4'],
      ['CAST(NULL AS Dynamic)', 'NULL'],
    ]) expressions.push(`${name}(${left},${right})`);
  }
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 12) {
      const group = expressions.slice(offset, offset + 12);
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
