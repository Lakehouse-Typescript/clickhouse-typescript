import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-values-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await action(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function normalize(value) {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

test('VALUES accepts scalar rows, tuples and explicit column structures', async () => {
  await withEngine(async (engine) => {
    const result = async (sql) => engine.execute(sql);
    assert.deepEqual((await result('SELECT * FROM VALUES(1,2,3)')).rows, [{ c1: 1 }, { c1: 2 }, { c1: 3 }]);
    const tuples = await result("SELECT * FROM VALUES((1,'a'),(2,'b'))");
    assert.deepEqual(tuples.columnTypes, ['UInt8', 'String']);
    assert.deepEqual(tuples.rows, [{ c1: 1, c2: 'a' }, { c1: 2, c2: 'b' }]);
    const typed = await result("SELECT * FROM VALUES('id UInt64, label Nullable(String)',(1,'a'),(2,NULL))");
    assert.deepEqual(typed.columnTypes, ['UInt64', 'Nullable(String)']);
    assert.deepEqual(typed.rows, [{ id: 1n, label: 'a' }, { id: 2n, label: null }]);
    assert.deepEqual((await result("SELECT * FROM VALUES('x UInt8','255',toFloat64(2),true)")).rows, [
      { x: 255 }, { x: 2 }, { x: 1 },
    ]);
    assert.deepEqual((await result('WITH 3 AS n SELECT * FROM VALUES(n,n+1)')).rows, [{ c1: 3 }, { c1: 4 }]);
    assert.deepEqual((await result('SELECT 3 AS n,c1 FROM VALUES(n,n+1)')).rows, [
      { n: 3, c1: 3 }, { n: 3, c1: 4 },
    ]);
    assert.deepEqual((await result("SELECT a,b FROM (VALUES (1,'a'),(2,'b')) AS t(a,b)")).rows, [
      { a: 1, b: 'a' }, { a: 2, b: 'b' },
    ]);
    assert.deepEqual((await result('SELECT c1 FROM VALUES(1,2) AS t(a)')).rows, [{ c1: 1 }, { c1: 2 }]);
    assert.deepEqual((await result("SELECT * FROM VALUES('x Tuple(UInt8,String)',(1,'a'))")).rows, [
      { x: [1, 'a'] },
    ]);
    assert.deepEqual((await result("SELECT * FROM VALUES('x Array(UInt8)',[1,2],[3])")).rows, [
      { x: [1, 2] }, { x: [3] },
    ]);
    assert.deepEqual((await result("SELECT * FROM VALUES('x String',1.0,1.5,toDecimal64('1.20',2))")).rows, [
      { x: '1.' }, { x: '1.5' }, { x: "'1.2'" },
    ]);
    assert.deepEqual((await result("SELECT * FROM VALUES('x FixedString(4)',1,true)")).rows, [
      { x: Buffer.from([49, 0, 0, 0]) }, { x: Buffer.from('true') },
    ]);
  });
});

test('VALUES infers common types and validates explicit conversions', async () => {
  await withEngine(async (engine) => {
    const nullable = await engine.execute('SELECT * FROM VALUES((NULL,1),(2,NULL))');
    assert.deepEqual(nullable.columnTypes, ['Nullable(UInt8)', 'Nullable(UInt8)']);
    assert.deepEqual(nullable.rows, [{ c1: null, c2: 1 }, { c1: 2, c2: null }]);
    assert.deepEqual((await engine.execute("SELECT * FROM VALUES('x Array(Nullable(UInt8))',[256,1,NULL])")).rows, [
      { x: [null, 1, null] },
    ]);
    const numeric = await engine.execute('SELECT * FROM VALUES(1,toUInt16(2),-1)');
    assert.deepEqual(numeric.columnTypes, ['Int32']);
    assert.deepEqual(numeric.rows, [{ c1: 1 }, { c1: 2 }, { c1: -1 }]);
    for (const source of [
      'VALUES()', "VALUES(1,'a')", "VALUES('x UInt8',256)", "VALUES('x UInt8',-1)",
      "VALUES('x UInt8',1.8)", "VALUES('x UInt8',NULL)", "VALUES('x UInt8','1.8')",
      "VALUES('x UInt8',toDecimal64('1',0))", "VALUES('x Bool',1.5)", "VALUES('x Bool',toDecimal64('1',0))",
      "VALUES('x Array(Nullable(UInt8))',['bad'])",
      "VALUES('x Array(UInt8)',[256])", "VALUES('x UInt8,y String',(1,'a'),2)",
      "VALUES('x UInt8,y String',(1,'a',3))", "VALUES('x UInt8',tuple(1))",
      'VALUES(tuple(1),tuple(2))', 'VALUES(rand())', 'VALUES(number)', "VALUES((1,'a'),(2,3))",
    ]) await assert.rejects(engine.execute(`SELECT * FROM ${source}`), undefined, source);
    await assert.rejects(engine.execute('SELECT a FROM VALUES(1,2) AS t(a)'));
  });
});

test('VALUES table functions match ClickHouse values and types', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const cases = [
    ['VALUES(1,2,3)', 'c1'],
    ['VALUES(NULL,1)', 'c1'],
    ['VALUES(1,toUInt16(2),-1)', 'c1'],
    ['VALUES(1,1.5)', 'c1'],
    ['VALUES([1,2],[3])', 'c1'],
    ["VALUES('x UInt8','255',toFloat64(2),true)", 'x'],
    ["VALUES('x Nullable(UInt8)',NULL,1)", 'x'],
    ["VALUES('x Array(UInt8)',[1,2],[3])", 'x'],
    ["VALUES('x Tuple(UInt8,String)',(1,'a'))", 'x'],
    ["VALUES((1,'a'),(2,'b'))", 'c1'],
    ["VALUES('x UInt8,y String',(1,'a'),(2,'b'))", 'x'],
    ["(VALUES (1,'a'),(2,'b'))", 'c1'],
  ];
  const queries = cases.map(([source, column], index) =>
    `SELECT ${index} AS id,toTypeName(${column}) AS type,${column} AS value FROM ${source}`);
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--multiquery', '--format', 'JSONEachRow',
    '--output_format_json_quote_64bit_integers', '0', '--query', queries.join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map(JSON.parse);
  await withEngine(async (engine) => {
    const actual = [];
    for (const query of queries) actual.push(...normalize((await engine.execute(query)).rows));
    assert.deepEqual(actual, expected);
  });
});
