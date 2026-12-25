import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ClickHouseEngine, MergeTreeStore, createHttpServer, closeHttpServer,
  createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { queryNativeRemote } from '../dist/protocol/native-client.js';

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-explain-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await action(new ClickHouseEngine(store), store);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function explain(engine, sql) {
  const result = await engine.execute(sql);
  assert.deepEqual(result.columns, ['explain']);
  assert.deepEqual(result.columnTypes, ['String']);
  return result.rows.map((row) => row.explain).join('\n');
}

test('plans describe sources, filters, aggregates, sorting, and limits', async () => {
  await withEngine(async (engine) => {
    assert.equal(await explain(engine, 'EXPLAIN SELECT 1'), 'Output: 1\n\nReadFromSystemOne');
    const plan = await explain(engine, 'EXPLAIN PLAN SELECT number FROM numbers(10) WHERE number>2 ORDER BY number DESC LIMIT 3');
    for (const part of ['Output: number', 'Limit 3', 'Sorting', 'number DESC', 'Filter column: number > 2', 'ReadFromSystemNumbers']) {
      assert.ok(plan.includes(part), part + '\n' + plan);
    }
    const aggregation = await explain(engine, 'EXPLAIN SELECT number%2 AS k,count() AS n FROM numbers(5) GROUP BY k');
    assert.match(aggregation, /Aggregating/);
    assert.match(aggregation, /Aggregates: count\(\)/);
    const join = await explain(engine, 'EXPLAIN SELECT a.number FROM numbers(3) a JOIN numbers(2) b ON a.number=b.number');
    assert.match(join, /Join conditions: a.number = b.number/);
    assert.equal((join.match(/ReadFromSystemNumbers/g) ?? []).length, 2);
    const set = await explain(engine, 'EXPLAIN SELECT 1 UNION ALL SELECT 2');
    assert.match(set, /Union/);
    const ties = await explain(engine, 'EXPLAIN PLAN SELECT number%3 AS k FROM numbers(8) ORDER BY k LIMIT 2 WITH TIES');
    assert.match(ties, /Limit \(LIMIT WITH TIES\)/);
    assert.match(ties, /WITH TIES/);
    const limitByAll = await explain(engine, 'EXPLAIN PLAN SELECT number%3 AS k FROM numbers(8) ORDER BY k LIMIT 2 BY ALL');
    assert.match(limitByAll, /LimitBy/);
    assert.match(limitByAll, /Columns: number % 3/);
    const positions = await explain(engine, 'EXPLAIN PLAN SELECT number%3 AS k,number%2 AS v FROM numbers(8) ORDER BY 2,1 LIMIT 1 BY 2');
    assert.match(positions, /Sort description: number % 2 ASC, number % 3 ASC/);
    assert.match(positions, /Columns: number % 2/);
    const all = await explain(engine, 'EXPLAIN PLAN SELECT number%3 AS k,number%2 AS v FROM numbers(8) ORDER BY ALL DESC');
    assert.match(all, /Sort description: number % 3 DESC, number % 2 DESC/);
    const grouping = await explain(engine, 'EXPLAIN PLAN SELECT number%3 AS k,count() AS n FROM numbers(8) GROUP BY 1');
    assert.match(grouping, /Keys: number % 3/);
  });
});

test('plan and pipeline options produce structured output', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT number FROM numbers(10) WHERE number>2';
    const json = await explain(engine, 'EXPLAIN PLAN json=1,header=1 ' + query);
    const plan = JSON.parse(json)[0].Plan;
    assert.equal(plan['Node Type'], 'Filter');
    assert.equal(plan.Plans[0]['Node Type'], 'ReadFromSystemNumbers');
    assert.deepEqual(plan.Plans[0].Header, [{ Name: 'number', Type: 'UInt64' }]);
    const plain = await explain(engine, 'EXPLAIN PLAN description=0 ' + query);
    assert.match(plain, /Filter column/);
    assert.doesNotMatch(plain, /Change column names/);
    const pipeline = await explain(engine, 'EXPLAIN PIPELINE header=1,compact=0 ' + query + ' LIMIT 2');
    for (const part of ['ExpressionTransform', 'Limit', 'FilterTransform', 'NumbersRange', 'Header: number UInt64']) {
      assert.ok(pipeline.includes(part), part + '\n' + pipeline);
    }
    const graph = await explain(engine, 'EXPLAIN PIPELINE graph=1 ' + query);
    assert.match(graph, /^digraph\n\{/);
    assert.match(graph, / -> /);
    const formatted = await engine.execute('EXPLAIN SELECT 1 FORMAT JSONEachRow');
    assert.equal(formatted.format, 'JSONEachRow');
    await assert.rejects(engine.execute('EXPLAIN PLAN unknown=1 SELECT 1'), /Unknown EXPLAIN/);
    await assert.rejects(engine.execute('EXPLAIN PIPELINE graph=2 SELECT 1'), /must be 0 or 1/);
    assert.match(await explain(engine, 'EXPLAIN AST SELECT 1'), /^SelectWithUnionQuery/);
  });
});

test('planning reads metadata without executing queries or scanning stored data', async () => {
  await withEngine(async (engine, store) => {
    await engine.execute('CREATE TABLE t (id UInt64, value String, INDEX ix id TYPE minmax GRANULARITY 2) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO t SELECT number,toString(number) FROM numbers(5)');
    await engine.execute('CREATE VIEW v AS SELECT number FROM numbers(5)');
    store.scanBlocks = async function* () { throw new Error('Unexpected scan'); };
    store.getVisibleRowCount = async () => { throw new Error('Unexpected count'); };
    engine.select = async () => { throw new Error('Unexpected query execution'); };
    const table = await explain(engine, 'EXPLAIN PLAN indexes=1 SELECT id FROM t WHERE id>2');
    assert.match(table, /ReadFromMergeTree/);
    assert.match(table, /PrimaryKey \(id\)/);
    const indexes = JSON.parse(await explain(engine, 'EXPLAIN PLAN json=1,indexes=1 SELECT id FROM t WHERE id>2'))[0].Plan.Plans[0].Indexes;
    assert.deepEqual(indexes, [
      { Type: 'PrimaryKey', Keys: ['id'], Condition: 'id > 2' },
      { Type: 'Skip', Name: 'ix', Description: 'minmax GRANULARITY 2', Condition: 'id > 2' },
    ]);
    assert.match(await explain(engine, 'EXPLAIN SELECT count() FROM t'), /Optimized trivial count/);
    assert.match(await explain(engine, 'EXPLAIN SELECT count() FROM t SETTINGS optimize_trivial_count_query=0'), /ReadFromMergeTree/);
    assert.match(await explain(engine, 'EXPLAIN SELECT * FROM v'), /ReadFromSystemNumbers/);
    assert.match(await explain(engine, 'EXPLAIN SELECT number FROM numbers() ORDER BY number'), /Sorting/);
    assert.match(await explain(engine, 'EXPLAIN SELECT (SELECT number FROM numbers() ORDER BY number)'), /ReadFromSystemOne/);
    assert.match(await explain(engine, 'EXPLAIN WITH q AS (SELECT 1 AS x) SELECT * FROM q'), /ReadFromSystemOne/);
    await assert.rejects(engine.execute('EXPLAIN SELECT * FROM missing'), /does not exist/);
  });
});

test('EXPLAIN uses the same SELECT privileges as the query', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE secret (id UInt8) ENGINE=Memory');
    await engine.execute('CREATE USER reader IDENTIFIED BY \'password\'');
    await assert.rejects(engine.execute('EXPLAIN SELECT * FROM secret', { currentUser: 'reader' }), /SELECT/);
    await engine.execute('GRANT SELECT ON default.secret TO reader');
    assert.match((await engine.execute('EXPLAIN SELECT * FROM secret', { currentUser: 'reader' })).rows
      .map((row) => row.explain).join('\n'), /ReadFromMemoryStorage/);
  });
});

test('plans resolve values, aliases, and set operation types', async () => {
  await withEngine(async (engine) => {
    const values = await explain(engine, "EXPLAIN PLAN header=1 SELECT * FROM values('id UInt64, name String',(1,'a'),(2,'b'))");
    assert.match(values, /Output: id, name/);
    assert.match(values, /ReadFromStorage \(Values\)/);
    assert.match(values, /Header: id UInt64, name String/);
    const derived = await explain(engine, "EXPLAIN SELECT * FROM (VALUES (1,'a'),(2,'b')) AS v(id,name)");
    assert.match(derived, /Output: id, name/);
    assert.match(derived, /ReadFromStorage \(Values\)/);
    assert.match(await explain(engine, 'EXPLAIN WITH 3 AS n SELECT number FROM numbers(n)'), /ReadFromSystemNumbers/);
    assert.match(await explain(engine, 'EXPLAIN WITH a AS (SELECT 1 AS n), b AS (SELECT n FROM a) SELECT * FROM b'), /Output: n/);
    assert.match(await explain(engine, 'EXPLAIN SELECT x FROM numbers(3) ARRAY JOIN [1,2] AS x'), /ArrayJoin/);
    assert.match(await explain(engine, 'EXPLAIN SELECT arrayJoin([1,2]) AS n FROM numbers(1)'), /ArrayJoin/);
    const union = await explain(engine, 'EXPLAIN PLAN header=1 SELECT toUInt8(1) AS n UNION ALL SELECT toUInt16(2)');
    assert.match(union, /Header: n UInt16/);
    assert.match(await explain(engine, "EXPLAIN SELECT 1 UNION SELECT 2 SETTINGS union_default_mode='ALL'"), /Union \(ALL\)/);
    await assert.rejects(engine.execute('EXPLAIN SELECT number FROM numbers(-1)'), /not representable as UInt64/);
    await assert.rejects(engine.execute('EXPLAIN SELECT number FROM numbers(number)'), /constant arguments/);
    await assert.rejects(engine.execute('EXPLAIN SELECT missing FROM numbers(1)'), /Unknown column missing/);
    await assert.rejects(engine.execute('EXPLAIN SELECT number FROM numbers(1) WHERE missing > 0'), /Unknown column missing/);
    await assert.rejects(engine.execute('EXPLAIN SELECT 1 UNION SELECT 2'), /Expected ALL or DISTINCT/);
    await assert.rejects(engine.execute('EXPLAIN SELECT 1 UNION ALL SELECT 2,3'), /same number of columns/);
  });
});

test('HTTP and Native return the same plan rows as the engine', { timeout: 30_000 }, async () => {
  await withEngine(async (engine) => {
    const http = createHttpServer(engine);
    const native = createNativeTcpServer(engine);
    const listen = async (server) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return server.address().port;
    };
    try {
      const httpPort = await listen(http);
      const nativePort = await listen(native);
      const sql = 'EXPLAIN SELECT number FROM numbers(5) WHERE number > 2 LIMIT 1';
      const expected = (await engine.execute(sql)).rows;
      const response = await fetch('http://127.0.0.1:' + httpPort + '/', {
        method: 'POST', body: sql + ' FORMAT JSONEachRow',
      });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.text()).trim().split('\n').map(JSON.parse), expected);
      const remote = { host: '127.0.0.1', port: nativePort, user: 'default', password: '', secure: false, compression: false };
      assert.deepEqual((await queryNativeRemote(remote, sql)).rows, expected);
    } finally {
      await Promise.all([closeHttpServer(http), closeNativeTcpServer(native)]);
    }
  });
});

test('basic plan output agrees with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = [
    'EXPLAIN SELECT 1',
    'EXPLAIN SELECT number FROM numbers(3)',
    'EXPLAIN SELECT number FROM numbers(3) WHERE number>1',
    'EXPLAIN SELECT count() AS n FROM numbers(3)',
    'EXPLAIN PIPELINE SELECT number FROM numbers(3)',
  ];
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--format', 'JSONEachRow', '--multiquery', '--query', queries.join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map(JSON.parse);
  await withEngine(async (engine) => {
    const actual = [];
    for (const query of queries) actual.push(...(await engine.execute(query)).rows);
    assert.deepEqual(actual, expected);
  });
});
