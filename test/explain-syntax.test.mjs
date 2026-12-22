import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-syntax-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store), store);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function explain(engine, sql, options) {
  const result = await engine.execute('EXPLAIN SYNTAX ' + sql, options);
  assert.deepEqual(result.columns, ['explain']);
  assert.deepEqual(result.columnTypes, ['String']);
  return result.rows.map((row) => row.explain);
}

test('syntax output formats expressions, sources, and nested queries', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual(await explain(engine, 'SELECT 1+2 AS x, 3'), [
      'SELECT\n    plus(1, 2) AS x,\n    3\nFROM system.one',
    ]);
    assert.deepEqual(await explain(engine, 'SELECT x FROM t WHERE x IN (1,2)'), [
      'SELECT x\nFROM t\nWHERE in(x, (1, 2))',
    ]);
    assert.deepEqual(await explain(engine, 'SELECT * FROM (SELECT 1 AS x) AS s'), [
      'SELECT *\nFROM\n(\n    SELECT 1 AS x\n    FROM system.one\n) AS s',
    ]);
    assert.deepEqual(await explain(engine, 'SELECT sum(x+1) OVER (ORDER BY x ROWS 2 PRECEDING) FROM t'), [
      'SELECT sum(plus(x, 1)) OVER (ORDER BY x ASC ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)\nFROM t',
    ]);
    assert.deepEqual(await explain(engine, 'SELECT * FROM missing'), ['SELECT *\nFROM missing']);
    assert.deepEqual(await explain(engine, 'SELECT noSuchFunction(1)'), ['SELECT noSuchFunction(1)\nFROM system.one']);
    await explain(engine, 'CREATE TABLE untouched (x UInt8) ENGINE=Memory');
    await assert.rejects(engine.execute('SELECT * FROM untouched'), /does not exist/);
    await explain(engine, 'INSERT INTO untouched VALUES (1)');
  });
});

test('syntax output settings control rows and formatting', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual(await explain(engine, 'oneline=1 SELECT 1,2+3'), [
      'SELECT 1, plus(2, 3) FROM system.one',
    ]);
    assert.deepEqual(await explain(engine, 'single_record=0 SELECT 1,2+3'), [
      'SELECT', '    1,', '    plus(2, 3)', 'FROM system.one',
    ]);
    assert.deepEqual(await explain(engine, 'SELECT 1 SETTINGS explain_syntax_single_record=0'), [
      'SELECT 1', 'FROM system.one', 'SETTINGS explain_syntax_single_record = 0',
    ]);
    assert.deepEqual(await explain(engine, 'single_record=1 SELECT 1', {
      querySettings: [{ name: 'explain_syntax_single_record', value: '0', important: true }],
    }), ['SELECT 1\nFROM system.one']);
    assert.deepEqual(await explain(engine, 'SELECT 1', {
      querySettings: [{ name: 'explain_syntax_single_record', value: '0', important: true }],
    }), ['SELECT 1', 'FROM system.one']);
    assert.deepEqual(await explain(engine, 'run_query_tree_passes=1,query_tree_passes=0 SELECT 1'), [
      'SELECT 1\nFROM system.one',
    ]);
    for (const setting of ['oneline=2', 'oneline=true', 'unknown=1', 'ONELINE=1', 'oneline=1 single_record=0', 'oneline=1,']) {
      await assert.rejects(explain(engine, setting + ' SELECT 1'));
    }
    await assert.rejects(explain(engine, 'run_query_tree_passes=1,query_tree_passes=99999 SELECT 1'), /47 passes/);
    await assert.rejects(explain(engine, 'SELECT 1 UNION SELECT 2'), /ALL or DISTINCT/);
    assert.match((await explain(engine, "SELECT 1 UNION SELECT 2 SETTINGS union_default_mode='DISTINCT'"))[0], /UNION DISTINCT/);
    await assert.rejects(explain(engine, 'SELECT 1; SELECT 2'));
  });
});

test('syntax parameters are typed and secrets are masked', async () => {
  await withEngine(async (engine) => {
    const [output] = await explain(engine, "SELECT {n:UInt64}, {s:String}, remote('host','db.t','user',{p:String})", {
      queryParameters: { n: '42', s: 'hello', p: 'password' },
    });
    assert.match(output, /_CAST\(42, 'UInt64'\)/);
    assert.match(output, /'hello'/);
    assert.match(output, /'\[HIDDEN\]'/);
    assert.doesNotMatch(output, /password/);
    await assert.rejects(explain(engine, 'SELECT {missing:UInt64}'), /not set/);
    await assert.rejects(explain(engine, 'SELECT {n:UInt8}', { queryParameters: { n: '999' } }));
  });
});

test('syntax preserves the representation of typed parameters', async () => {
  await withEngine(async (engine) => {
    const [output] = await explain(engine,
      'SELECT {f:Float32}, {d:Decimal(9,2)}, {t:DateTime64(3)}, {ip:IPv4}, {s:FixedString(4)}, ' +
      '{pair:Tuple(UInt8, String)}, {map:Map(String, UInt8)}', {
        queryParameters: {
          f: '-0', d: '123.45', t: '2024-01-02 03:04:05.123', ip: '127.0.0.1',
          s: 'abc', pair: "(1,'a')", map: "{'a':1}",
        },
      });
    assert.equal(output, [
      'SELECT',
      "    _CAST(-0., 'Float32'),",
      "    _CAST(_CAST('123.45', 'Decimal(9, 2)'), 'Decimal(9,2)'),",
      "    _CAST(_CAST('1704161045.123', 'Decimal(18, 3)'), 'DateTime64(3)'),",
      "    _CAST('127.0.0.1', 'IPv4'),",
      "    _CAST('abc\\0', 'FixedString(4)'),",
      "    _CAST((1, 'a'), 'Tuple(UInt8, String)'),",
      "    _CAST([('a', 1)], 'Map(String, UInt8)')",
      'FROM system.one',
    ].join('\n'));
  });
});

test('syntax formats table definitions without creating tables', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual(await explain(engine,
      'CREATE TABLE t (x UInt8 DEFAULT 1+2, y UInt8 MATERIALIZED x+1, ' +
      'INDEX ix x TYPE minmax GRANULARITY 1) ENGINE=MergeTree PARTITION BY tuple() ' +
      'ORDER BY (x,y) SETTINGS index_granularity=8192, storage_policy=\'default\''), [
      'CREATE TABLE t\n(\n    `x` UInt8 DEFAULT plus(1, 2),\n' +
      '    `y` UInt8 MATERIALIZED plus(x, 1),\n    INDEX ix x TYPE minmax GRANULARITY 1\n)\n' +
      "ENGINE = MergeTree\nPARTITION BY tuple()\nORDER BY tuple(x, y)\n" +
      "SETTINGS index_granularity = 8192, storage_policy = 'default'",
    ]);
    assert.deepEqual(await explain(engine, 'CREATE TABLE t AS SELECT number+1 AS n FROM numbers(3)'), [
      'CREATE TABLE t\nAS SELECT plus(number, 1) AS n\nFROM numbers(3)',
    ]);
    await assert.rejects(engine.execute('SELECT * FROM t'), /does not exist/);
    for (const sql of ['CREATE VIEW v AS SELECT 1', 'DROP TABLE t', 'ALTER TABLE t ADD COLUMN x UInt8']) {
      await assert.rejects(explain(engine, sql), /Unsupported/);
    }
  });
});

test('query-tree passes honor aggregate rewrite thresholds and settings', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT sum(number+1),count(),avg(number) FROM numbers(3)';
    assert.match((await explain(engine, 'run_query_tree_passes=1,query_tree_passes=10 ' + query))[0],
      /sum\(plus\(__table1\.number, 1\)\)/);
    assert.match((await explain(engine, 'run_query_tree_passes=1,query_tree_passes=11 ' + query))[0],
      /plus\(sum\(__table1\.number\), multiply\(1, count\(__table1\.number\)\)\)/);
    assert.match((await explain(engine, 'run_query_tree_passes=1,query_tree_passes=39 ' + query))[0],
      /tupleElement\(sumCount\(__table1\.number\), 1\)/);
    const disabled = (await explain(engine, 'run_query_tree_passes=1 ' + query +
      ' SETTINGS optimize_arithmetic_operations_in_aggregate_functions=0,optimize_syntax_fuse_functions=0'))[0];
    assert.match(disabled, /sum\(plus\(__table1\.number, 1\)\)/);
    assert.doesNotMatch(disabled, /sumCount/);
  });
});

test('query-tree passes resolve columns and aliases without reading rows', async () => {
  await withEngine(async (engine, store) => {
    await engine.execute('CREATE TABLE secret (id UInt64, value String) ENGINE=Memory');
    await engine.execute("CREATE USER reader IDENTIFIED BY 'password'");
    assert.deepEqual(await explain(engine, 'SELECT * FROM secret', { currentUser: 'reader' }), ['SELECT *\nFROM secret']);
    await assert.rejects(explain(engine, 'run_query_tree_passes=1 SELECT * FROM secret', { currentUser: 'reader' }), /SELECT/);
    await engine.execute('GRANT SELECT ON default.secret TO reader');
    store.scanBlocks = async function* () { throw new Error('Unexpected scan'); };
    engine.select = async () => { throw new Error('Unexpected execution'); };
    assert.deepEqual(await explain(engine, 'run_query_tree_passes=1 SELECT * FROM secret', { currentUser: 'reader' }), [
      'SELECT\n    __table1.id AS id,\n    __table1.value AS value\nFROM default.secret AS __table1',
    ]);
    assert.deepEqual(await explain(engine, 'run_query_tree_passes=1 SELECT number,number+1 AS n FROM numbers(3) WHERE n>1'), [
      'SELECT\n    __table1.number AS number,\n    plus(__table1.number, 1) AS n\nFROM numbers(3) AS __table1\nWHERE greater(plus(__table1.number, 1), 1)',
    ]);
    await assert.rejects(explain(engine, 'run_query_tree_passes=1 SELECT * FROM missing'), /does not exist/);
    await assert.rejects(explain(engine, 'run_query_tree_passes=1 SELECT noSuchFunction(1)'), /Unknown function/);
  });
});

const queries = [
  'SELECT 1', 'SELECT 1+2 AS x,3', 'SELECT NULL,true,false,-1,1.5,1e3',
  'SELECT [],[1,2],[1,-2],[1,2.5],[1,NULL],[x,2],(1,2),(1,x)',
  'SELECT NOT x,x AND y AND z,x BETWEEN 1 AND 3,x IS NULL',
  "SELECT x IN (1,2),x NOT IN (1,2),x LIKE 'a%',a[1],t.1",
  'WITH 2 AS n SELECT n*3 AS value', 'WITH q AS (SELECT 1 AS x) SELECT x FROM q',
  'SELECT * FROM t LEFT JOIN u ON t.id=u.id', 'SELECT a FROM t INNER JOIN u USING (a)',
  'SELECT * FROM t, u', 'SELECT 1 UNION ALL SELECT 2',
  'SELECT * FROM (SELECT 1 AS x) AS s', 'SELECT (SELECT 1) AS x',
  'SELECT sum(x+1) OVER (PARTITION BY a+1 ORDER BY b+2 DESC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) FROM t',
  'SELECT row_number() OVER w FROM t WINDOW w AS (PARTITION BY a ORDER BY b)',
  'SELECT 1 LIMIT 2 OFFSET 1', 'SELECT 1 SETTINGS max_threads=2',
];

for (const mode of ['', 'oneline=1 ']) {
  test('syntax ' + (mode || 'default ') + 'matches ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
    const sql = queries.map((query) => 'EXPLAIN SYNTAX ' + mode + query).join(';\n') + ';';
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
      ['local', '--max_threads', '1', '--multiquery', '--format', 'JSONEachRow', '--query', sql],
      { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
    assert.equal(reference.status, 0, reference.stderr);
    const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line).explain);
    await withEngine(async (engine) => {
      for (let index = 0; index < queries.length; index += 1) {
        assert.deepEqual(await explain(engine, mode + queries[index]), [expected[index]], queries[index]);
      }
    });
  });
}

test('query-tree passes match ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = [
    'SELECT 1', 'SELECT 1+2 AS x,3', 'SELECT NULL,[],(1,2)',
    'SELECT number,number+1 AS n FROM numbers(5) WHERE number>1 ORDER BY n DESC LIMIT 2',
    'SELECT * FROM numbers(3)', 'SELECT a.* FROM numbers(3) AS a',
    'WITH 2 AS n SELECT n*3 AS value', 'SELECT 1 AS x,x+1 AS y',
    'SELECT number%2 AS k,count() AS n FROM numbers(3) GROUP BY k ORDER BY k',
    'SELECT a.number,b.number FROM numbers(3) AS a LEFT JOIN numbers(3) AS b ON a.number=b.number',
    'SELECT * FROM (SELECT 1 AS x) AS s', 'SELECT 1 UNION ALL SELECT 2',
    'SELECT number%3 AS k,number%2 AS v FROM numbers(6) ORDER BY ALL DESC',
    'SELECT number%3 AS k,number%2 AS v FROM numbers(6) ORDER BY -1,1 LIMIT 1 BY 1',
    'SELECT number%3 AS k,count() AS n FROM numbers(6) GROUP BY -2 ORDER BY -1',
    'SELECT number%3 AS k FROM numbers(6) ORDER BY 1 DESC SETTINGS enable_positional_arguments=0',
  ];
  const sql = queries.map((query) => 'EXPLAIN SYNTAX run_query_tree_passes=1 ' + query).join(';\n') + ';';
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
    ['local', '--max_threads', '1', '--multiquery', '--format', 'JSONEachRow', '--query', sql],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line).explain);
  await withEngine(async (engine) => {
    for (let index = 0; index < queries.length; index += 1) {
      assert.deepEqual(await explain(engine, 'run_query_tree_passes=1 ' + queries[index]), [expected[index]], queries[index]);
    }
  });
});

test('analyzed GROUPING output matches ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = [
    'SELECT number%2 AS a,number%3 AS b,grouping(a,b) AS g FROM numbers(4) GROUP BY a,b',
    'SELECT number%2 AS a,number%3 AS b,grouping(b,a,a) AS g FROM numbers(4) GROUP BY a,b',
    'SELECT number%2 AS a,number%3 AS b,grouping(b,a) AS g FROM numbers(4) GROUP BY ROLLUP(a,b)',
    'SELECT number%2 AS a,number%3 AS b,grouping(a) AS g FROM numbers(4) GROUP BY CUBE(a,b) SETTINGS group_by_use_nulls=1',
    'SELECT number%2 AS a,number%3 AS b,grouping(b,a) AS g FROM numbers(4) GROUP BY GROUPING SETS ((a),(b),())',
  ];
  const statements = queries.flatMap((query) => [1, 2, 47].map((passes) =>
    'EXPLAIN SYNTAX run_query_tree_passes=1,query_tree_passes=' + passes + ' ' + query));
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
    ['local', '--max_threads', '1', '--multiquery', '--format', 'JSONEachRow', '--query', statements.join(';\n')],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line).explain);
  await withEngine(async (engine) => {
    for (let index = 0; index < statements.length; index += 1) {
      assert.equal((await engine.execute(statements[index])).rows[0].explain, expected[index], statements[index]);
    }
  });
});

test('analyzed LIMIT BY ALL matches ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = [
    'SELECT 2 AS k,number AS n FROM numbers(5) LIMIT 2 BY ALL',
    'SELECT true AS k,number AS n FROM numbers(5) LIMIT 2 BY ALL',
    'SELECT toNullable(2) AS k,number AS n FROM numbers(5) LIMIT 2 BY ALL',
    'SELECT 1+1 AS k,number AS n FROM numbers(5) LIMIT 2 BY ALL',
    'SELECT 1+0 AS k,number AS n FROM numbers(5) LIMIT 2 BY ALL',
    'SELECT 1 IN (1,2) AS k,number AS n FROM numbers(5) LIMIT 2 BY ALL',
    'SELECT isNotNull(number) AS k,number AS n FROM numbers(5) LIMIT 2 BY ALL',
    'SELECT 1+0 AS k,number AS n FROM numbers(5) ORDER BY 1',
    'SELECT 1 AS k,number AS n FROM numbers(5) LIMIT 2 BY ALL',
    'SELECT number%2 AS k,number AS n FROM numbers(5) LIMIT 2 BY ALL',
    'SELECT 2 AS k,count() AS n FROM numbers(5) LIMIT 2 BY ALL',
    'SELECT 2 AS k,number AS n FROM numbers(5) LIMIT 2 BY ALL SETTINGS enable_positional_arguments=0',
  ];
  const statements = queries.map((query) => 'EXPLAIN SYNTAX run_query_tree_passes=1,query_tree_passes=1 ' + query);
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
    ['local', '--max_threads', '1', '--multiquery', '--format', 'JSONEachRow', '--query', statements.join(';\n')],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line).explain);
  await withEngine(async (engine) => {
    for (let index = 0; index < statements.length; index += 1) {
      assert.equal((await engine.execute(statements[index])).rows[0].explain, expected[index], statements[index]);
    }
  });
});

test('analyzed IN subqueries resolve their own table aliases', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('EXPLAIN SYNTAX run_query_tree_passes=1,query_tree_passes=1 ' +
      'SELECT number IN (SELECT number FROM numbers(2)) AS k,number FROM numbers(5)');
    assert.match(result.rows[0].explain, /FROM numbers\(2\) AS __table1/);
    assert.match(result.rows[0].explain, /FROM numbers\(5\) AS __table3/);
  });
});

test('analyzed IN subqueries preserve ClickHouse table aliases', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = [
    'SELECT number IN (SELECT number FROM numbers(2)) AS k,number FROM numbers(5)',
    'SELECT number NOT IN (SELECT number FROM numbers(2)) AS k,number FROM numbers(5)',
    'SELECT if(number IN (SELECT number FROM numbers(2)),1,0) AS k,number FROM numbers(5)',
    'SELECT number IN (SELECT number FROM numbers(2)) AS k,number IN (SELECT number FROM numbers(3)) AS j,number FROM numbers(5)',
    'SELECT number FROM numbers(5) WHERE number IN (SELECT number FROM numbers(2))',
    'SELECT number FROM numbers(5) ORDER BY number IN (SELECT number FROM numbers(2))',
    'SELECT number IN (SELECT number FROM numbers(2)) AS k,number FROM numbers(5) WHERE number IN (SELECT number FROM numbers(3))',
  ];
  const statements = queries.map((query) => 'EXPLAIN SYNTAX run_query_tree_passes=1,query_tree_passes=1 ' + query);
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
    ['local', '--max_threads', '1', '--multiquery', '--format', 'JSONEachRow', '--query', statements.join(';\n')],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line).explain);
  await withEngine(async (engine) => {
    for (let index = 0; index < statements.length; index += 1) {
      assert.equal((await engine.execute(statements[index])).rows[0].explain, expected[index], statements[index]);
    }
  });
});

test('analyzed scalar subqueries check their cardinality', async () => {
  await withEngine(async (engine) => {
    const prefix = 'EXPLAIN SYNTAX run_query_tree_passes=1,query_tree_passes=1 ';
    await assert.rejects(engine.execute(prefix + 'SELECT (SELECT number FROM numbers(2)) AS x'), /more than one row/);
    const result = await engine.execute(prefix + 'SELECT (SELECT max(number) FROM numbers(2)) AS x');
    assert.match(result.rows[0].explain, /max\(number\) AS \x60max\(number\)\x60/);
    const exists = await engine.execute(prefix + 'SELECT EXISTS(SELECT number FROM numbers(2)) AS x');
    assert.match(exists.rows[0].explain, /SELECT number AS number/);
    await engine.execute('EXPLAIN SYNTAX SELECT (SELECT number FROM numbers(2)) AS x');
    await engine.execute('CREATE TABLE secret (id UInt64) ENGINE=Memory');
    await engine.execute("CREATE USER reader IDENTIFIED BY 'password'");
    await assert.rejects(engine.execute(prefix + 'SELECT (SELECT count() FROM secret) AS x',
      { currentUser: 'reader' }), /SELECT/);
    await engine.execute('GRANT SELECT ON default.secret TO reader');
    await engine.execute(prefix + 'SELECT (SELECT count() FROM secret) AS x', { currentUser: 'reader' });
  });
});

test('analyzed scalar subqueries match ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = [
    'SELECT (SELECT max(number) FROM numbers(2)) AS x,number FROM numbers(5)',
    'SELECT (SELECT 1) AS x',
    'SELECT (SELECT 1+2) AS x',
    'WITH q AS (SELECT 1 AS n) SELECT (SELECT n FROM q) AS x',
    'WITH 2 AS n SELECT (SELECT n) AS x',
    'WITH q AS (SELECT number AS n FROM numbers(1)) SELECT (SELECT max(n) FROM q) AS x',
    'SELECT (SELECT * FROM numbers(1)) AS x',
    'SELECT (SELECT number FROM numbers(0)) AS x',
    'SELECT (SELECT n.number FROM numbers(1) AS n) AS x',
    'SELECT (SELECT number FROM numbers(1)) AS x',
    'SELECT (SELECT number+1 FROM numbers(2) LIMIT 1) AS x,number FROM numbers(5)',
    'SELECT (SELECT max(number) AS m FROM numbers(2)) AS x,number FROM numbers(5)',
    'SELECT EXISTS(SELECT number FROM numbers(2)) AS x,number FROM numbers(5)',
    'SELECT EXISTS(SELECT * FROM (SELECT 1 AS a,2 AS b)) AS x',
    'SELECT (SELECT count() FROM numbers(2) WHERE number>0) AS x,number FROM numbers(5)',
    'SELECT number FROM numbers(3) WHERE number < (SELECT max(number) FROM numbers(2))',
    'SELECT number FROM numbers(3) ORDER BY (SELECT max(number) FROM numbers(2))',
  ];
  const statements = queries.map((query) => 'EXPLAIN SYNTAX run_query_tree_passes=1,query_tree_passes=1 ' + query);
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
    ['local', '--max_threads', '1', '--multiquery', '--format', 'JSONEachRow', '--query', statements.join(';\n')],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line).explain);
  await withEngine(async (engine) => {
    for (let index = 0; index < statements.length; index += 1) {
      assert.equal((await engine.execute(statements[index])).rows[0].explain, expected[index], statements[index]);
    }
  });
});
