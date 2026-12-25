import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-reduce-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayReduce applies aggregate functions and parameters', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT arrayReduce('sum',[1,2,3]) AS s, " +
      "arrayReduce('maxIf',[3,5],[1,0]) AS m, arrayReduce('uniqUpTo(2)',[1,2,3]) AS u, " +
      "arrayReduce('groupArrayInsertAt(9,4)',[1,2],[0,2]) AS p, " +
      "finalizeAggregation(arrayReduce('sumState',[1,2,3])) AS state");
    assert.deepEqual(result.rows[0], { s: 6n, m: 3, u: 3n, p: [1,9,2,9], state: 6n });
    await assert.rejects(engine.execute("SELECT arrayReduce('sumIf',[1],[1,0])"), /must be equal/);
    await assert.rejects(engine.execute("SELECT arrayReduce('missing',[1])"), /Unsupported/);
    await assert.rejects(engine.execute("SELECT arrayReduce('sum',1)"), /must be an array/);
    await assert.rejects(engine.execute("SELECT arrayReduce('sum',[])"), /Unsupported/);
  });
});

test('arrayReduce results and types match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    "arrayReduce('sum',[1,2,3])",
    "arrayReduce('avg',CAST([],'Array(UInt8)'))",
    "arrayReduce('maxIf',[3,5],[1,0])",
    "arrayReduce('uniqUpTo(2)',[1,2,3])",
    "arrayReduce('quantileExact(0.5)',[1,2,3,4])",
    "arrayReduce('groupArrayInsertAt(9,4)',[1,2],[0,2])",
    "finalizeAggregation(arrayReduce('sumState',[1,2,3]))",
    "arrayReduce('argMax',['a','b'],[2,1])",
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
