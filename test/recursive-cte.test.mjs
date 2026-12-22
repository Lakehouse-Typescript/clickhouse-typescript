import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-recursive-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const sequence = 'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t WHERE n<4) ';
const graph = "WITH RECURSIVE paths AS (SELECT toUInt64(1) AS node,[toUInt64(1)] AS path " +
  "UNION ALL SELECT e.dst,arrayPushBack(p.path,e.dst) FROM paths AS p " +
  "INNER JOIN values('src UInt64, dst UInt64',(1,2),(1,3),(2,4),(3,4),(4,1)) AS e ON p.node=e.src " +
  'WHERE NOT has(p.path,e.dst)) SELECT node,path FROM paths ORDER BY path';

test('recursive CTEs iterate over each preceding batch and preserve column types', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(sequence + 'SELECT n,toTypeName(n) AS type FROM t ORDER BY n')).rows,
      [1n, 2n, 3n, 4n].map((n) => ({ n, type: 'UInt64' })));
    const branch = 'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t WHERE n<3 ' +
      'UNION ALL SELECT n+2 FROM t WHERE n<2) SELECT n FROM t ORDER BY n';
    assert.deepEqual((await engine.execute(branch)).rows, [1n, 2n, 3n, 3n].map((n) => ({ n })));
    assert.deepEqual((await engine.execute(graph)).rows, [
      { node: 1n, path: [1n] }, { node: 2n, path: [1n, 2n] }, { node: 4n, path: [1n, 2n, 4n] },
      { node: 3n, path: [1n, 3n] }, { node: 4n, path: [1n, 3n, 4n] },
    ]);
    assert.deepEqual((await engine.execute(
      sequence + 'SELECT a.n AS a,b.n AS b FROM t AS a JOIN t AS b ON a.n=b.n ORDER BY a.n',
    )).rows, [1n, 2n, 3n, 4n].map((n) => ({ a: n, b: n })));
    assert.deepEqual((await engine.execute(
      'WITH RECURSIVE t AS (SELECT 1 AS n WHERE 0 UNION ALL SELECT n+1 FROM t WHERE n<4) SELECT * FROM t',
    )).rows, []);
  });
});

test('recursive type inference follows the configured number of widening steps', async () => {
  await withEngine(async (engine) => {
    const query = 'WITH RECURSIVE t AS (SELECT toUInt8(1) AS n UNION ALL SELECT n+1 FROM t WHERE n<3) ' +
      'SELECT n,toTypeName(n) AS type FROM t';
    for (const [steps, type] of [[0, 'UInt8'], [1, 'UInt16'], [2, 'UInt32'], [3, 'UInt64'], [10, 'UInt64']]) {
      const result = await engine.execute(query + ' SETTINGS recursive_cte_max_steps_in_type_inference=' + steps);
      assert.deepEqual(result.rows, [1, 2, 3].map((n) => ({
        n: type === 'UInt64' ? BigInt(n) : n, type,
      })), String(steps));
    }
    assert.deepEqual((await engine.execute(
      'WITH RECURSIVE t AS (SELECT toUInt8(1) AS n UNION ALL SELECT toUInt8(n+1) FROM t WHERE n<3) ' +
      'SELECT toTypeName(n) AS type FROM t',
    )).rows, Array.from({ length: 3 }, () => ({ type: 'UInt8' })));
    assert.deepEqual((await engine.execute(
      'WITH RECURSIVE t AS (SELECT [toUInt8(1)] AS v,0 AS i UNION ALL ' +
      'SELECT toString(v),i+1 FROM t WHERE i<2) SELECT v FROM t ORDER BY i ' +
      'SETTINGS recursive_cte_max_steps_in_type_inference=0',
    )).rows, [{ v: [1] }, { v: [1] }, { v: [1] }]);
    assert.deepEqual((await engine.execute("SELECT CAST('[1,2]' AS Array(UInt8)) AS a")).rows, [{ a: [1, 2] }]);
    await assert.rejects(engine.execute(
      'WITH RECURSIVE t AS (SELECT 1 AS n,0 AS i UNION ALL SELECT CAST(NULL AS Nullable(UInt8)),i+1 ' +
      'FROM t WHERE i<2) SELECT n FROM t SETTINGS recursive_cte_max_steps_in_type_inference=0',
    ), /Cannot convert NULL/);
  });
});

test('recursive reads respect limits, offsets, filters and depth settings', async () => {
  await withEngine(async (engine) => {
    const infinite = 'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t) ';
    assert.deepEqual((await engine.execute(infinite + 'SELECT n FROM t LIMIT 3')).rows,
      [1n, 2n, 3n].map((n) => ({ n })));
    assert.deepEqual((await engine.execute(infinite + 'SELECT n AS x FROM t WHERE x>2 LIMIT 2 OFFSET 1')).rows,
      [{ x: 4n }, { x: 5n }]);
    assert.deepEqual((await engine.execute(infinite + 'SELECT n FROM t LIMIT 0 OFFSET 100')).rows, []);
    assert.deepEqual((await engine.execute(
      infinite + 'SELECT n*2 AS x FROM t WHERE n IN (2,4) LIMIT 2',
    )).rows, [{ x: 4n }, { x: 8n }]);
    assert.deepEqual((await engine.execute(
      infinite + 'SELECT count() AS c FROM t ORDER BY c LIMIT 0',
    )).rows, []);
    assert.deepEqual((await engine.execute(
      'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t), ' +
      'u AS (SELECT n FROM t WHERE n>2) SELECT n FROM u LIMIT 2',
    )).rows, [{ n: 3n }, { n: 4n }]);
    assert.deepEqual((await engine.execute(
      infinite + 'SELECT n FROM (SELECT n FROM t) LIMIT 3',
    )).rows, [{ n: 1n }, { n: 2n }, { n: 3n }]);
    assert.deepEqual((await engine.execute(
      'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t), ' +
      'u AS (SELECT n*2 AS x FROM t WHERE n>1), v AS (SELECT x+1 AS y FROM u) ' +
      'SELECT y FROM v WHERE y>6 LIMIT 2',
    )).rows, [{ y: 7n }, { y: 9n }]);
    assert.deepEqual((await engine.execute(
      infinite + 'SELECT n FROM (SELECT n*2 AS x,n FROM t) AS s WHERE x>4 LIMIT 2',
    )).rows, [{ n: 3n }, { n: 4n }]);
    await assert.rejects(engine.execute(sequence + 'SELECT n FROM t SETTINGS max_recursive_cte_evaluation_depth=2'),
      /Maximum recursive CTE evaluation depth \(2\) exceeded/);
    assert.deepEqual((await engine.execute(
      infinite + 'SELECT n FROM t LIMIT 2 SETTINGS max_recursive_cte_evaluation_depth=3',
    )).rows, [{ n: 1n }, { n: 2n }]);
    await assert.rejects(engine.execute(sequence + 'SELECT n FROM t SETTINGS max_recursive_cte_evaluation_depth=-1'));
  });
});

test('CTEs resolve forward references and recursion through another CTE', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(
      'WITH a AS (SELECT n FROM b), b AS (SELECT 7 AS n) SELECT n FROM a',
    )).rows, [{ n: 7 }]);
    assert.deepEqual((await engine.execute(
      'WITH a AS (SELECT n FROM b), b AS (SELECT 7 AS n) ' +
      'SELECT (WITH b AS (SELECT 8 AS n) SELECT n FROM a) AS n',
    )).rows, [{ n: 8 }]);
    const indirect = 'WITH RECURSIVE a AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM b WHERE n<3), ' +
      'b AS (SELECT n FROM a) SELECT n FROM ';
    assert.deepEqual((await engine.execute(indirect + 'a ORDER BY n')).rows,
      [1n, 2n, 3n].map((n) => ({ n })));
    const plan = await engine.execute('EXPLAIN PLAN header=1 ' + indirect + 'a');
    assert.match(plan.rows.map((row) => row.explain).join('\n'), /ReadFromRecursiveCTEStep/);
    await assert.rejects(engine.execute(indirect + 'b'), /does not exist/);
    await assert.rejects(engine.execute(
      'WITH a AS (SELECT n FROM b), b AS (SELECT n FROM a) SELECT n FROM a',
    ), /does not exist|Cyclic CTE reference/);
  });
});

test('recursive CTEs retain scope and reject unsupported set operations', async () => {
  await withEngine(async (engine) => {
    const query = 'WITH RECURSIVE a AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM a WHERE n<3), ' +
      'b AS (SELECT n*2 AS n FROM a) SELECT n FROM b ORDER BY n';
    assert.deepEqual((await engine.execute(query)).rows, [2n, 4n, 6n].map((n) => ({ n })));
    assert.deepEqual((await engine.execute(
      'WITH RECURSIVE a AS (SELECT 2 AS n) SELECT n FROM a',
    )).rows, [{ n: 2 }]);
    assert.deepEqual((await engine.execute(
      'WITH RECURSIVE t AS (SELECT 1 AS n UNION SELECT n+1 FROM t WHERE n<3) ' +
      "SELECT n FROM t SETTINGS union_default_mode='ALL'",
    )).rows, [1n, 2n, 3n].map((n) => ({ n })));
    for (const operation of ['UNION DISTINCT', 'EXCEPT ALL', 'INTERSECT ALL']) {
      await assert.rejects(engine.execute(
        'WITH RECURSIVE t AS (SELECT 1 AS n ' + operation + ' SELECT n+1 FROM t WHERE n<3) SELECT * FROM t',
      ), /only UNION ALL/);
    }
    await assert.rejects(engine.execute(
      'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n,n FROM t WHERE n<3) SELECT * FROM t',
    ), /same number of columns/);
    await assert.rejects(engine.execute(
      'WITH t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t WHERE n<3) SELECT * FROM t',
    ), /does not exist/);
  });
});

test('EXPLAIN resolves recursive columns without executing the recursion', async () => {
  await withEngine(async (engine) => {
    const query = 'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t) SELECT n FROM t ' +
      'SETTINGS max_recursive_cte_evaluation_depth=0';
    const plan = await engine.execute('EXPLAIN PLAN header=1 ' + query);
    const text = plan.rows.map((row) => row.explain).join('\n');
    assert.match(text, /ReadFromRecursiveCTEStep/);
    assert.match(text, /UInt64/);
    const pipeline = await engine.execute('EXPLAIN PIPELINE ' + query);
    assert.match(pipeline.rows.map((row) => row.explain).join('\n'), /RecursiveCTESource/);
  });
});

test('recursive CTEs work in views and keep qualified table names distinct', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (n UInt64) ENGINE=Memory');
    await engine.execute('INSERT INTO t VALUES (9)');
    assert.deepEqual((await engine.execute(sequence + 'SELECT n FROM default.t')).rows, [{ n: 9n }]);
    assert.deepEqual((await engine.execute(sequence + 'SELECT n FROM t AS a(x) ORDER BY n')).rows,
      [1n, 2n, 3n, 4n].map((n) => ({ n })));
    await engine.execute('CREATE VIEW recursive_view AS ' + sequence + 'SELECT n FROM t');
    assert.deepEqual((await engine.execute('SELECT n FROM recursive_view ORDER BY n')).rows,
      [1n, 2n, 3n, 4n].map((n) => ({ n })));
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      engine.execute('WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t WHERE n<' +
        (index + 1) + ') SELECT count() AS c FROM t')));
    assert.deepEqual(results.map((result) => result.rows[0].c), [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]);
  });
});

test('recursive CTE results agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    const queries = [
      sequence + 'SELECT n,toTypeName(n) AS type FROM t ORDER BY n',
      graph,
      'WITH RECURSIVE t AS (SELECT [1] AS path,1 AS n UNION ALL ' +
        'SELECT arrayPushBack(path,n+1),n+1 FROM t WHERE n<4) ' +
        'SELECT path,n,toTypeName(path) AS type FROM t ORDER BY n',
      'WITH RECURSIVE t AS (SELECT toInt8(-2) AS n UNION ALL SELECT n+1 FROM t WHERE n<1) ' +
        'SELECT n,toTypeName(n) AS type FROM t ORDER BY n',
      'WITH RECURSIVE t AS (SELECT toUInt8(1) AS n UNION ALL SELECT n+1 FROM t WHERE n<3) ' +
        'SELECT n,toTypeName(n) AS type FROM t SETTINGS recursive_cte_max_steps_in_type_inference=1',
      'WITH RECURSIVE t AS (SELECT [toUInt8(1)] AS v,0 AS i UNION ALL SELECT toString(v),i+1 FROM t WHERE i<2) ' +
        'SELECT v,toTypeName(v) AS type FROM t ORDER BY i SETTINGS recursive_cte_max_steps_in_type_inference=0',
      'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM (SELECT n FROM t) WHERE n<3) ' +
        'SELECT n FROM t ORDER BY n',
      'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t WHERE n<3 AND n IN t) ' +
        'SELECT n FROM t ORDER BY n',
      'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t) ' +
        'SELECT n AS x FROM t WHERE x>2 LIMIT 2 OFFSET 1',
      'WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM t), ' +
        'u AS (SELECT n*2 AS x FROM t WHERE n>1), v AS (SELECT x+1 AS y FROM u) ' +
        'SELECT y FROM v WHERE y>6 LIMIT 2',
      'WITH a AS (SELECT n FROM b), b AS (SELECT 7 AS n) SELECT n FROM a',
      'WITH a AS (SELECT n FROM b), b AS (SELECT 7 AS n) ' +
        'SELECT (WITH b AS (SELECT 8 AS n) SELECT n FROM a) AS n',
      'WITH RECURSIVE a AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM b WHERE n<3), ' +
        'b AS (SELECT n FROM a) SELECT n FROM a ORDER BY n',
    ];
    for (const query of queries) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--output_format_json_quote_64bit_integers', '0',
        '--query', query + ' FORMAT JSONEachRow',
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const expected = reference.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
      const actual = (await engine.execute(query)).rows;
      const json = JSON.stringify(actual, (_key, value) => typeof value === 'bigint' ? Number(value) : value);
      assert.deepEqual(JSON.parse(json), expected, query);
    }
  });
});
