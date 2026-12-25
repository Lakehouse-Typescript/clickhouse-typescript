import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-fold-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayFold handles multiple arrays, empty arrays and captured values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT arrayFold((a,x)->a+x,[1,2,3],toUInt64(0)) AS total, ' +
      'arrayFold((a,x,y)->a+x*y,[1,2],[3,4],toUInt64(0)) AS products, ' +
      "arrayFold((a,x)->a+x,CAST([],'Array(UInt8)'),toUInt64(7)) AS empty, " +
      'arrayMap(n->arrayFold((a,x)->a+x+n,[1,2],toUInt64(0)),[3,4]) AS captured');
    assert.deepEqual(result.rows[0], { total: 6n, products: 11n, empty: 7n, captured: [9n,11n] });
  });
});

test('arrayFold checks lambda types and array lengths', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT arrayFold((a,x)->a+x,[1,2],0)'), /must be the same as the accumulator type/);
    await assert.rejects(engine.execute('SELECT arrayFold((a,x,y)->a+x+y,[1],[2,3],toUInt64(0))'), /must have equal size/);
    await assert.rejects(engine.execute('SELECT arrayFold((a,x)->a+x,1,toUInt64(0))'), /Array/);
    await assert.rejects(engine.execute('SELECT arrayFold(x->[x],[1],toUInt64(0))'), /lambda/);
  });
});

test('arrayFold results and types match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    'arrayFold((a,x)->a+x,[1,2,3],toUInt64(0))',
    'arrayFold((a,x,y)->a+x*y,[1,2],[3,4],toUInt64(0))',
    'arrayFold((a,x)->toInt64(a-x),[1,2,3],toInt64(10))',
    'arrayFold((a,x)->tuple(tupleElement(a,2),tupleElement(a,1)+x),[1,2,3],tuple(toUInt64(0),toUInt64(1)))',
    'arrayFold((a,x)->concat(a,x),[\'a\',\'b\'],\'start\')',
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
