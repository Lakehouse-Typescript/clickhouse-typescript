import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-random-functions-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('seeded array shuffles reproduce ClickHouse 26.10 permutations', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayShuffle([1,2],41) AS two, arrayShuffle([1,2,3],41) AS three, ' +
      'arrayShuffle([1,2,3,4],41) AS four, arrayShuffle([1,2,3,4,5],41) AS five, ' +
      'arrayShuffle([1,2,3,4,5],-1) AS negative_seed',
    );
    assert.deepEqual(result.rows[0], {
      two: [1, 2],
      three: [3, 2, 1],
      four: [3, 2, 1, 4],
      five: [3, 2, 5, 1, 4],
      negative_seed: [2, 3, 4, 1, 5],
    });
  });
});

test('partial shuffle preserves array size and follows limit boundaries', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayPartialShuffle([1,2,3,4,5],0,41) AS zero_limit, ' +
      'arrayPartialShuffle([1,2,3,4,5],1,41) AS one_item, ' +
      'arrayPartialShuffle([1,2,3,4,5],2,41) AS two_items, ' +
      'arrayPartialShuffle([1,2,3,4,5],3,41) AS three_items, ' +
      'arrayPartialShuffle([1,2,3,4,5],9,41) AS oversized_limit, ' +
      'arrayPartialShuffle([1,2,3],-1,41) AS negative_limit',
    );
    const row = result.rows[0];
    assert.deepEqual(row.zero_limit, [3, 2, 5, 1, 4]);
    assert.deepEqual(row.one_item, [3, 2, 1, 4, 5]);
    assert.deepEqual(row.two_items, [3, 2, 1, 4, 5]);
    assert.deepEqual(row.three_items, [3, 2, 5, 4, 1]);
    assert.deepEqual(row.oversized_limit, [3, 2, 5, 1, 4]);
    assert.deepEqual(row.negative_limit, [3, 2, 1]);
    for (const key of Object.keys(row)) assert.equal(row[key].length, key === 'negative_limit' ? 3 : 5);
  });
});

test('seeded shuffles keep one generator stream across rows', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayShuffle([1,2,3],41) AS shuffled, ' +
      'arrayPartialShuffle([1,2,3,4],2,41) AS partial FROM numbers(5)',
    );
    assert.deepEqual(result.rows.map((row) => row.shuffled), [
      [3, 2, 1], [3, 1, 2], [1, 3, 2], [2, 1, 3], [3, 2, 1],
    ]);
    assert.deepEqual(result.rows.map((row) => row.partial), [
      [3, 2, 1, 4], [3, 2, 1, 4], [4, 3, 2, 1], [1, 4, 3, 2], [3, 4, 1, 2],
    ]);
  });
});

test('arrayRandomSample returns unique elements and supports nested arrays', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayRandomSample([1,2,3,4],2) AS sample, ' +
      'arrayRandomSample([[1,2],[3,4],[5,6]],2) AS nested, ' +
      'arrayRandomSample([1,2,3],0) AS empty, ' +
      'arrayRandomSample([1,2,3],9) AS all_items FROM numbers(4)',
    );
    for (const row of result.rows) {
      assert.equal(row.sample.length, 2);
      assert.equal(new Set(row.sample).size, 2);
      assert.ok(row.sample.every((value) => [1, 2, 3, 4].includes(value)));
      assert.equal(row.nested.length, 2);
      assert.equal(new Set(row.nested.map((value) => value.join(','))).size, 2);
      assert.deepEqual(row.empty, []);
      assert.equal(row.all_items.length, 3);
      assert.deepEqual([...row.all_items].sort((left, right) => left - right), [1, 2, 3]);
    }

    const types = await engine.execute(
      'SELECT toTypeName(arrayShuffle([1,2],41)) AS shuffle, ' +
      'toTypeName(arrayPartialShuffle([1,2],1,41)) AS partial, ' +
      'toTypeName(arrayRandomSample([1,2],toUInt64(1))) AS sample',
    );
    assert.deepEqual(types.rows[0], {
      shuffle: 'Array(UInt8)', partial: 'Array(UInt8)', sample: 'Array(UInt8)',
    });
  });
});

test('array random functions enforce ClickHouse constant integer parameters', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT arrayShuffle([1,2],1.5)'), /constant integer/);
    await assert.rejects(engine.execute('SELECT arrayPartialShuffle([1,2],toString(1))'), /constant integer/);
    await assert.rejects(engine.execute('SELECT arrayRandomSample([1,2],toInt64(1))'), /constant unsigned integer/);
    await assert.rejects(
      engine.execute('SELECT arrayShuffle([1,2],number) FROM numbers(1)'),
      /constant integer/,
    );
  });
});

test('seeded shuffle values and types match the local ClickHouse reference', { skip: !binary }, async () => {
  const expressions = [
    'arrayShuffle([1,2],41)',
    'arrayShuffle([1,2,3],41)',
    'arrayShuffle([1,2,3,4],41)',
    'arrayShuffle([1,2,3,4,5],41)',
    'arrayShuffle([1,2,3,4,5],-1)',
    'arrayPartialShuffle([1,2,3,4,5],0,41)',
    'arrayPartialShuffle([1,2,3,4,5],1,41)',
    'arrayPartialShuffle([1,2,3,4,5],2,41)',
    'arrayPartialShuffle([1,2,3,4,5],3,41)',
    'arrayPartialShuffle([1,2,3,4,5],9,41)',
    'arrayPartialShuffle([1,2,3],-1,41)',
  ];

  await withEngine(async (engine) => {
    for (const expression of expressions) {
      const query = `SELECT ${expression} AS value,toTypeName(${expression}) AS type`;
      const reference = spawnSync(binary, [
        'local', '--query', `${query} SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow`,
      ], { timeout: 60000, env: { ...process.env, TMPDIR: '/dev/shm' } });
      assert.equal(reference.status, 0, reference.stderr.toString());
      const expected = JSON.parse(reference.stdout.toString());
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(actual.type, expected.type, expression);
      assert.deepEqual(actual.value, expected.value, expression);
    }
  });
});
