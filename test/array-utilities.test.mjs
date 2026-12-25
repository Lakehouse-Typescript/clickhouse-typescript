import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-utilities-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayEnumerateDense assigns a stable encounter number to each distinct value', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayEnumerateDense([10,20,10,30]) AS basic, ' +
      'arrayEnumerateDense([NULL,1,NULL,2,1]) AS nullable, ' +
      'arrayEnumerateDense([0.0,-0.0,0.0]) AS signed_zero, ' +
      "arrayEnumerateDense([toFloat64('nan'),1,toFloat64('nan')]) AS nan_values, " +
      'arrayEnumerateDense([(1,NULL),(1,NULL),(1,2)]) AS tuples, ' +
      'toTypeName(arrayEnumerateDense([1,2])) AS result_type',
    );
    assert.deepEqual(result.rows[0], {
      basic: [1,2,1,3], nullable: [1,2,1,3,2], signed_zero: [1,2,1],
      nan_values: [1,2,1], tuples: [1,1,2], result_type: 'Array(UInt32)',
    });
  });
});

test('arrayZipUnaligned pads shorter inputs and marks tuple fields nullable', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT arrayZipUnaligned(['a'],[1,2,3]) AS padded, " +
      'arrayZipUnaligned(CAST([1] AS Array(Nullable(Int16))),[2,3]) AS nullable_values, ' +
      'arrayZipUnaligned([1]) AS one_array, arrayZipUnaligned([],[]) AS empty, ' +
      "zip(['a','b'],[1,2]) AS alias, " +
      "toTypeName(arrayZipUnaligned(['a','b'],[1,2])) AS result_type",
    );
    assert.deepEqual(result.rows[0], {
      padded: [['a',1],[null,2],[null,3]],
      nullable_values: [[1,2],[null,3]], one_array: [[1]], empty: [],
      alias: [['a',1],['b',2]],
      result_type: 'Array(Tuple(Nullable(String), Nullable(UInt8)))',
    });
  });
});

test('arrayWithConstant repeats typed values and validates its size', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT arrayWithConstant(3,1) AS basic, arrayWithConstant(0,toInt16(2)) AS empty, " +
      "arrayWithConstant(2,CAST(NULL AS Nullable(Int16))) AS nullable, " +
      "arrayWithConstant(toLowCardinality(toInt8(2)),1) AS low_cardinality, " +
      'toTypeName(arrayWithConstant(2,NULL)) AS null_type, ' +
      'toTypeName(arrayWithConstant(0,toInt16(2))) AS empty_type',
    );
    assert.deepEqual(result.rows[0], {
      basic: [1,1,1], empty: [], nullable: [null,null], low_cardinality: [1,1],
      null_type: 'Array(Nullable(Nothing))', empty_type: 'Array(Int16)',
    });
    await assert.rejects(engine.execute('SELECT arrayWithConstant(-1,1)'), /cannot be negative/);
    assert.deepEqual((await engine.execute('SELECT arrayWithConstant(1.5,1) AS v')).rows, [{ v: [1] }]);
    await assert.rejects(engine.execute('SELECT arrayWithConstant(NULL,1)'), /integer length/);
    await assert.rejects(engine.execute('SELECT arrayWithConstant(toInt128(1),1)'), /integer length/);
  });
});

test('dense enumeration, unaligned zip, and constant arrays match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    'arrayEnumerateDense([10,20,10,30])',
    'arrayEnumerateDense([NULL,1,NULL,2,1])',
    'arrayEnumerateDense([0.0,-0.0,0.0])',
    "arrayEnumerateDense([toFloat64('nan'),1,toFloat64('nan')])",
    "arrayZipUnaligned(['a'],[1,2,3])",
    'arrayZipUnaligned(CAST([1] AS Array(Nullable(Int16))),[2,3])',
    'arrayZipUnaligned([1])',
    'arrayZipUnaligned([],[])',
    "zip(['a','b'],[1,2])",
    "arrayWithConstant(3,1)",
    'arrayWithConstant(0,toInt16(2))',
    'arrayWithConstant(2,CAST(NULL AS Nullable(Int16)))',
    'arrayWithConstant(toLowCardinality(toInt8(2)),1)',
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
