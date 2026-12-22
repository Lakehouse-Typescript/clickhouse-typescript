import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-levenshtein-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayLevenshteinDistance handles insertions, deletions, substitutions, and typed values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT arrayLevenshteinDistance([1,2,4],[1,2,3]) AS substitution, " +
      'arrayLevenshteinDistance([1,2],[1,2,3]) AS insertion, ' +
      'arrayLevenshteinDistance([1,2,3],[1,3]) AS deletion, ' +
      'arrayLevenshteinDistance([],[]) AS empty, ' +
      'arrayLevenshteinDistance([toInt32(1)],[toInt64(1)]) AS integer_widths, ' +
      'arrayLevenshteinDistance([1],[1.]) AS integer_float, ' +
      "arrayLevenshteinDistance([NULL,1],[NULL,2]) AS null_values, " +
      "arrayLevenshteinDistance([toFloat64('nan')],[toFloat64('nan')]) AS nan_values, " +
      'arrayLevenshteinDistance([0.],[-0.]) AS signed_zero',
    );
    assert.deepEqual(result.rows[0], {
      substitution: 1, insertion: 1, deletion: 1, empty: 0, integer_widths: 0, integer_float: 1,
      null_values: 1, nan_values: 1, signed_zero: 0,
    });
    const types = await engine.execute(
      "SELECT toTypeName(arrayLevenshteinDistance([1],[2])) AS plain, " +
      "toTypeName(arrayLevenshteinDistanceWeighted(['a'],['b'],[1.],[3.])) AS weighted",
    );
    assert.deepEqual(types.rows[0], { plain: 'UInt32', weighted: 'Float64' });
  });
});

test('weighted arrayLevenshteinDistance uses per-element edit costs', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT arrayLevenshteinDistanceWeighted(['A','B','C'],['A','K','L'],[1.0,2,3],[3.0,4,5]) AS example, " +
      "arrayLevenshteinDistanceWeighted(['a'],['b'],[1.],[3.]) AS substitution, " +
      "arrayLevenshteinDistanceWeighted(['a'],CAST([] AS Array(String)),[4.],CAST([] AS Array(Float64))) AS deletion, " +
      "arrayLevenshteinDistanceWeighted(CAST([] AS Array(String)),['b'],CAST([] AS Array(Float64)),[5.]) AS insertion",
    );
    assert.deepEqual(result.rows[0], { example: 14, substitution: 4, deletion: 4, insertion: 5 });
    await assert.rejects(
      engine.execute("SELECT arrayLevenshteinDistanceWeighted(['a','b'],['c'],[1.],[3.])"),
      /same size/,
    );
    await assert.rejects(
      engine.execute("SELECT arrayLevenshteinDistanceWeighted(['a'],['b'],['1'],['2'])"),
      /numeric Arrays/,
    );
  });
});

test('array Levenshtein functions match ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    'arrayLevenshteinDistance([1,2,4],[1,2,3])',
    'arrayLevenshteinDistance([1,2],[1,2,3])',
    'arrayLevenshteinDistance([1,2,3],[1,3])',
    'arrayLevenshteinDistance([],[])',
    'arrayLevenshteinDistance([toInt32(1)],[toInt64(1)])',
    'arrayLevenshteinDistance([1],[1.])',
    "arrayLevenshteinDistance([NULL,1],[NULL,2])",
    "arrayLevenshteinDistance([toFloat64('nan')],[toFloat64('nan')])",
    'arrayLevenshteinDistance([0.],[-0.])',
    "arrayLevenshteinDistanceWeighted(['A','B','C'],['A','K','L'],[1.0,2,3],[3.0,4,5])",
    "arrayLevenshteinDistanceWeighted(['a'],['b'],[1.],[3.])",
    "arrayLevenshteinDistanceWeighted(['a'],CAST([] AS Array(String)),[4.],CAST([] AS Array(Float64)))",
    "arrayLevenshteinDistanceWeighted(CAST([] AS Array(String)),['b'],CAST([] AS Array(Float64)),[5.])",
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
