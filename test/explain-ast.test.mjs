import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ast-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store), store);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function explain(engine, sql, options) {
  const result = await engine.execute('EXPLAIN AST ' + sql, options);
  assert.deepEqual(result.columns, ['explain']);
  assert.deepEqual(result.columnTypes, ['String']);
  return result.rows.map((row) => row.explain).join('\n');
}

test('AST output and graph preserve the syntax tree', async () => {
  await withEngine(async (engine) => {
    assert.equal(await explain(engine, 'SELECT 1'), [
      'SelectWithUnionQuery (children 1)',
      ' ExpressionList (children 1)',
      '  SelectQuery (children 1)',
      '   ExpressionList (children 1)',
      '    Literal UInt64_1',
    ].join('\n'));
    assert.equal(await explain(engine, '/* graph */ graph=1, optimize=0 SELECT 1+2'), [
      'digraph {',
      '    rankdir="UD";',
      '    n0[label="SelectWithUnionQuery (children 1)"];',
      '    n1[label="ExpressionList (children 1)"];',
      '    n2[label="SelectQuery (children 1)"];',
      '    n3[label="ExpressionList (children 1)"];',
      '    n4[label="Function plus (children 1)"];',
      '    n5[label="ExpressionList (children 2)"];',
      '    n6[label="Literal UInt64_1"];',
      '    n7[label="Literal UInt64_2"];',
      '    n5 -> n6;', '    n5 -> n7;', '    n4 -> n5;', '    n3 -> n4;',
      '    n2 -> n3;', '    n1 -> n2;', '    n0 -> n1;', '}',
    ].join('\n'));
    assert.match(await explain(engine, 'SELECT * FROM missing'), /TableIdentifier missing/);
    await explain(engine, 'CREATE TABLE untouched (x UInt8) ENGINE=Memory');
    await assert.rejects(engine.execute('SELECT * FROM untouched'), /does not exist/);
    assert.match(await explain(engine, 'graph=1,graph=0 SELECT 1'), /^SelectWithUnionQuery/);
    for (const settings of ['graph=2', 'graph=true', 'Graph=1', 'unknown=1', 'graph=1 optimize=0', 'graph=1,']) {
      await assert.rejects(explain(engine, settings + ' SELECT 1'));
    }
    await assert.rejects(explain(engine, 'SELECT 1; SELECT 2'));
  });
});

test('query parameters use typed literals and sensitive arguments are hidden', async () => {
  await withEngine(async (engine) => {
    const options = { queryParameters: { n: '42', s: 'hello', t: 'numbers', a: '[1,2]', p: 'password' } };
    const output = await explain(engine, "SELECT {n:UInt64} AS n, {s:String}, {a:Array(UInt8)}, remote('h','d.t','u',{p:String})", options);
    assert.match(output, /Function _CAST \(alias n\)/);
    assert.match(output, /Literal UInt64_42/);
    assert.match(output, /Literal 'hello'/);
    assert.match(output, /Literal Array_\[UInt64_1, UInt64_2\]/);
    assert.match(output, /Literal '\[HIDDEN\]'/);
    assert.doesNotMatch(output, /password/);
    assert.match(await explain(engine, 'SELECT {t:Identifier}', options), /Identifier numbers/);
    assert.match(await explain(engine, 'SELECT * FROM {t:Identifier}', options), /TableIdentifier numbers/);
    await assert.rejects(explain(engine, 'SELECT {missing:UInt64}'), /not set/);
    await assert.rejects(explain(engine, 'SELECT {n:UInt8}', { queryParameters: { n: '999' } }));
    await assert.rejects(explain(engine, 'optimize=1 SELECT if(1,2,{missing:UInt8})'), /not set/);
    assert.match(await explain(engine, 'optimize=1 SELECT if({n:UInt8},2,3)', options), /Literal UInt64_2/);
    assert.match(await explain(engine, 'optimize=1 SELECT {c:Identifier} FROM numbers(3)',
      { queryParameters: { c: 'number' } }), /Identifier number/);
    await engine.execute('CREATE TABLE param_table (id UInt8) ENGINE=Memory');
    assert.match(await explain(engine, 'optimize=1 SELECT * FROM {t:Identifier}',
      { queryParameters: { t: 'param_table' } }), /Identifier id/);
  });
});

test('optimized AST analyzes sources and expands aliases without executing queries', async () => {
  await withEngine(async (engine, store) => {
    await engine.execute('CREATE TABLE secret (id UInt64, value String) ENGINE=Memory');
    await engine.execute("CREATE USER reader IDENTIFIED BY 'password'");
    assert.match(await explain(engine, 'SELECT * FROM secret', { currentUser: 'reader' }), /Asterisk/);
    await assert.rejects(explain(engine, 'optimize=1 SELECT * FROM secret', { currentUser: 'reader' }), /SELECT/);
    await engine.execute('GRANT SELECT ON default.secret TO reader');
    store.scanBlocks = async function* () { throw new Error('Unexpected scan'); };
    engine.select = async () => { throw new Error('Unexpected execution'); };
    const output = await explain(engine, 'optimize=1 SELECT * FROM secret', { currentUser: 'reader' });
    assert.match(output, /Identifier id/);
    assert.match(output, /Identifier value/);
    assert.doesNotMatch(output, /Asterisk/);
    const aliases = await explain(engine, 'optimize=1 SELECT if(0,2,3) AS x, x+1 AS y');
    assert.match(aliases, /Literal UInt64_3 \(alias x\)/);
    assert.match(aliases, /Function plus \(alias y\)/);
    await assert.rejects(explain(engine, 'optimize=1 SELECT * FROM missing'), /does not exist/);
    await assert.rejects(explain(engine, 'optimize=1 SELECT 1 AS x, 2 AS x'), /same alias x/);
    await assert.rejects(explain(engine, 'optimize=1 SELECT noSuchFunction(1)'), /Unknown function/);
    await assert.rejects(explain(engine, 'optimize=1 SELECT if(0.0,2,3)'), /Illegal type/);
    await assert.rejects(explain(engine, 'optimize=1 SELECT if(number,2,3) FROM numbers(3)'), /Illegal type/);
    assert.match(await explain(engine, 'optimize=1 SELECT if(1,2,noSuchFunction())'), /Literal UInt64_2/);
    assert.match(await explain(engine, 'optimize=1 SELECT *'), /Identifier dummy/);
  });
});

test('optimized AST expands SQL functions and keeps ordinary ASTs intact', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE FUNCTION addOne AS x -> x+1');
    await engine.execute('CREATE FUNCTION times AS (x,y) -> x*y');
    await engine.execute('CREATE FUNCTION wrap AS x -> addOne(x)*2');
    assert.match(await explain(engine, 'SELECT addOne(3) AS v'), /Function addOne \(alias v\)/);
    const output = await explain(engine, 'optimize=1 SELECT addOne(3) AS v, times(2,3), wrap(4)');
    assert.match(output, /Function plus \(alias v\)/);
    assert.match(output, /Function multiply/);
    assert.doesNotMatch(output, /Function (addOne|times|wrap)/);
    await assert.rejects(explain(engine, 'optimize=1 SELECT addOne(1,2)'));
    await assert.rejects(engine.execute('CREATE FUNCTION throwIf AS x -> x'), /already exists/);
  });
});

const referenceQueries = [
  'SELECT 1', 'SELECT 1+2', 'SELECT 1 AS x,2 AS y',
  'SELECT x, x+1 AS y FROM numbers(3) WHERE x>0 ORDER BY y DESC LIMIT 2',
  'SELECT sum(a),count() FROM db.t WHERE a IN (1,2) GROUP BY b HAVING sum(a)>1',
  'WITH 2 AS n SELECT n*3 AS value', 'SELECT a,b FROM t LEFT JOIN u ON t.id=u.id',
  'SELECT arrayMap(x -> x+1,[1,2])', 'SELECT * FROM t', 'SELECT count() FROM numbers(3)',
  "SELECT 'hi',NULL,true,-2,1.5,[1,2],(1,2),x,t.x", 'SELECT 1 UNION ALL SELECT 2',
  'SELECT DISTINCT x FROM t ORDER BY x LIMIT 10 OFFSET 2',
  'SELECT x FROM (SELECT 1 AS x) AS s', 'WITH q AS (SELECT 1 AS x) SELECT x FROM q',
  'SELECT a FROM t PREWHERE a>1 WHERE a<5', 'SELECT a FROM t INNER JOIN u USING (a)',
  'SELECT * FROM t LEFT ARRAY JOIN arr AS a', 'SELECT row_number() OVER (PARTITION BY a ORDER BY b) AS n FROM t',
  'SELECT x BETWEEN 1 AND 3, x NOT IN (1,2), x IS NULL FROM t',
  'SELECT CASE WHEN x>1 THEN 2 ELSE 3 END FROM t', 'SELECT * EXCEPT (a) FROM t',
  'SELECT * REPLACE (a+1 AS a) FROM t', 'SELECT 1 INTERSECT SELECT 1',
  'CREATE TABLE t (x UInt8) ENGINE=Memory', 'CREATE FUNCTION f AS x -> x+1',
  'DROP TABLE t', 'INSERT INTO t SELECT 1',
];

const optimizedQueries = [
  'SELECT 1', 'SELECT 1+2', 'SELECT if(1,2,3)', 'SELECT if(0,2,3) AS x',
  'SELECT if(true,2,3)', 'SELECT if(NULL,2,3)', 'SELECT if(1=1,2,3)',
  'SELECT 1 AS x,x+1 AS y', 'WITH 2 AS n SELECT n*3 AS value',
  'SELECT 1 AS x, x, x+1', 'SELECT 1 AS x, 2 AS y, x+y AS z',
  'SELECT 1 AS x, if(x,2,3) AS y', 'SELECT 1+2 AS x, x*3 AS y',
  'SELECT arrayMap(x -> x+1,[1,2])', 'SELECT 1 WHERE 1', 'SELECT 1 WHERE 0',
  'SELECT * FROM numbers(3)', 'SELECT number+1 AS n,n*2 FROM numbers(3)',
  'SELECT x FROM (SELECT 1 AS x) AS s', 'WITH q AS (SELECT 1 AS x) SELECT x FROM q',
  'SELECT a.number FROM numbers(3) AS a', 'SELECT number FROM numbers(3) WHERE number>1 ORDER BY number LIMIT 2',
  'SELECT 1 UNION ALL SELECT 2', 'SELECT multiIf(1,2,3)',
  'SELECT if(0,2,3) AS x, x+1 AS y', 'SELECT number AS n FROM numbers(2) WHERE n>0 ORDER BY n',
  'SELECT 1 AS x WHERE x=1', 'SELECT 1 WHERE 1=2', 'SELECT * REPLACE (number+1 AS number) FROM numbers(3)',
  'SELECT *', 'SELECT *,1', 'SELECT IF(1,2,3)', 'SELECT if(1,2 AS x,3)',
  'SELECT 1 WHERE 1.0=1', 'SELECT 1 WHERE NULL=NULL', 'SELECT 1 WHERE 1+1', 'SELECT 1 WHERE 1-1',
  'SELECT 1 WHERE toUInt8(1)', 'SELECT 1 WHERE 1 IN (1,2)',
  'SELECT number FROM numbers(3) ORDER BY 1', 'SELECT 1 AS x, x+1 AS y WHERE y>0 ORDER BY y',
  'SELECT number FROM numbers(3) GROUP BY 1',
];

for (const [mode, queries] of [['', referenceQueries], ['graph=1 ', referenceQueries.slice(0, 10)], ['optimize=1 ', optimizedQueries]]) {
  test(`AST ${mode || 'default '}matches ClickHouse`, { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
    await withEngine(async (engine) => {
      for (const query of queries) {
        const sql = `EXPLAIN AST ${mode}${query}`;
        const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
          ['local', '--max_threads', '1', '--format', 'TSVRaw', '--query', sql],
          { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 15000 });
        assert.equal(reference.status, 0, `${sql}\n${reference.stderr}`);
        const actual = await explain(engine, mode + query);
        assert.equal(actual, reference.stdout.trimEnd(), sql);
      }
    });
  });
}

test('typed AST parameters match ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['UInt64', '42'], ['Int8', '-3'], ['Int32', '3'], ['UInt8', '7'], ['Float64', '1.5'],
      ['Bool', 'true'], ['Nullable(UInt8)', '\\N'], ['Nullable(UInt8)', '1'],
      ['Date', '2024-01-02'], ['Date32', '1960-01-02'], ['DateTime', '2024-01-02 12:00:00'],
      ['DateTime64(3)', '2024-01-02 12:00:00.123'], ['Decimal(10,2)', '12.34'],
      ['UUID', '00000000-0000-0000-0000-000000000001'], ['IPv4', '127.0.0.1'], ['IPv6', '::1'],
      ['Tuple(UInt8,String)', "(1,'a')"], ['Array(String)', "['a','b']"], ['Array(Int8)', '[-1,2]'],
      ['Map(String,UInt8)', "{'a':1}"], ['String', 'a\\nb'], ['Identifier', 'db.t'],
      ["Enum8('a'=1,'b'=2)", 'a'], ['FixedString(3)', 'abc'], ['Int128', '-123'], ['UInt256', '123'],
    ];
    for (const [type, value] of cases) {
      const query = `SELECT {x:${type}} AS v`;
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
        ['local', '--max_threads', '1', '--format', 'TSVRaw', '--param_x=' + value, '--query', 'EXPLAIN AST ' + query],
        { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 15000 });
      assert.equal(reference.status, 0, `${type}\n${reference.stderr}`);
      assert.equal(await explain(engine, query, { queryParameters: { x: value } }), reference.stdout.trimEnd(), type);
    }
    for (const [query, value] of [
      ['SELECT if({x:UInt8},2,3)', '1'], ['SELECT if({x:Nullable(UInt8)},2,3)', '\\N'],
      ['SELECT {x:UInt8} WHERE {x:UInt8}', '1'], ['SELECT {x:Identifier} FROM numbers(3)', 'number'],
    ]) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
        ['local', '--max_threads', '1', '--format', 'TSVRaw', '--param_x=' + value,
          '--query', 'EXPLAIN AST optimize=1 ' + query],
        { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 15000 });
      assert.equal(reference.status, 0, reference.stderr);
      assert.equal(await explain(engine, 'optimize=1 ' + query, { queryParameters: { x: value } }), reference.stdout.trimEnd(), query);
    }
  });
});

test('optimized SQL functions match ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ast-reference-'));
  try {
    const setup = [
      'CREATE FUNCTION addOne AS x -> x+1',
      'CREATE FUNCTION times AS (x,y) -> x*y',
      'CREATE FUNCTION wrap AS x -> addOne(x)*2',
    ];
    const query = 'SELECT addOne(3) AS v, times(2,3), wrap(4)';
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--path', root, '--max_threads', '1', '--multiquery', '--format', 'TSVRaw',
      '--query', [...setup, 'EXPLAIN AST optimize=1 ' + query].join('; '),
    ], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 15000 });
    assert.equal(reference.status, 0, reference.stderr);
    await withEngine(async (engine) => {
      for (const statement of setup) await engine.execute(statement);
      assert.equal(await explain(engine, 'optimize=1 ' + query), reference.stdout.trimEnd());
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
