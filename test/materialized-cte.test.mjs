import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-materialized-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const setting = (enabled) => ` SETTINGS enable_materialized_cte=${enabled}`;
const randomCte = 'WITH m AS MATERIALIZED (SELECT rand64() AS r) ';

test('materialized CTEs share results when enabled', async () => {
  await withEngine(async (engine) => {
    const query = randomCte + 'SELECT a.r=b.r AS same FROM m AS a CROSS JOIN m AS b';
    assert.deepEqual((await engine.execute(query)).rows, [{ same: 0 }]);
    assert.deepEqual((await engine.execute(query + setting(1))).rows, [{ same: 1 }]);
    assert.deepEqual((await engine.execute(
      randomCte + 'SELECT a.r=b.r AS same FROM (SELECT r FROM m) AS a CROSS JOIN (SELECT r FROM m) AS b' + setting(1),
    )).rows, [{ same: 1 }]);
    assert.deepEqual((await engine.execute(
      'WITH u AS (WITH m AS MATERIALIZED (SELECT rand64() AS r) SELECT r FROM m) ' +
      'SELECT a.r=b.r AS same FROM u AS a CROSS JOIN u AS b' + setting(1),
    )).rows, [{ same: 1 }]);
    assert.deepEqual((await engine.execute(
      randomCte + 'SELECT uniqExact(r) AS count FROM (SELECT r FROM m UNION ALL SELECT r FROM m)' + setting(1),
    )).rows, [{ count: 1n }]);
    const results = await Promise.all(Array.from({ length: 5 }, () => engine.execute(query + setting(1))));
    assert.ok(results.every((result) => result.rows[0].same === 1));
  });
});

test('materialized CTEs respect scalar query blocks and reference-site scopes', async () => {
  await withEngine(async (engine) => {
    for (const enabled of [0, 1]) {
      assert.deepEqual((await engine.execute(
        randomCte + 'SELECT (SELECT r FROM m)=(SELECT r FROM m) AS same' + setting(enabled),
      )).rows, [{ same: 1 }]);
      assert.deepEqual((await engine.execute(
        randomCte + 'SELECT (SELECT r FROM m)=(SELECT r+0 FROM m) AS same' + setting(enabled),
      )).rows, [{ same: 0 }]);
      assert.deepEqual((await engine.execute(
        randomCte + 'SELECT r=(SELECT r FROM m) AS same FROM m' + setting(enabled),
      )).rows, [{ same: 0 }]);
      assert.deepEqual((await engine.execute(
        'WITH b AS (SELECT 1 AS n), m AS MATERIALIZED (SELECT n FROM b) ' +
        'SELECT (SELECT n FROM m) AS x,(WITH b AS (SELECT 2 AS n) SELECT n FROM m) AS y' + setting(enabled),
      )).rows, [{ x: 1, y: 2 }]);
    }
    const shadow = 'WITH b AS (SELECT 1 AS n), m AS MATERIALIZED (SELECT n FROM b) ' +
      'SELECT a.n AS x,z.n AS y FROM m AS a CROSS JOIN (WITH b AS (SELECT 2 AS n) SELECT n FROM m) AS z';
    assert.deepEqual((await engine.execute(shadow + setting(0))).rows, [{ x: 1, y: 2 }]);
    assert.deepEqual((await engine.execute(shadow + setting(1))).rows, [{ x: 2, y: 2 }]);
    assert.deepEqual((await engine.execute(
      'WITH b AS (SELECT 1 AS n), m AS MATERIALIZED (SELECT n FROM b) ' +
      'SELECT z.n AS x,a.n AS y FROM (WITH b AS (SELECT 2 AS n) SELECT n FROM m) AS z CROSS JOIN m AS a' + setting(1),
    )).rows, [{ x: 1, y: 1 }]);
    const chained = 'WITH b AS (SELECT 1 AS n), m AS MATERIALIZED (SELECT n FROM b), ' +
      'p AS MATERIALIZED (SELECT n FROM m) ';
    assert.deepEqual((await engine.execute(chained +
      'SELECT a.n AS x,z.n AS y FROM p AS a CROSS JOIN (WITH b AS (SELECT 2 AS n) SELECT n FROM m) AS z' + setting(1),
    )).rows, [{ x: 2, y: 2 }]);
    assert.deepEqual((await engine.execute(chained +
      'SELECT z.n AS x,a.n AS y FROM (WITH b AS (SELECT 2 AS n) SELECT n FROM p) AS z CROSS JOIN m AS a' + setting(1),
    )).rows, [{ x: 1, y: 1 }]);
  });
});

test('materialized CTEs interact with recursive evaluation and limits', async () => {
  await withEngine(async (engine) => {
    const recursive = 'WITH RECURSIVE h AS MATERIALIZED (SELECT rand64() AS r), ' +
      't AS (SELECT 1 AS n,toUInt64(0) AS r UNION ALL SELECT n+1,h.r FROM t CROSS JOIN h WHERE n<4) ' +
      'SELECT uniqExact(r) AS count FROM t WHERE n>1';
    assert.deepEqual((await engine.execute(recursive + setting(1))).rows, [{ count: 1n }]);
    assert.deepEqual((await engine.execute(recursive + setting(0))).rows, [{ count: 3n }]);
    const infinite = 'WITH m AS MATERIALIZED (WITH RECURSIVE t AS ' +
      '(SELECT 1 AS n UNION ALL SELECT n+1 FROM t) SELECT n FROM t) SELECT n FROM m LIMIT 3';
    assert.deepEqual((await engine.execute(infinite + setting(1))).rows, [{ n: 1n }, { n: 2n }, { n: 3n }]);
    for (const enabled of [0, 1]) {
      await assert.rejects(engine.execute(
        'WITH RECURSIVE t AS MATERIALIZED (SELECT 1 AS n UNION ALL SELECT n+1 FROM t WHERE n<3) SELECT n FROM t' + setting(enabled),
      ), /MATERIALIZED is not supported for the recursive CTE 't'/);
    }
    const dependent = 'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM h WHERE n<3), ' +
      'h AS MATERIALIZED (SELECT n FROM t) SELECT n FROM t';
    assert.deepEqual((await engine.execute(dependent + setting(0))).rows, [{ n: 1n }, { n: 2n }, { n: 3n }]);
    await assert.rejects(engine.execute(dependent + setting(1)), /Materialized CTE 'h' cannot read recursive CTE 't'/);
    assert.deepEqual((await engine.execute(
      'WITH RECURSIVE t AS MATERIALIZED (SELECT 1 AS n UNION ALL SELECT n+1 FROM t WHERE n<3) SELECT 1 AS n' + setting(1),
    )).rows, [{ n: 1 }]);
  });
});

test('EXPLAIN shows shared materializations and inlines single references', async () => {
  await withEngine(async (engine) => {
    const query = 'WITH m AS MATERIALIZED (SELECT number AS n FROM numbers(3)) ' +
      'SELECT a.n,b.n FROM m AS a CROSS JOIN m AS b';
    const explain = async (sql) => (await engine.execute('EXPLAIN PLAN ' + sql)).rows.map((row) => row.explain).join('\n');
    const shared = await explain(query + setting(1));
    assert.match(shared, /MaterializingCTEs/);
    assert.match(shared, /MaterializingCTE \(Materializing CTE: m\)/);
    assert.equal((shared.match(/ReadFromMemoryStorage/g) ?? []).length, 2);
    assert.doesNotMatch(await explain(query + setting(0)), /MaterializingCTEs/);
    assert.doesNotMatch(await explain(
      'WITH m AS MATERIALIZED (SELECT number AS n FROM numbers(3)) SELECT n FROM m' + setting(1),
    ), /MaterializingCTEs/);
    const recursive = await explain(
      'WITH RECURSIVE h AS MATERIALIZED (SELECT 1 AS k), ' +
      't AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t CROSS JOIN h WHERE n<3) SELECT n FROM t' + setting(1),
    );
    assert.match(recursive, /MaterializingCTE \(Materializing CTE: h\)/);
    assert.match(recursive, /ReadFromRecursiveCTEStep/);
  });
});

test('EXPLAIN AST and SYNTAX preserve materialized CTE syntax', async () => {
  await withEngine(async (engine) => {
    const query = 'WITH m AS MATERIALIZED (SELECT 1 AS n) SELECT a.n,b.n FROM m AS a CROSS JOIN m AS b';
    const explain = async (prefix, sql) => (await engine.execute(prefix + sql)).rows.map((row) => row.explain).join('\n');
    assert.equal(await explain('EXPLAIN AST ', query), await explain('EXPLAIN AST ', query.replace('MATERIALIZED ', '')));
    assert.equal(await explain('EXPLAIN SYNTAX ', query),
      'WITH\n    m AS MATERIALIZED\n    (\n        SELECT 1 AS n\n        FROM system.one\n    )\n' +
      'SELECT\n    a.n,\n    b.n\nFROM m AS a\nCROSS JOIN m AS b');
    const nested = await explain('EXPLAIN SYNTAX ',
      "WITH m AS (SELECT 'x AS MATERIALIZED (' AS s), `p` AS MATERIALIZED (SELECT s FROM m) " +
      'SELECT (WITH m AS MATERIALIZED (SELECT 1 AS n) SELECT n FROM m) AS n FROM p');
    assert.equal((nested.match(/AS MATERIALIZED/g) ?? []).length, 3);
    assert.match(nested, /m AS\n/);
    assert.match(nested, /p AS MATERIALIZED\n/);
    assert.match(nested, /'x AS MATERIALIZED \('/);
    assert.doesNotMatch(await explain('EXPLAIN SYNTAX run_query_tree_passes=1 ', query), /AS MATERIALIZED/);
  });
});

test('materialized CTE results agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    const queries = [
      randomCte + 'SELECT a.r=b.r AS same FROM m AS a CROSS JOIN m AS b',
      randomCte + 'SELECT a.r=b.r AS same FROM (SELECT r FROM m) AS a CROSS JOIN m AS b',
      randomCte + 'SELECT (SELECT r FROM m)=(SELECT r FROM m) AS same',
      randomCte + 'SELECT (SELECT r FROM m)=(SELECT r+0 FROM m) AS same',
      randomCte + 'SELECT r=(SELECT r FROM m) AS same FROM m',
      'WITH m AS MATERIALIZED (SELECT rand64() AS r), p AS MATERIALIZED (SELECT r FROM m) ' +
        'SELECT a.r=b.r AS same FROM p AS a CROSS JOIN m AS b',
      'WITH u AS (WITH m AS MATERIALIZED (SELECT rand64() AS r) SELECT r FROM m) ' +
        'SELECT a.r=b.r AS same FROM u AS a CROSS JOIN u AS b',
      'WITH b AS (SELECT 1 AS n), m AS MATERIALIZED (SELECT n FROM b), p AS MATERIALIZED (SELECT n FROM m) ' +
        'SELECT a.n AS x,z.n AS y FROM p AS a CROSS JOIN (WITH b AS (SELECT 2 AS n) SELECT n FROM m) AS z',
      'WITH b AS (SELECT 1 AS n), m AS MATERIALIZED (SELECT n FROM b), p AS MATERIALIZED (SELECT n FROM m) ' +
        'SELECT z.n AS x,a.n AS y FROM (WITH b AS (SELECT 2 AS n) SELECT n FROM p) AS z CROSS JOIN m AS a',
      'WITH RECURSIVE h AS MATERIALIZED (SELECT rand64() AS r), ' +
        't AS (SELECT 1 AS n,toUInt64(0) AS r UNION ALL SELECT n+1,h.r FROM t CROSS JOIN h WHERE n<4) ' +
        'SELECT uniqExact(r) AS count FROM t WHERE n>1',
      'WITH m AS MATERIALIZED (SELECT number AS n FROM numbers(5)) ' +
        'SELECT sum(n) AS s FROM (SELECT n FROM m UNION ALL SELECT n FROM m)',
    ];
    for (const query of queries) for (const enabled of [0, 1]) {
      const sql = query + setting(enabled);
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--output_format_json_quote_64bit_integers', '0',
        '--query', sql + ' FORMAT JSONEachRow',
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const expected = reference.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
      const actual = (await engine.execute(sql)).rows;
      const normalized = JSON.parse(JSON.stringify(actual, (_key, value) => typeof value === 'bigint' ? Number(value) : value));
      assert.deepEqual(normalized, expected, sql);
    }
  });
});
