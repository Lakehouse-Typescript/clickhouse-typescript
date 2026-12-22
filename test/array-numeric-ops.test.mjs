import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-numeric-ops-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('array cumulative, difference and compaction operations preserve results', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT arrayCumSum([1,2,4]) AS running, " +
      'arrayCumSumNonNegative([1,-5,2]) AS clamped, arrayCumSum(x->x*2,[1,2,3]) AS mapped, ' +
      'arrayDifference([1,2,4]) AS delta, arrayCompact([1,1,2,1,1]) AS compact, ' +
      'arrayCompact([[1],[1],[2]]) AS nested');
    assert.deepEqual(result.rows[0], {
      running: [1n,3n,7n], clamped: [1n,0n,2n], mapped: [2n,6n,12n], delta: [0,1,2], compact: [1,2,1], nested: [[1],[2]],
    });
    await assert.rejects(engine.execute("SELECT arrayDifference(['a','b'])"), /does not support/);
    await assert.rejects(engine.execute('SELECT arrayCumSum([NULL,1])'), /does not support/);
  });
});

test('array numeric operations match ClickHouse results and types', { skip: !binary }, async () => {
  const expressions = [
    'arrayDifference([1,2,4])',
    'arrayDifference([toUInt64(18446744073709551615),toUInt64(0)])',
    'arrayDifference([toDate(\'2020-01-01\'),toDate(\'2020-01-02\')])',
    'arrayDifference([toFloat32(1),toFloat32(2)])',
    'arrayCumSum([1,2,4])',
    'arrayCumSum([toInt16(1),toInt16(-4),toInt16(2)])',
    'arrayCumSumNonNegative([1,-5,2])',
    'arrayCumSum(x->x*2,[1,2,3])',
    'arrayCumSumNonNegative(x->x*2,[1,-2,3])',
    'arrayCompact([1,1,2,1,1])',
    "arrayCompact(CAST([1,NULL,NULL,2],'Array(Nullable(UInt8))'))",
    'arrayCompact([[1],[1],[2]])',
  ];
  await withEngine(async (engine) => {
    for (const expression of expressions) {
      const query = `SELECT ${expression} AS value,toTypeName(${expression}) AS type`;
      const ref = spawnSync(binary, ['local', '--query', query + ' SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow'],
        { timeout: 60000 });
      assert.equal(ref.status, 0, ref.stderr.toString());
      const expected = JSON.parse(ref.stdout.toString());
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(JSON.stringify(actual, (_key, value) => typeof value === 'bigint' ? Number(value) : value), JSON.stringify(expected), expression);
    }
  });
});
