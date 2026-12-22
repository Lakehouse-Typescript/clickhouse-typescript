import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-similarity-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

function assertClose(actual, expected, expression) {
  assert.ok(Math.abs(actual - expected) <= 1e-14, `${expression}: ${actual} != ${expected}`);
}

test('arraySimilarity normalizes weighted edit distance and validates aligned weights', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT arraySimilarity(['A','B','C'],['A','K','L'],[1,2,3],[3,4,5]) AS example, " +
      'arraySimilarity([1,2],[1,3],[1,1],[1,1]) AS substitution, ' +
      'arraySimilarity([1,2],[1,2,3],[1,1],[1,1,1]) AS insertion, ' +
      'arraySimilarity([1,2],[1,2],[1,1],[1,1]) AS identical, ' +
      'arraySimilarity([1],[2],[0],[0]) AS zero_weights, ' +
      "arraySimilarity(CAST([], 'Array(String)'),CAST([], 'Array(String)')," +
      "CAST([], 'Array(UInt8)'),CAST([], 'Array(UInt8)')) AS empty",
    );
    const row = result.rows[0];
    assertClose(row.example, 2 / 9, 'documentation example');
    assertClose(row.substitution, 0.5, 'substitution');
    assertClose(row.insertion, 0.8, 'insertion');
    assert.equal(row.identical, 1);
    assert.equal(row.zero_weights, 1);
    assert.equal(row.empty, 1);

    const type = await engine.execute(
      'SELECT toTypeName(arraySimilarity([1],[1],[1],[1])) AS result_type',
    );
    assert.equal(type.rows[0].result_type, 'Float64');
    await assert.rejects(engine.execute('SELECT arraySimilarity([1,2],[1],[1],[1])'), /same size/);
    await assert.rejects(
      engine.execute('SELECT arraySimilarity([1],[2],[toUInt8(1)],[toUInt16(1)])'),
      /same types/,
    );
    await assert.rejects(engine.execute("SELECT arraySimilarity([1],[2],['a'],['b'])"), /numeric/);
  });
});

test('arraySimilarity results match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    "arraySimilarity(['A','B','C'],['A','K','L'],[1,2,3],[3,4,5])",
    'arraySimilarity([1,2],[1,2],[1,1],[1,1])',
    'arraySimilarity([1,2],[1,3],[1,1],[1,1])',
    'arraySimilarity([1,2],[1,2,3],[1,1],[1,1,1])',
    'arraySimilarity([1],[2],[0],[0])',
    "arraySimilarity(CAST([], 'Array(String)'),CAST([], 'Array(String)'),CAST([], 'Array(UInt8)'),CAST([], 'Array(UInt8)'))",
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
      assertClose(actual.value, expected.value, expression);
      assert.equal(actual.type, expected.type, expression);
    }
  });
});
