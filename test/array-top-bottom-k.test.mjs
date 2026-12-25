import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-top-bottom-k-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayTopK and arrayBottomK order source values by their keys', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayTopK(3,[1,5,2,7,3]) AS top, arrayBottomK(3,[1,5,2,7,3]) AS bottom, ' +
      'arrayTopK(x->-x,2,[5,9,1,3]) AS lambda_top, ' +
      'arrayBottomK((x,y)->y,2,[\'a\',\'b\',\'c\'],[3,1,2]) AS lambda_bottom, ' +
      'arrayTopK(toUInt8(0),[1,2,3]) AS none, arrayBottomK(8,[3,1,2]) AS all_values, ' +
      'arrayTopK((x,y)->y,5,[\'a\',\'b\',\'c\'],[NULL,2,1]) AS null_keys',
    );
    assert.deepEqual(result.rows[0], {
      top: [7,5,3], bottom: [1,2,3], lambda_top: [1,3], lambda_bottom: ['b','c'],
      none: [], all_values: [1,2,3], null_keys: ['b','c'],
    });
  });
});

test('arrayTopK and arrayBottomK skip nullable source values and return non-nullable arrays', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayTopK(3,CAST([1,NULL,5,2,NULL] AS Array(Nullable(Int16)))) AS top, ' +
      'arrayBottomK(8,CAST([1,NULL,5,2,NULL] AS Array(Nullable(Int16)))) AS bottom, ' +
      'toTypeName(arrayTopK(3,CAST([1,NULL,5,2] AS Array(Nullable(Int16))))) AS output_type, ' +
      'arrayTopK(4,CAST([NULL,NULL] AS Array(Nullable(Int8)))) AS all_null, ' +
      'toTypeName(arrayTopK(2,[])) AS empty_type, arrayTopK(NULL,[1,2]) AS null_count',
    );
    assert.deepEqual(result.rows[0], {
      top: [5,2,1], bottom: [1,2,5], output_type: 'Array(Int16)',
      all_null: [], empty_type: 'Array(Nothing)', null_count: null,
    });
  });
});

test('arrayTopK and arrayBottomK validate integer counts and aligned lambda arrays', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT arrayTopK(toInt8(-1),[1,2])'), /must be non-negative/);
    await assert.rejects(engine.execute('SELECT arrayTopK(2.5,[1,2])'), /integer type/);
    await assert.rejects(
      engine.execute('SELECT arrayBottomK((x,y)->y,2,[1,2],[3])'),
      /must have equal size/,
    );
  });
});

test('arrayTopK and arrayBottomK match ClickHouse values and result types', { skip: !binary }, async () => {
  const expressions = [
    'arrayTopK(3,[1,5,2,7,3])',
    'arrayBottomK(3,[1,5,2,7,3])',
    'arrayTopK(x->-x,2,[5,9,1,3])',
    "arrayTopK((x,y)->y,2,['a','b','c'],[3,1,2])",
    "arrayBottomK((x,y)->y,2,['a','b','c'],[3,1,2])",
    'arrayTopK(4,[3,2,3,2,1])',
    'arrayBottomK(4,[3,2,3,2,1])',
    'arrayTopK(0,[1,2])',
    'arrayBottomK(8,[3,1,2])',
    'arrayTopK(3,CAST([1,NULL,5,2] AS Array(Nullable(Int16))))',
    'arrayBottomK(8,CAST([1,NULL,5,2] AS Array(Nullable(Int16))))',
    'arrayTopK(4,CAST([NULL,NULL] AS Array(Nullable(Int8))))',
    'arrayTopK(toUInt8(2),[1,2,3])',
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
