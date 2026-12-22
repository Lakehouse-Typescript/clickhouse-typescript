import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-first-default-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

test('firstNonDefault uses each argument type’s default', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT firstNonDefault(NULL,0) AS missing,
      firstNonDefault(NULL,toNullable(0),1) AS nullable_zero,
      firstNonDefault('', 'hello') AS text,firstNonDefault([0],[1]) AS items,
      firstNonDefault([],[]) AS empty,
      firstNonDefault(tuple(0,''),tuple(1,'a')) AS pair,
      toString(firstNonDefault(toDate32('1970-01-01'),toDate32('2020-01-01'))) AS date,
      firstNonDefault(toFloat64('-0'),1.) AS negative_zero`);
    assert.deepEqual(result.rows[0], {
      missing: null, nullable_zero: 0, text: 'hello', items: [0], empty: [], pair: [1, 'a'],
      date: '2020-01-01', negative_zero: -0,
    });
    for (const sql of ['SELECT firstNonDefault()', "SELECT firstNonDefault(0,'x')", 'SELECT firstNonDefault(NULL,[1])']) {
      await assert.rejects(engine.execute(sql), undefined, sql);
    }
  });
});

test('firstNonDefault types and values match ClickHouse', { skip: !binary }, async () => {
  const groups = [
    ['firstNonDefault(NULL,0)', 'firstNonDefault(0,NULL,2)', 'firstNonDefault(toNullable(0),1)',
      'firstNonDefault(toLowCardinality(0),toLowCardinality(toInt16(2)))',
      'firstNonDefault(toLowCardinality(toNullable(0)),toLowCardinality(1))'],
    ["firstNonDefault(toFloat64('0'),toFloat64('-0'))", "firstNonDefault(toFloat64('nan'),1.)",
      "firstNonDefault(toFixedString('',2),toFixedString('a',2))", 'firstNonDefault([0],[1])',
      "firstNonDefault(tuple(0,''),tuple(1,'a'))", 'firstNonDefault(tuple(toNullable(0)),tuple(toNullable(1)))'],
    ["firstNonDefault(toDate32('1970-01-01'),toDate32('2020-01-01'))",
      "firstNonDefault(toDecimal32('0',1),toDecimal64('1.2',1))",
      "firstNonDefault(map('a',0),map('b',1))", 'firstNonDefault([],[])',
      'firstNonDefault(toLowCardinality(1),CAST(0 AS Dynamic),toInt16(0))'],
  ];
  await withEngine(async (engine) => {
    for (const group of groups) {
      const sql = 'SELECT ' + group.map((expression, index) => expression + ' AS v' + index).join(',');
      const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
        '-q', sql + ' FORMAT RowBinaryWithNamesAndTypes'], { timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinaryWithNamesAndTypes'),
        reference.stdout, group.join('\n'));
    }
    const sql = 'SELECT firstNonDefault(number%3,number%5,7) AS value FROM numbers(12)';
    const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
      '-q', sql + ' FORMAT RowBinaryWithNamesAndTypes'], { timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinaryWithNamesAndTypes'),
      reference.stdout);
  });
});
