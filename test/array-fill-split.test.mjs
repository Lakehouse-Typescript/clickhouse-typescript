import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-fill-split-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayFill and arrayReverseFill carry matching values in the correct direction', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayFill(x -> not isNull(x),[1,NULL,2,NULL]) AS forward, ' +
      'arrayReverseFill(x -> not isNull(x),[1,NULL,2,NULL]) AS backward, ' +
      'arrayFill((x,y,z) -> x > y AND x < z,[5,3,6,2],[4,7,1,3],[10,2,8,5]) AS multi_forward, ' +
      'arrayReverseFill((x,y,z) -> x > y AND x < z,[5,3,6,2],[4,7,1,3],[10,2,8,5]) AS multi_backward, ' +
      'arrayFill(x -> x > 0,[]) AS empty',
    );
    assert.deepEqual(result.rows[0], {
      forward: [1,1,2,2], backward: [1,2,2,null], multi_forward: [5,5,6,6],
      multi_backward: [5,6,6,2], empty: [],
    });
  });
});

test('arraySplit and arrayReverseSplit split on opposite sides of matching elements', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arraySplit((x,y)->y,[1,2,3,4,5],[1,0,0,1,0]) AS forward, ' +
      'arrayReverseSplit((x,y)->y,[1,2,3,4,5],[1,0,0,1,0]) AS backward, ' +
      'arraySplit(x->1,[1,2,3]) AS all_forward, arrayReverseSplit(x->1,[1,2,3]) AS all_backward, ' +
      'arraySplit(x -> x%2=0,CAST([] AS Array(UInt8))) AS empty',
    );
    assert.deepEqual(result.rows[0], {
      forward: [[1,2,3],[4,5]], backward: [[1],[2,3,4],[5]],
      all_forward: [[1],[2],[3]], all_backward: [[1],[2],[3]], empty: [],
    });
    await assert.rejects(
      engine.execute('SELECT arraySplit((x,y)->x>y,[1,2,3],[1])'),
      /must have equal size/,
    );
  });
});

test('array fill and split operations preserve nested result types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toTypeName(arrayFill(x -> not isNull(x),CAST([1,NULL] AS Array(Nullable(UInt8))))) AS filled, " +
      'toTypeName(arraySplit(x->x>0,[1,2])) AS split',
    );
    assert.deepEqual(result.rows[0], {
      filled: 'Array(Nullable(UInt8))', split: 'Array(Array(UInt8))',
    });
  });
});

test('array fill and split operations match ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    'arrayFill(x -> not isNull(x),[1,NULL,2,NULL])',
    'arrayReverseFill(x -> not isNull(x),[1,NULL,2,NULL])',
    'arrayFill((x,y,z) -> x > y AND x < z,[5,3,6,2],[4,7,1,3],[10,2,8,5])',
    'arrayReverseFill((x,y,z) -> x > y AND x < z,[5,3,6,2],[4,7,1,3],[10,2,8,5])',
    'arraySplit((x,y)->y,[1,2,3,4,5],[1,0,0,1,0])',
    'arrayReverseSplit((x,y)->y,[1,2,3,4,5],[1,0,0,1,0])',
    'arraySplit(x->1,[1,2,3])',
    'arrayReverseSplit(x->1,[1,2,3])',
    'arraySplit(x -> x%2=0,CAST([] AS Array(UInt8)))',
    'arrayFill(x -> not isNull(x),CAST([1,NULL] AS Array(Nullable(UInt8))))',
  ];
  const serialize = (value) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? Number(item) : item);
  await withEngine(async (engine) => {
    for (const expression of expressions) {
      const query = `SELECT ${expression} AS value,toTypeName(${expression}) AS type`;
      const reference = spawnSync(binary, [
        'local', '--query', `${query} SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow`,
      ], { timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr.toString());
      const expected = JSON.parse(reference.stdout.toString());
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(serialize(actual), serialize(expected), expression);
    }
  });
});
