import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-auc-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

function assertClose(actual, expected, expression) {
  if (expected === null) {
    assert.ok(Number.isNaN(actual), `${expression}: expected NaN, received ${actual}`);
  } else {
    assert.ok(Math.abs(actual - expected) <= 1e-14, `${expression}: ${actual} != ${expected}`);
  }
}

test('array AUC functions calculate ROC and precision-recall areas', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayROCAUC([0.1,0.4,0.35,0.8],[0,0,1,1]) AS roc, ' +
      'arrayAUC([0.1,0.4,0.35,0.8],[0,0,1,1]) AS roc_alias, ' +
      'arrayAUCPR([0.1,0.4,0.35,0.8],[0,0,1,1]) AS pr, ' +
      'arrayPRAUC([0.1,0.4,0.35,0.8],[0,0,1,1]) AS pr_alias, ' +
      'arrayROCAUC([1,1,1,1],[0,0,1,1]) AS tied_roc, ' +
      'arrayAUCPR([1,1,1,1],[0,0,1,1]) AS tied_pr, ' +
      'arrayROCAUC([1,2,3,4],[0,0,1,1],false) AS unscaled_roc, ' +
      'arrayROCAUC([1,2],[0,1],true,[0,0,1,1]) AS partial_roc, ' +
      'arrayAUCPR([1,2],[0,1],[0,0,1]) AS partial_pr, ' +
      'arrayROCAUC([1,2],[1,0],true,[1,0,2,2]) AS offset_roc, ' +
      'arrayAUCPR([1,2],[1,0],[1,0,2]) AS offset_pr, ' +
      'arrayROCAUC(CAST([],\'Array(Float64)\'),CAST([],\'Array(UInt8)\')) AS empty_roc, ' +
      'arrayAUCPR([1,2],[0,0]) AS no_positive_pr',
    );
    const row = result.rows[0];
    assertClose(row.roc, 0.75, 'ROC example');
    assertClose(row.roc_alias, 0.75, 'ROC alias');
    assertClose(row.pr, 5 / 6, 'PR example');
    assertClose(row.pr_alias, 5 / 6, 'PR alias');
    assertClose(row.tied_roc, 0.5, 'tied ROC');
    assertClose(row.tied_pr, 0.5, 'tied PR');
    assertClose(row.unscaled_roc, 4, 'unscaled ROC');
    assertClose(row.partial_roc, 1, 'partial ROC');
    assertClose(row.partial_pr, 1, 'partial PR');
    assertClose(row.offset_roc, 0.25, 'offset ROC');
    assertClose(row.offset_pr, 1 / 3, 'offset PR');
    assert.ok(Number.isNaN(row.empty_roc));
    assert.equal(row.no_positive_pr, 0);

    const type = await engine.execute(
      'SELECT toTypeName(arrayROCAUC([1,2],[0,1])) AS roc_type, ' +
      'toTypeName(arrayAUCPR([1,2],[0,1])) AS pr_type',
    );
    assert.deepEqual(type.rows[0], { roc_type: 'Float64', pr_type: 'Float64' });

    const dynamicOffsets = await engine.execute(
      'SELECT arrayROCAUC([1,2],[1,0],true,[number,0,1,1]) AS auc FROM numbers(2)',
    );
    assert.deepEqual(dynamicOffsets.rows.map((value) => value.auc), [0, 1]);

    await assert.rejects(engine.execute('SELECT arrayROCAUC([1],[0,1])'), /equal sizes/);
    await assert.rejects(engine.execute('SELECT arrayROCAUC([toDecimal32(1,2)],[0])'), /numeric/);
    await assert.rejects(engine.execute('SELECT arrayROCAUC([1,2],[1,NULL])'), /numeric or Enum/);
    await assert.rejects(engine.execute('SELECT arrayROCAUC([1,2],[1,0],1)'), /const Bool/);
    await assert.rejects(engine.execute('SELECT arrayROCAUC([1,2],[1,0],true,[0,0,1])'), /size 4/);
    await assert.rejects(engine.execute('SELECT arrayAUCPR([1,2],[1,0],[0,0,1,1])'), /size 3/);
    await assert.rejects(engine.execute('SELECT arrayAUCPR([1,2],[1,0],[-1,0,1])'), /negative/);
  });
});

test('array AUC functions match ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    'arrayROCAUC([0.1,0.4,0.35,0.8],[0,0,1,1])',
    'arrayAUC([0.1,0.4,0.35,0.8],[0,0,1,1])',
    'arrayAUCPR([0.1,0.4,0.35,0.8],[0,0,1,1])',
    'arrayPRAUC([0.1,0.4,0.35,0.8],[0,0,1,1])',
    'arrayROCAUC([1,1,1,1],[0,0,1,1])',
    'arrayAUCPR([1,1,1,1],[0,0,1,1])',
    'arrayROCAUC([1,2,3,4],[0,0,1,1],false)',
    'arrayROCAUC([1,2],[0,1],true,[0,0,1,1])',
    'arrayROCAUC([1,2],[0,1],true,[toInt128(0),toInt128(0),toInt128(1),toInt128(1)])',
    'arrayAUCPR([1,2],[0,1],[0,0,1])',
    'arrayROCAUC([1,2],[toFloat64(0),toFloat64(1)])',
    "arrayROCAUC([1,2],[CAST('no','Enum8(''no''=0,''yes''=1)'),CAST('yes','Enum8(''no''=0,''yes''=1)')])",
    'arrayROCAUC([1,2],[1,0],true,[1,0,2,2])',
    'arrayAUCPR([1,2],[1,0],[1,0,2])',
    "arrayROCAUC(CAST([], 'Array(Float64)'),CAST([], 'Array(UInt8)'))",
    'arrayROCAUC([1,2],[0,0])',
    'arrayAUCPR([1,2],[0,0])',
    "arrayROCAUC([toFloat64('nan'),1],[1,0])",
    "arrayAUCPR([toFloat64('nan'),1],[1,0])",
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
