import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-shapes-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayShingles builds consecutive subarrays and keeps the element type', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayShingles([1,2,3,4],2) AS pairs, arrayShingles([1,2,3],1) AS singletons, ' +
      'arrayShingles([1,2,3],3) AS full, ' +
      'toTypeName(arrayShingles(CAST([1,2] AS Array(Int16)),1)) AS result_type, ' +
      'arrayShingles([1,2],toNullable(toInt8(1))) AS nullable_width, ' +
      'arrayShingles([1,2],NULL) AS null_width',
    );
    assert.deepEqual(result.rows[0], {
      pairs: [[1,2],[2,3],[3,4]], singletons: [[1],[2],[3]], full: [[1,2,3]],
      result_type: 'Array(Array(Int16))', nullable_width: [[1],[2]], null_width: null,
    });
  });
});

test('arrayShingles validates positive integer widths within the source length', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT arrayShingles([1,2],0)'), /positive integer/);
    await assert.rejects(engine.execute('SELECT arrayShingles([1,2],-1)'), /positive integer/);
    await assert.rejects(engine.execute('SELECT arrayShingles([1,2],3)'), /array length/);
    await assert.rejects(engine.execute('SELECT arrayShingles([1,2],1.5)'), /integer shingle length/);
  });
});

test('arrayTranspose transposes rectangular nested arrays and preserves nested values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayTranspose([[1,2],[3,4]]) AS square, ' +
      'arrayTranspose([[1,2,3],[4,5,6]]) AS rectangular, ' +
      "arrayTranspose([['a','b'],['c','d']]) AS strings, " +
      'arrayTranspose(CAST([[1,NULL],[2,3]] AS Array(Array(Nullable(Int16))))) AS nullable, ' +
      'arrayTranspose(CAST([] AS Array(Array(UInt8)))) AS empty, ' +
      'arrayTranspose([[],[]]) AS zero_width, ' +
      "toTypeName(arrayTranspose(CAST([] AS Array(Array(UInt8))))) AS result_type",
    );
    assert.deepEqual(result.rows[0], {
      square: [[1,3],[2,4]], rectangular: [[1,4],[2,5],[3,6]],
      strings: [['a','c'],['b','d']], nullable: [[1,2],[null,3]],
      empty: [], zero_width: [], result_type: 'Array(Array(UInt8))',
    });
  });
});

test('arrayTranspose validates nested array shape and equal row lengths', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT arrayTranspose([1,2])'), /Array\(Array\(T\)\)/);
    await assert.rejects(engine.execute('SELECT arrayTranspose([[1,2],[3]])'), /equal sizes/);
  });
});

test('arrayShingles and arrayTranspose match ClickHouse values and result types', { skip: !binary }, async () => {
  const expressions = [
    'arrayShingles([1,2,3,4],2)',
    'arrayShingles(CAST([1,2] AS Array(Int16)),1)',
    'arrayShingles([1,2],toUInt128(1))',
    'arrayShingles([1,2],toNullable(toInt8(1)))',
    'arrayTranspose([[1,2],[3,4]])',
    'arrayTranspose([[1,2,3],[4,5,6]])',
    "arrayTranspose([['a','b'],['c','d']])",
    'arrayTranspose(CAST([] AS Array(Array(UInt8))))',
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
