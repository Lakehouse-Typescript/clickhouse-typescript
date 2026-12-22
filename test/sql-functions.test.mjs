import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function open(root) {
  const store = new MergeTreeStore(root);
  await store.open();
  return new ClickHouseEngine(store);
}

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-sql-functions-'));
  try { await run(await open(root), root); } finally { await rm(root, { recursive: true, force: true }); }
}

function normalize(value) {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  return value;
}

function runReference(sql) {
  return new Promise((resolve, reject) => {
    const child = execFile(reference, ['local', '--max_threads', '1', '--multiquery',
      '--output_format_json_quote_64bit_integers', '0', '--query', sql], { timeout: 60_000 },
    (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
    child.stdin.end();
  });
}

async function compare(setup, query, expected) {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const result = await engine.execute(query);
    assert.deepEqual(normalize(result.rows), expected, query);
    if (reference) {
      const actual = await runReference([...setup, query + ' FORMAT JSON'].join('; '));
      assert.deepEqual(actual.data, expected, query);
      assert.deepEqual(actual.meta.map(({ type }) => type), result.columnTypes, query);
    }
  });
}

test('SQL functions support arguments, nested calls, free names and higher-order functions', async () => {
  const setup = [
    'CREATE FUNCTION addOne AS x -> x + 1',
    'CREATE FUNCTION combine AS (x, y) -> addOne(x) * y',
    'CREATE FUNCTION constantValue AS () -> 42',
    'CREATE FUNCTION addFree AS x -> x + y',
    'CREATE FUNCTION mapThroughValue AS x -> arrayMap(y -> x + y, [1,2])',
  ];
  await compare(setup, 'SELECT addOne(addOne(1)) AS a, combine(2,3) AS b, constantValue() AS c, ' +
    'arrayMap(addOne,[1,2]) AS d, arrayMap(x -> addOne(x),[3,4]) AS e, mapThroughValue(y) AS f, addFree(1) AS g ' +
    'FROM (SELECT 7 AS y)', [{ a: 3, b: 9, c: 42, d: [2,3], e: [4,5], f: [8,9], g: 8 }]);
});

test('SQL function names retain case and can coexist with differently cased system names', async () => {
  await compare(['CREATE FUNCTION Foo AS x -> x + 1', 'CREATE FUNCTION foo AS x -> x + 2',
    'CREATE FUNCTION ABS AS x -> x'], 'SELECT Foo(1) AS a, foo(1) AS b, ABS(-2) AS c, abs(-2) AS d',
  [{ a: 2, b: 3, c: -2, d: 2 }]);
});

test('quoted names and normalized builtins match ClickHouse', async () => {
  await compare(['CREATE FUNCTION `my-func` AS x -> x + 1', 'CREATE FUNCTION `select` AS x -> x',
    'CREATE FUNCTION ABS AS x -> x + 100', 'CREATE FUNCTION useBuiltin AS x -> ABS(x)'],
  'SELECT `my-func`(2) AS a, `select`(3) AS b, ABS(-2) AS c, useBuiltin(-2) AS d',
  [{ a: 3, b: 3, c: 98, d: 2 }]);
  await compare(['CREATE FUNCTION `my-func` AS x -> x + 1',
    'CREATE FUNCTION formatValue AS x -> x > 1 AND x < 3 AND x != 0',
    'CREATE FUNCTION formatCase AS x -> CASE WHEN x > 1 THEN 2 ELSE 3 END',
    'CREATE FUNCTION formatRange AS x -> x BETWEEN 1 AND 4',
    'CREATE FUNCTION formatCast AS x -> CAST(x AS UInt64)'],
  "SELECT name, create_query FROM system.functions WHERE origin='SQLUserDefined' ORDER BY name",
  [{ name: 'formatCase', create_query: 'CREATE FUNCTION formatCase AS x -> multiIf(x > 1, 2, 3)' },
    { name: 'formatCast', create_query: "CREATE FUNCTION formatCast AS x -> CAST(x, 'UInt64')" },
    { name: 'formatRange', create_query: 'CREATE FUNCTION formatRange AS x -> ((x >= 1) AND (x <= 4))' },
    { name: 'formatValue', create_query: 'CREATE FUNCTION formatValue AS x -> ((x > 1) AND (x < 3) AND (x != 0))' },
    { name: 'my-func', create_query: 'CREATE FUNCTION `my-func` AS x -> (x + 1)' }]);
});

test('SQL functions persist, replace and drop, including calls in views and defaults', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE FUNCTION f AS x -> x + 1');
    await engine.execute('CREATE VIEW v AS SELECT f(1) AS n');
    await engine.execute('CREATE TABLE t (x UInt8, y UInt16 DEFAULT f(x)) ENGINE=Memory');
    await engine.execute('INSERT INTO t (x) VALUES (2)');
    assert.deepEqual(normalize((await engine.execute('SELECT * FROM t')).rows), [{ x: 2, y: 3 }]);
    await engine.execute('CREATE FUNCTION IF NOT EXISTS f AS x -> x + 9');
    assert.deepEqual(normalize((await engine.execute('SELECT f(1) AS n')).rows), [{ n: 2 }]);
    await engine.execute('CREATE OR REPLACE FUNCTION f AS x -> x + 2');
    assert.deepEqual(normalize((await engine.execute('SELECT * FROM v')).rows), [{ n: 3 }]);
    await engine.execute('INSERT INTO t (x) VALUES (3)');
    assert.deepEqual(normalize((await engine.execute('SELECT * FROM t ORDER BY x')).rows), [{ x: 2, y: 3 }, { x: 3, y: 5 }]);
    const reopened = await open(root);
    assert.deepEqual(normalize((await reopened.execute('SELECT f(2) AS n')).rows), [{ n: 4 }]);
    await reopened.execute('DROP FUNCTION f');
    await reopened.execute('DROP FUNCTION IF EXISTS f');
    await assert.rejects(reopened.execute('SELECT f(1)'), /function/i);
    await assert.rejects(reopened.execute('SELECT * FROM v'), /function/i);
  });
});

test('SQL functions work in VALUES and native inserts after reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE FUNCTION bumpValue AS x -> x + 1');
    await engine.execute('CREATE TABLE t (x UInt8, y UInt16 DEFAULT bumpValue(x)) ENGINE=MergeTree ORDER BY x');
    await engine.execute('INSERT INTO t (x) VALUES (bumpValue(1))');
    const reopened = await open(root);
    const schema = await reopened.prepareNativeInsert('INSERT INTO t (x) FORMAT Native');
    assert.deepEqual(schema.columns, ['x']);
    await reopened.executeNativeInsert('INSERT INTO t (x) FORMAT Native', [{ x: 4 }]);
    assert.deepEqual(normalize((await reopened.execute('SELECT * FROM t ORDER BY x')).rows), [{ x: 2, y: 3 }, { x: 4, y: 5 }]);
    assert.deepEqual(normalize((await engine.execute('SELECT * FROM t ORDER BY x')).rows),
      [{ x: 2, y: 3 }, { x: 4, y: 5 }]);
  });
});

test('SQL functions expose their definitions and support APPLY', async () => {
  await compare(['CREATE FUNCTION bumpValue AS x -> x + 1',
    'CREATE FUNCTION chooseValue AS (x,y) -> if(x > 0, x + y, y)'],
  "SELECT name, create_query, origin FROM system.functions WHERE origin='SQLUserDefined' ORDER BY name",
  [{ name: 'bumpValue', create_query: 'CREATE FUNCTION bumpValue AS x -> (x + 1)', origin: 'SQLUserDefined' },
    { name: 'chooseValue', create_query: 'CREATE FUNCTION chooseValue AS (x, y) -> if(x > 0, x + y, y)', origin: 'SQLUserDefined' }]);
  await compare(['CREATE FUNCTION bumpValue AS x -> x + 1'],
    'SELECT * APPLY(bumpValue) FROM (SELECT 1 AS a, 2 AS b)', [{ 'bumpValue(a)': 2, 'bumpValue(b)': 3 }]);
  await withEngine(async (engine) => {
    await engine.execute('CREATE FUNCTION bumpValue AS x -> x + 1');
    const shown = await engine.execute("SHOW FUNCTIONS LIKE 'bumpValue'");
    assert.equal(shown.rows[0].name, 'bumpValue');
    const result = await engine.execute('SELECT * APPLY(bumpValue) FROM (SELECT 1 AS a, 2 AS b)');
    assert.deepEqual(normalize(Object.values(result.rows[0])), [2,3]);
  });
});

test('negation in SQL functions preserves ClickHouse numeric types', async () => {
  await compare(['CREATE FUNCTION negativeValue AS x -> -x'],
    'SELECT negativeValue(2) AS a, toTypeName(negativeValue(2)) AS b, ' +
    'toTypeName(negativeValue(toInt8(-2))) AS c', [{ a: -2, b: 'Int16', c: 'Int8' }]);
});

test('SQL function result names preserve argument syntax', async () => {
  await compare(['CREATE FUNCTION identityValue AS x -> x'],
    "SELECT identityValue('hello'), identityValue(NULL), identityValue(true), identityValue(1+2), " +
    'identityValue([1,2]), identityValue((1,2)), identityValue(-(2))',
    [{ "identityValue('hello')": 'hello', 'identityValue(NULL)': null, 'identityValue(true)': true,
      'identityValue(plus(1, 2))': 3, 'identityValue([1, 2])': [1, 2],
      'identityValue((1, 2))': [1, 2], 'identityValue(negate(2))': -2 }]);
});

test('SQL functions allow forward references and reject cycles, invalid definitions and wrong arity', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE FUNCTION outerValue AS x -> innerValue(x)');
    await engine.execute('CREATE FUNCTION innerValue AS x -> x + 1');
    assert.deepEqual(normalize((await engine.execute('SELECT outerValue(2) AS n')).rows), [{ n: 3 }]);
    await engine.execute('CREATE OR REPLACE FUNCTION innerValue AS x -> outerValue(x)');
    await assert.rejects(engine.execute('SELECT outerValue(1)'), /recursive/i);
    await assert.rejects(engine.execute('CREATE FUNCTION badValue AS 1'), /lambda/i);
    await assert.rejects(engine.execute('CREATE FUNCTION badValue AS (x,x) -> x'), /unique/i);
    await assert.rejects(engine.execute('CREATE FUNCTION outerValue AS x -> x'), /already exists/i);
    await assert.rejects(engine.execute('CREATE FUNCTION abs AS x -> x'), /already exists/i);
    await assert.rejects(engine.execute('DROP FUNCTION IF EXISTS abs'), /system function/i);
    await assert.rejects(engine.execute('DROP FUNCTION missingValue'), /does not exist/i);
    await assert.rejects(engine.execute('SELECT outerValue()'), /recursive|arguments/i);
  });
});

test('SQL function expansion preserves dictionary permissions and DDL privileges', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE src (id UInt64, label String) ENGINE=Memory');
    await engine.execute("INSERT INTO src VALUES (1,'one')");
    await engine.execute("CREATE DICTIONARY d (id UInt64, label String) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src' DB currentDatabase())) LAYOUT(HASHED()) LIFETIME(0)");
    await engine.execute("CREATE FUNCTION getLabel AS x -> dictGet('d','label',x)");
    await engine.execute('CREATE TABLE output (label String) ENGINE=Memory');
    await engine.execute("CREATE USER reader IDENTIFIED BY 'password'");
    await assert.rejects(engine.execute('CREATE FUNCTION ownValue AS x -> x', { currentUser: 'reader' }), /CREATE FUNCTION/);
    await assert.rejects(engine.execute('SELECT getLabel(1) AS v', { currentUser: 'reader' }), /DICTGET/);
    await engine.execute('GRANT INSERT ON default.output TO reader');
    await assert.rejects(engine.execute('INSERT INTO output VALUES (getLabel(1))', { currentUser: 'reader' }), /DICTGET/);
    await engine.execute('GRANT DICTGET ON default.d TO reader');
    assert.deepEqual((await engine.execute('SELECT getLabel(1) AS v', { currentUser: 'reader' })).rows, [{ v: 'one' }]);
    await engine.execute('INSERT INTO output VALUES (getLabel(1))', { currentUser: 'reader' });
    await engine.execute('GRANT CREATE FUNCTION ON *.* TO reader');
    await engine.execute('CREATE FUNCTION ownValue AS x -> x', { currentUser: 'reader' });
    await assert.rejects(engine.execute('DROP FUNCTION ownValue', { currentUser: 'reader' }), /DROP FUNCTION/);
    await engine.execute('GRANT DROP FUNCTION ON *.* TO reader');
    await engine.execute('DROP FUNCTION ownValue', { currentUser: 'reader' });
  });
});
