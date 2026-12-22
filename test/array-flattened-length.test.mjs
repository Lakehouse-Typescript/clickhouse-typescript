import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-flattened-length-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayFlattenedLength counts leaves through Array nesting only', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayFlattenedLength([[[1]],[[2],[3]]]) AS nested_count, ' +
      'arrayFlattenedLength([1,2,3]) AS flat_count, ' +
      'arrayFlattenedLength([]) AS empty_count, ' +
      "arrayFlattenedLength([map('a',[1,2,3])]) AS map_count, " +
      'arrayFlattenedLength([(1,[1,2]),(2,[3])]) AS tuple_count, ' +
      'arrayFlattenedLength([[NULL],[1,NULL]]) AS null_count',
    );
    assert.deepEqual(result.rows[0], {
      nested_count: 3n,
      flat_count: 3n,
      empty_count: 0n,
      map_count: 1n,
      tuple_count: 2n,
      null_count: 3n,
    });

    const inferred = await engine.execute(
      'SELECT toTypeName([[NULL],[1,NULL]]) AS nested_type, ' +
      'arrayFlatten([[NULL],[1,NULL]]) AS flattened, ' +
      'toTypeName(arrayFlatten([[NULL],[1,NULL]])) AS flattened_type, ' +
      'toTypeName([[],[1]]) AS empty_nested_type',
    );
    assert.deepEqual(inferred.rows[0], {
      nested_type: 'Array(Array(Nullable(UInt8)))',
      flattened: [null, 1, null],
      flattened_type: 'Array(Nullable(UInt8))',
      empty_nested_type: 'Array(Array(UInt8))',
    });

    const type = await engine.execute(
      'SELECT toTypeName(arrayFlattenedLength([[1],[2]])) AS count_type',
    );
    assert.equal(type.rows[0].count_type, 'UInt64');
    await assert.rejects(engine.execute("SELECT arrayFlattenedLength('array')"), /Array/);
  });
});

test('arrayFlattenedLength matches ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    'arrayFlattenedLength([[[1]],[[2],[3]]])',
    'arrayFlattenedLength([1,2,3])',
    'arrayFlattenedLength([])',
    "arrayFlattenedLength([map('a',[1,2,3])])",
    'arrayFlattenedLength([(1,[1,2]),(2,[3])])',
    'arrayFlattenedLength([[NULL],[1,NULL]])',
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
      assert.equal(String(actual.value), String(expected.value), expression);
      assert.equal(actual.type, expected.type, expression);
    }
  });
});
