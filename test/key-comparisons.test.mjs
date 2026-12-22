import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const setup = [
  'CREATE TABLE d (id Decimal(9,2)) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1',
  'INSERT INTO d VALUES (-1.25),(0),(1.23),(1.24),(10)',
  "CREATE TABLE t (id DateTime64(3,'UTC')) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1",
  "INSERT INTO t VALUES ('2020-01-01 00:00:00.100'),('2020-01-02 00:00:00.500')",
];
const conditions = [
  ['d', 'id<1.239', 3], ['d', 'id>-1.251', 5], ['d', 'id>=1.231', 2],
  ['d', 'id=1.23', 1], ['d', 'id<1', 2],
  ['t', "id<'2020-01-01 00:00:00.101'", 1],
  ['t', "'2020-01-02 00:00:00.500'=id", 1],
  ['t', "id>='2020-01-02 00:00:00.500'", 1],
  ['t', "'2019-01-01 00:00:00.000'>id", 0],
];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-key-comparisons-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    const engine = new ClickHouseEngine(store);
    for (const sql of setup) await engine.execute(sql);
    await run(engine);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('decimal fractions and DateTime64 strings compare correctly on indexed keys', async () => {
  await withEngine(async (engine) => {
    for (const [table, condition, count] of conditions) {
      const result = await engine.execute('SELECT count() AS n FROM ' + table + ' WHERE ' + condition);
      assert.equal(result.rows[0].n, BigInt(count), table + ' ' + condition);
    }
    const scalar = await engine.execute("SELECT '2020-01-01 00:00:00.100'<toDateTime64('2020-01-01 00:00:00.101',3,'UTC') AS a");
    assert.deepEqual(scalar.rows, [{ a: 1 }]);
  });
});

test('key comparisons agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = conditions.map(([table, condition]) => 'SELECT count() AS n FROM ' + table + ' WHERE ' + condition);
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--output_format_json_quote_64bit_integers', '0',
    '--multiquery', '--query', [...setup, ...queries.map((sql) => sql + ' FORMAT JSONEachRow')].join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line).n);
  await withEngine(async (engine) => {
    const actual = [];
    for (const sql of queries) actual.push(Number((await engine.execute(sql)).rows[0].n));
    assert.deepEqual(actual, expected);
  });
});
