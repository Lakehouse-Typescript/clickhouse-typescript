import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-normalized-gini-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

function assertClose(actual, expected, expression) {
  if (expected === null || Number.isNaN(expected)) {
    assert.ok(!Number.isFinite(actual), `${expression}: expected a non-finite value, received ${actual}`);
  } else {
    assert.ok(Math.abs(actual - expected) <= 1e-14, `${expression}: ${actual} != ${expected}`);
  }
}

test('arrayNormalizedGini calculates predicted and ideal Gini coefficients', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayNormalizedGini([0.9,0.3,0.8,0.7],[6,1,0,2]) AS example, ' +
      'arrayNormalizedGini([1,1],[1,0]) AS tied, ' +
      'arrayNormalizedGini([1,2],[0,1]) AS ideal, ' +
      'arrayNormalizedGini([1,2],[0.5,1.5]) AS fractional, ' +
      'arrayNormalizedGini([true,false],[false,true]) AS boolean_values, ' +
      "arrayNormalizedGini(CAST([], 'Array(Float64)'), CAST([], 'Array(Int8)')) AS empty, " +
      'arrayNormalizedGini([1,2],[0,0]) AS zero_labels, ' +
      "arrayNormalizedGini([toFloat64('nan'),1],[1,0]) AS nan_prediction, " +
      "arrayNormalizedGini([1,2],[toFloat64('nan'),0]) AS nan_label",
    );
    const row = result.rows[0];
    const assertTuple = (actual, expected, expression) => {
      assert.equal(actual.length, 3, expression);
      for (let index = 0; index < 3; index += 1) {
        assertClose(actual[index], expected[index], `${expression} field ${index + 1}`);
      }
    };
    assertTuple(row.example, [0.18055555555555558, 0.2638888888888889, 0.6842105263157896], 'example');
    assertTuple(row.tied, [-0.25, 0.25, -1], 'stable ties');
    assertTuple(row.ideal, [0.25, 0.25, 1], 'ideal ordering');
    assertTuple(row.fractional, [0.125, 0.125, 1], 'fractional labels');
    assertTuple(row.boolean_values, [-0.25, 0.25, -1], 'Boolean values');
    assert.ok(row.empty[0] === Number.POSITIVE_INFINITY);
    assert.ok(row.empty[1] === Number.POSITIVE_INFINITY);
    assert.ok(Number.isNaN(row.empty[2]));
    assertTuple(row.zero_labels, [Number.NaN, Number.NaN, Number.NaN], 'zero labels');
    assertTuple(row.nan_prediction, [-0.25, 0.25, -1], 'NaN prediction ordering');
    assertTuple(row.nan_label, [Number.NaN, Number.NaN, Number.NaN], 'NaN label');

    const type = await engine.execute(
      'SELECT toTypeName(arrayNormalizedGini([1,2],[0,1])) AS result_type',
    );
    assert.equal(type.rows[0].result_type, 'Tuple(Float64, Float64, Float64)');

    await assert.rejects(engine.execute('SELECT arrayNormalizedGini([1],[0,1])'), /equal sizes/);
    await assert.rejects(engine.execute('SELECT arrayNormalizedGini([1,NULL],[0,1])'), /numeric elements/);
    await assert.rejects(engine.execute('SELECT arrayNormalizedGini([toDecimal32(1,2)],[0])'), /numeric elements/);
    await assert.rejects(engine.execute('SELECT arrayNormalizedGini([1],[0],true)'), /passed 3, should be 2/);
  });
});

test('arrayNormalizedGini matches ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    'arrayNormalizedGini([0.9,0.3,0.8,0.7],[6,1,0,2])',
    'arrayNormalizedGini([1,1],[1,0])',
    'arrayNormalizedGini([1,2],[0,1])',
    'arrayNormalizedGini([1,2],[-1,-2])',
    'arrayNormalizedGini([1,2],[1,1])',
    'arrayNormalizedGini([1,2],[0,0])',
    'arrayNormalizedGini([1,2],[0.5,1.5])',
    'arrayNormalizedGini([true,false],[false,true])',
    'arrayNormalizedGini([toFloat64(1),2],[toInt64(1),2])',
    "arrayNormalizedGini(CAST([], 'Array(Float64)'), CAST([], 'Array(Int8)'))",
    "arrayNormalizedGini([toFloat64('nan'),1],[1,0])",
    "arrayNormalizedGini([1,2],[toFloat64('nan'),0])",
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
      assert.equal(actual.value.length, 3, expression);
      for (let index = 0; index < 3; index += 1) {
        assertClose(actual.value[index], expected.value[index], `${expression} field ${index + 1}`);
      }
    }
  });
});
