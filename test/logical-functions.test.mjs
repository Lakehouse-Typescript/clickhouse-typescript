import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const expressions = [
  'and(toUInt64(0),toUInt64(1))', 'or(toInt64(0),toInt64(1))', 'not(toUInt64(0))',
  'xor(toFloat64(2),toInt64(0),toUInt8(3))', 'and(toBool(1),toUInt8(2))',
  'or(toBool(0),toNullable(toUInt64(0)))', 'not(toNullable(toBool(1)))',
  'and(0,NULL)', 'and(1,NULL)', 'or(1,NULL)', 'or(0,NULL)', 'and(NULL,NULL)',
  'xor(1,NULL)', 'not(NULL)', 'xor(toNullable(toUInt8(1)),toUInt8(0))',
  'toBool(1) AND toUInt8(2)', 'toBool(0) OR toUInt8(0)', 'NOT toBool(1)',
  'NOT toLowCardinality(toUInt8(1))', 'NOT toLowCardinality(toNullable(toBool(1)))',
  'toNullable(toBool(1)) AND toUInt8(0)', 'toNullable(toBool(1)) OR toNullable(toBool(1))',
  'toBool(1) AND NULL', 'and(toNullable(toBool(1)),toNullable(toBool(1)))',
  'xor(toNullable(toBool(1)),toUInt8(1))',
];

const invalid = [
  "SELECT 0 AND 'x'", 'SELECT 1 OR toUInt128(1)', 'SELECT NOT toInt256(1)',
  'SELECT toString(0 AND toDecimal64(1,2))', 'SELECT NOT [1] FROM numbers(0)',
];

const sql = 'SELECT ' + expressions.flatMap((expression, index) => [
  '(' + expression + ') AS v' + index, 'toTypeName(' + expression + ') AS t' + index,
]).join(',');

async function runLocal(query) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-logical-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    return (await new ClickHouseEngine(store).execute(query)).rows;
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('logical functions handle wide integers, nulls and Boolean types', async () => {
  const [row] = await runLocal(sql);
  assert.equal(row.v0, 0);
  assert.equal(row.v1, 1);
  assert.equal(row.v2, 1);
  assert.equal(row.v3, 0);
  assert.equal(row.v4, true);
  assert.equal(row.t4, 'Bool');
  assert.equal(row.v7, 0);
  assert.equal(row.v8, null);
  assert.equal(row.v9, 1);
  assert.equal(row.v10, null);
  assert.equal(row.t12, 'Nullable(Nothing)');
  await assert.rejects(runLocal('SELECT and(toUInt128(1),1)'));
  await assert.rejects(runLocal('SELECT or(1)'));
  for (const query of invalid) await assert.rejects(runLocal(query), /Invalid arguments for/);
});

test('logical function values and types agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow',
  ], { encoding: 'utf8', timeout: 60_000 });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr);
  assert.deepEqual(await runLocal(sql), [JSON.parse(reference.stdout)]);
  for (const query of invalid) {
    const rejected = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '2', '--query', query,
    ], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(rejected.error);
    assert.notEqual(rejected.status, 0, query);
  }
});
