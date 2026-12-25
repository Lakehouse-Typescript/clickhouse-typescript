import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-enumerate-ranked-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('ranked dense and unique enumeration apply clear depth across nested arrays', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayEnumerateDenseRanked(1,[[10,10,30,20],[40,50,10,30]],2) AS dense_global, ' +
      'arrayEnumerateDenseRanked(2,[[10,10,30,20],[40,50,10,30]],2) AS dense_rows, ' +
      'arrayEnumerateUniqRanked(1,[[1,2,3],[2,2,1],[3]],2) AS uniq_global, ' +
      'arrayEnumerateUniqRanked(2,[[1,2,3],[2,2,1],[3]],2) AS uniq_rows, ' +
      'arrayEnumerateDenseRanked(1,[[[1,2],[2,3]],[[1,4]]],1) AS truncated, ' +
      'arrayEnumerateDenseRanked(toUInt8(1),[10,20,10,30],toUInt8(1)) AS constant_args, ' +
      'toTypeName(arrayEnumerateDenseRanked(1,[[1,2],[3]],2)) AS nested_type',
    );
    assert.deepEqual(result.rows[0], {
      dense_global: [[1,1,2,3],[4,5,1,2]], dense_rows: [[1,1,2,3],[1,2,3,4]],
      uniq_global: [[1,1,1],[2,3,2],[2]], uniq_rows: [[1,1,1],[1,2,1],[1]],
      truncated: [1,2], constant_args: [1,2,1,3], nested_type: 'Array(Array(UInt32))',
    });
  });
});

test('ranked array enumeration validates constant depth arguments against array depth', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT arrayEnumerateDenseRanked(0,[1,2],1)'), /positive integer/);
    await assert.rejects(engine.execute('SELECT arrayEnumerateDenseRanked(2,[1,2],1)'), /larger than max_array_depth/);
    await assert.rejects(engine.execute('SELECT arrayEnumerateUniqRanked(1,[1,2],2)'), /array depth/);
    await assert.rejects(
      engine.execute('SELECT arrayEnumerateDenseRanked(1,[1,2],number) FROM numbers(1)'),
      /Expected a positive integer/,
    );
  });
});

test('ranked array enumeration matches ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    'arrayEnumerateDenseRanked(1,[10,20,10,30],1)',
    'arrayEnumerateDenseRanked(1,[[10,10,30,20],[40,50,10,30]],2)',
    'arrayEnumerateDenseRanked(2,[[10,10,30,20],[40,50,10,30]],2)',
    'arrayEnumerateUniqRanked(1,[[1,2,3],[2,2,1],[3]],2)',
    'arrayEnumerateUniqRanked(2,[[1,2,3],[2,2,1],[3]],2)',
    'arrayEnumerateDenseRanked(1,[[[1,2],[2,3]],[[1,4]]],1)',
    'arrayEnumerateDenseRanked(toUInt8(1),[10,20,10,30],toUInt8(1))',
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
      assert.equal(actual.type, expected.type, expression);
      assert.equal(serialize(actual.value), serialize(expected.value), expression);
    }
  });
});
