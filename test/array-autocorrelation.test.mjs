import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-autocorrelation-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

function assertCloseArray(actual, expected, epsilon = 1e-14) {
  assert.equal(actual.length, expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    if (expected[index] === null) assert.ok(Number.isNaN(actual[index]), `expected NaN at index ${index}`);
    else assert.ok(Math.abs(actual[index] - expected[index]) <= epsilon, `index ${index}: ${actual[index]} != ${expected[index]}`);
  }
}

test('arrayAutocorrelation computes normalized lags and honors max_lag', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayAutocorrelation([1,2,3,4,5]) AS linear, ' +
      'arrayAutocorrelation([10,20,10]) AS symmetric, ' +
      'arrayAutocorrelation([1,2,3,4,5],0) AS no_lags, ' +
      'arrayAutocorrelation([1,2,3,4,5],3) AS limited, ' +
      'arrayAutocorrelation([1,2,3,4,5],9) AS oversized, ' +
      'arrayAutocorrelation([]) AS empty, ' +
      'arrayAutocorrelation([5,5,5]) AS constant, ' +
      'arrayAutocorrelation([toDecimal32(1,2),toDecimal32(2,2)]) AS decimal_values',
    );
    const row = result.rows[0];
    assertCloseArray(row.linear, [1, 0.4, -0.1, -0.4, -0.4]);
    assertCloseArray(row.symmetric, [1, -2 / 3, 1 / 6]);
    assert.deepEqual(row.no_lags, []);
    assertCloseArray(row.limited, [1, 0.4, -0.1]);
    assertCloseArray(row.oversized, [1, 0.4, -0.1, -0.4, -0.4]);
    assert.deepEqual(row.empty, []);
    assertCloseArray(row.constant, [null, null, null]);
    assertCloseArray(row.decimal_values, [1, -0.5]);

    const type = await engine.execute(
      'SELECT toTypeName(arrayAutocorrelation([1,2])) AS result_type',
    );
    assert.equal(type.rows[0].result_type, 'Array(Float64)');

    const varyingLag = await engine.execute(
      'SELECT arrayAutocorrelation([1,2,3],number) AS coefficients FROM numbers(4)',
    );
    assert.deepEqual(varyingLag.rows.map((row) => row.coefficients), [
      [], [1], [1, 0], [1, 0, -0.5],
    ]);

    await assert.rejects(engine.execute('SELECT arrayAutocorrelation([1,2],-1)'), /non-negative/);
    await assert.rejects(engine.execute('SELECT arrayAutocorrelation([1,2],1.5)'), /integer/);
    await assert.rejects(engine.execute('SELECT arrayAutocorrelation([1,NULL,3])'), /only accepts arrays/);
    await assert.rejects(engine.execute("SELECT arrayAutocorrelation(['a','b'])"), /only accepts arrays/);
  });
});

test('arrayAutocorrelation results match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    'arrayAutocorrelation([1,2,3,4,5])',
    'arrayAutocorrelation([10,20,10])',
    'arrayAutocorrelation([])',
    'arrayAutocorrelation([5,5,5])',
    'arrayAutocorrelation([1,2,3,4,5],0)',
    'arrayAutocorrelation([1,2,3,4,5],3)',
    'arrayAutocorrelation([1,2,3,4,5],9)',
    'arrayAutocorrelation([toDecimal32(1,2),toDecimal32(2,2)])',
    'arrayAutocorrelation([toInt128(1),toInt128(2)])',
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
      assertCloseArray(actual.value, expected.value);
    }
  });
});
