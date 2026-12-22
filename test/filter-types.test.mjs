import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const setup = 'CREATE TABLE t (n UInt64) ENGINE=MergeTree ORDER BY n; INSERT INTO t VALUES (0),(1),(2),(3),(4);';
const clauses = ['PREWHERE', 'WHERE', 'HAVING', 'QUALIFY'];
const valid = [
  (x) => `toUInt8(${x}%2)`, (x) => `toInt64(${x}%2)`, (x) => `toFloat32(${x}%2)`,
  (x) => `toBool(${x}%2)`, (x) => `toNullable(toUInt64(${x}%2))`,
  (x) => `toLowCardinality(toNullable(toUInt8(${x}%2)))`, () => 'NULL',
];
const invalid = [
  (x) => `toUInt128(${x})`, (x) => `toInt256(${x})`, (x) => `toString(${x})`,
  (x) => `toDate(${x})`, (x) => `toDecimal64(${x},2)`, (x) => `tuple(${x})`,
];

function query(clause, expression) {
  const value = clause === 'HAVING' ? 'count()' : clause === 'QUALIFY' ? 'row_number() OVER (ORDER BY n)' : 'n';
  const projection = clause === 'HAVING' ? 'toString(count()) AS v' : 'toString(n) AS v';
  return `SELECT ${projection} FROM t ${clause} ${expression(value)}${clause === 'HAVING' ? '' : ' ORDER BY n'}`;
}

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-filter-types-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    for (const statement of setup.split(';').filter((part) => part.trim())) await engine.execute(statement);
    await run(engine);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('filter clauses accept native numeric types and reject other types', async () => {
  await withEngine(async (engine) => {
    for (const clause of clauses) {
      for (const expression of valid) await engine.execute(query(clause, expression));
      for (const expression of invalid) {
        await assert.rejects(engine.execute(query(clause, expression)), new RegExp(`Invalid type for filter in ${clause}`));
      }
    }
  });
});

test('filter clause types and values agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withEngine(async (engine) => {
    for (const clause of clauses) {
      for (const expression of [...valid, ...invalid]) {
        const sql = query(clause, expression);
        const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
          'local', '--max_threads', '2', '--multiquery', '--query', `${setup} ${sql} FORMAT JSONEachRow`,
        ], { encoding: 'utf8', timeout: 60_000 });
        assert.ifError(reference.error);
        if (invalid.includes(expression)) {
          assert.notEqual(reference.status, 0, sql);
          assert.match(reference.stderr, /Invalid type for filter/);
          await assert.rejects(engine.execute(sql));
        } else {
          assert.equal(reference.status, 0, `${sql}\n${reference.stderr}`);
          const rows = reference.stdout.trim() ? reference.stdout.trim().split('\n').map(JSON.parse) : [];
          assert.deepEqual((await engine.execute(sql)).rows, rows, sql);
        }
      }
    }
  });
});

const ungroupedQueries = [
  'SELECT toString(n) AS v FROM t HAVING n%2 ORDER BY n',
  'SELECT toString(n) AS v FROM t QUALIFY n%2 ORDER BY n',
  'SELECT toString(n) AS v FROM t HAVING n>1 LIMIT 1',
  'SELECT toString(n) AS v FROM t QUALIFY n>1 LIMIT 1',
  'SELECT toString(n) AS v FROM t HAVING n>1 QUALIFY n<4 ORDER BY n',
  'SELECT toString(n) AS v,toString(row_number() OVER (ORDER BY n)) AS r FROM t HAVING n>1 ORDER BY n',
  'SELECT toString(n) AS v,toString(row_number() OVER (ORDER BY n)) AS r FROM t QUALIFY n>1 ORDER BY n',
];

test('HAVING filters before windows and QUALIFY also accepts ungrouped rows', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(ungroupedQueries[0])).rows, [{ v: '1' }, { v: '3' }]);
    assert.deepEqual((await engine.execute(ungroupedQueries[3])).rows, [{ v: '2' }]);
    assert.deepEqual((await engine.execute(ungroupedQueries[5])).rows, [
      { v: '2', r: '1' }, { v: '3', r: '2' }, { v: '4', r: '3' },
    ]);
    await assert.rejects(engine.execute(
      'SELECT row_number() OVER (ORDER BY n) AS r FROM t HAVING r>1',
    ), /Window functions/);
  });
});

test('ungrouped HAVING and QUALIFY agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withEngine(async (engine) => {
    for (const sql of ungroupedQueries) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '2', '--multiquery', '--query', `${setup} ${sql} FORMAT JSONEachRow`,
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, `${sql}\n${reference.stderr}`);
      const rows = reference.stdout.trim() ? reference.stdout.trim().split('\n').map(JSON.parse) : [];
      assert.deepEqual((await engine.execute(sql)).rows, rows, sql);
    }
  });
});
