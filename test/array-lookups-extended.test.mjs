import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-lookups-extended-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('extended array lookups handle subsequences, sorted indexes, and nullable positions', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT hasSubstr([],[]) AS empty_subsequence, ' +
      'hasSubstr([1,2,NULL,3,4],[2,NULL,3]) AS null_subsequence, ' +
      'hasSubstr([1,1,1,2],[1,1,2]) AS overlapping_subsequence, ' +
      'hasSubstr([1,2,3],[3,2]) AS reversed_subsequence, ' +
      'hasSubstr([[1,2],[3,4]],[[3,4]]) AS nested_subsequence, ' +
      'indexOfAssumeSorted([1,3,3,3,4,4,5],4) AS sorted_position, ' +
      'indexOfAssumeSorted([1,NULL,NULL],NULL) AS sorted_null_position, ' +
      'indexOfAssumeSorted(CAST([] AS Array(UInt8)),1) AS sorted_missing, ' +
      'array_position([1,NULL,2],NULL) AS null_position, ' +
      'array_position([1,2],3) AS missing_position, ' +
      'array_position([0.0,-0.0],0.0) AS signed_zero_position',
    );
    assert.deepEqual(result.rows[0], {
      empty_subsequence: 1,
      null_subsequence: 1,
      overlapping_subsequence: 1,
      reversed_subsequence: 0,
      nested_subsequence: 1,
      sorted_position: 5n,
      sorted_null_position: 2n,
      sorted_missing: 0n,
      null_position: 2n,
      missing_position: null,
      signed_zero_position: 1n,
    });

    const types = await engine.execute(
      'SELECT toTypeName(hasSubstr([1],[1])) AS substring_type, ' +
      'toTypeName(indexOfAssumeSorted([1,2],2)) AS sorted_index_type, ' +
      'toTypeName(array_position([1,2],3)) AS nullable_position_type',
    );
    assert.deepEqual(types.rows[0], {
      substring_type: 'UInt8',
      sorted_index_type: 'UInt64',
      nullable_position_type: 'Nullable(UInt64)',
    });

    await assert.rejects(engine.execute("SELECT hasSubstr([1],['a'])"), /incompatible/);
  });
});

test('extended array lookup results match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    'hasSubstr([],[])',
    'hasSubstr([1,2,NULL,3,4],[2,NULL,3])',
    'hasSubstr([1,1,1,2],[1,1,2])',
    'hasSubstr([1,2,3],[3,2])',
    'hasSubstr([1.0],[1])',
    'hasSubstr([[1,2],[3,4]],[[3,4]])',
    'indexOfAssumeSorted([1,3,3,3,4,4,5],4)',
    'indexOfAssumeSorted([1,NULL,NULL],NULL)',
    'indexOfAssumeSorted(CAST([] AS Array(UInt8)),1)',
    "indexOfAssumeSorted([1,2,toFloat64('nan'),NULL],toFloat64('nan'))",
    'array_position([1,NULL,2],NULL)',
    'array_position([1,2],3)',
    'array_position([0.0,-0.0],0.0)',
    "array_position([toFloat64('nan'),1,toFloat64('nan')],toFloat64('nan'))",
    'array_position([[1,2],[3,4]],[3,4])',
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
      assert.equal(
        JSON.stringify(actual, (_key, value) => typeof value === 'bigint' ? Number(value) : value),
        JSON.stringify(expected),
        expression,
      );
    }
  });
});
