import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-search-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('array search returns matching values, defaults and one-based positions', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayFirst(x->x>3,[1,4,5]) AS first, arrayFirst(x->x>9,[1,4,5]) AS first_default, ' +
      'arrayFirstIndex(x->x>3,[1,4,5]) AS first_index, arrayFirstOrNull(x->x>9,[1,4,5]) AS first_nullable, ' +
      'arrayLast(x->x>3,[1,4,5]) AS last, arrayLastIndex(x->x>3,[1,4,5]) AS last_index, ' +
      'arrayLastOrNull(x->x<0,[1,4,5]) AS last_nullable, ' +
      'arrayFirst((x,y)->x=y,[1,2,3],[3,2,1]) AS multiple_arrays',
    );
    assert.deepEqual(result.rows[0], {
      first: 4, first_default: 0, first_index: 2, first_nullable: null, last: 5, last_index: 3,
      last_nullable: null, multiple_arrays: 2,
    });
    const types = await engine.execute(
      "SELECT toTypeName(arrayFirst(x->x>0,[1])) AS first, " +
      "toTypeName(arrayFirstIndex(x->x>0,[1])) AS idx, " +
      "toTypeName(arrayFirstOrNull(x->x>0,[1])) AS nullable, " +
      "arrayFirst(x->x>0,CAST([NULL,2],'Array(Nullable(UInt8))')) AS nullable_value",
    );
    assert.deepEqual(types.rows[0], {
      first: 'UInt8', idx: 'UInt32', nullable: 'Nullable(UInt8)', nullable_value: 2,
    });
  });
});

test('array search validates lambda inputs and parallel array lengths', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT arrayFirst([1,2])'), /passed 1, should be at least 2/);
    await assert.rejects(engine.execute('SELECT arrayLastIndex((x,y)->x>0,[1],[1,2])'), /must have equal size/);
    const result = await engine.execute("SELECT arrayFirst(x->x='z',['a','b']) AS value");
    assert.deepEqual(result.rows[0], { value: '' });
  });
});

test('array search functions match ClickHouse results and types', { skip: !binary }, async () => {
  const expressions = [
    'arrayFirst(x->x>3,[1,4,5])',
    'arrayFirst(x->x>9,[1,4,5])',
    'arrayFirstIndex(x->x>3,[1,4,5])',
    'arrayFirstOrNull(x->x>9,[1,4,5])',
    'arrayLast(x->x>3,[1,4,5])',
    'arrayLastIndex(x->x>3,[1,4,5])',
    'arrayLastOrNull(x->x<0,[1,4,5])',
    'arrayFirst((x,y)->x=y,[1,2,3],[3,2,1])',
    "arrayFirst(x->x='z',['a','b'])",
    "arrayFirstOrNull(x->x='b',['a','b'])",
  ];
  await withEngine(async (engine) => {
    for (const expression of expressions) {
      const query = `SELECT ${expression} AS value,toTypeName(${expression}) AS type`;
      const reference = spawnSync(binary, [
        'local', '--query', `${query} SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow`,
      ], { timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr.toString());
      const expected = JSON.parse(reference.stdout.toString());
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(
        JSON.stringify(actual, (_key, value) => typeof value === 'bigint' ? Number(value) : value),
        JSON.stringify(expected),
        expression,
      );
    }
  });
});
