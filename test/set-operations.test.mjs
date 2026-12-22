import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { parseStatement } from '../dist/sql/parser.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-sets-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const typeQuery = (left, right) =>
  'SELECT toTypeName(x) AS type FROM (SELECT ' + left + ' AS x UNION ALL SELECT ' + right + ' AS x) LIMIT 1';
const enumType = "Enum8('x'=1,'y'=2)";
const enumValue = "CAST('x' AS " + enumType + ')';

const typeCases = [
  ['NULL', 'NULL', 'Nullable(Nothing)'],
  ['NULL', '[toUInt8(1)]', 'Variant(Array(UInt8))'],
  ['toUInt8(1)', "'x'", 'Variant(String, UInt8)'],
  ['toUInt8(1)', enumValue, 'Int16'],
  [enumValue, 'toFloat32(1)', 'Float32'],
  [enumValue, "'x'", 'String'],
  [enumValue, "toFixedString('x',2)", 'String'],
  ["toIPv4('1.2.3.4')", 'toUInt8(1)', 'UInt32'],
  ["toIPv4('1.2.3.4')", 'toUInt64(1)', 'UInt64'],
  ['[' + enumValue + ']', '[toUInt8(3)]', 'Array(Int16)'],
];

test('set operations retain typed variants, nulls and promoted values in subqueries', async () => {
  await withEngine(async (engine) => {
    for (const [left, right, type] of typeCases) {
      assert.deepEqual((await engine.execute(typeQuery(left, right))).rows, [{ type }], left + ' + ' + right);
    }
    assert.deepEqual((await engine.execute(
      "SELECT variantType(x) AS type FROM (SELECT toUInt8(1) AS x UNION ALL SELECT 'x' AS x)",
    )).rows, [{ type: 'UInt8' }, { type: 'String' }]);
    assert.deepEqual((await engine.execute(
      "SELECT x FROM (SELECT toIPv4('1.2.3.4') AS x UNION ALL SELECT toUInt64(1) AS x)",
    )).rows, [{ x: 16909060n }, { x: 1n }]);
    assert.deepEqual((await engine.execute(
      'SELECT x FROM (SELECT [' + enumValue + '] AS x UNION ALL SELECT [toUInt8(3)] AS x)',
    )).rows, [{ x: [1] }, { x: [3] }]);
    await assert.rejects(engine.execute(
      "SELECT x FROM (SELECT toIPv4('1.2.3.4') AS x UNION ALL SELECT toInt8(-1) AS x)",
    ), /IPv4.*Int64/);
  });
});

test('bare UNION follows query, session and transport settings', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT 1 AS n UNION SELECT 1 AS n';
    const sessionSettings = new Map();
    await assert.rejects(engine.execute(query), /ALL or DISTINCT/);
    assert.deepEqual((await engine.execute(query + " SETTINGS union_default_mode='ALL'")).rows, [{ n: 1 }, { n: 1 }]);
    assert.deepEqual((await engine.execute(query + " SETTINGS union_default_mode='DISTINCT'")).rows, [{ n: 1 }]);
    await engine.execute("SET union_default_mode='ALL'", { sessionSettings });
    assert.deepEqual((await engine.execute(query, { sessionSettings })).rows, [{ n: 1 }, { n: 1 }]);
    assert.deepEqual((await engine.execute(query + " SETTINGS union_default_mode='DISTINCT'", { sessionSettings })).rows, [{ n: 1 }]);
    assert.deepEqual((await engine.execute(query, {
      querySettings: [{ name: 'union_default_mode', value: 'DISTINCT', important: true }],
    })).rows, [{ n: 1 }]);
    await assert.rejects(engine.execute("SELECT 1 SETTINGS union_default_mode='ALL' UNION SELECT 1"), /ALL or DISTINCT/);
    await assert.rejects(engine.execute(query + " SETTINGS union_default_mode='all'"), /union_default_mode/);
    assert.deepEqual((await engine.execute(
      "SELECT getSetting('union_default_mode') AS mode UNION ALL SELECT getSetting('union_default_mode') AS mode " +
      "SETTINGS union_default_mode='ALL'",
    )).rows, [{ mode: 'ALL' }, { mode: 'ALL' }]);
    assert.deepEqual((await engine.execute(
      "SELECT getSetting('union_default_mode') AS mode SETTINGS union_default_mode='ALL' " +
      "UNION ALL SELECT getSetting('union_default_mode') AS mode",
    )).rows, [{ mode: 'ALL' }, { mode: '' }]);
  });
});

test('set operations distinguish floating point values where ClickHouse compares their bits', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ["SELECT toFloat64('0') AS x UNION DISTINCT SELECT toFloat64('-0') AS x", 1n],
      ["SELECT toFloat64('0') AS x INTERSECT ALL SELECT toFloat64('-0') AS x", 0n],
      ["SELECT toFloat64('0') AS x EXCEPT ALL SELECT toFloat64('-0') AS x", 1n],
      ["SELECT toFloat64('nan') AS x UNION DISTINCT SELECT CAST(NULL AS Nullable(Float64)) AS x", 2n],
      ["SELECT toFloat64('inf') AS x UNION DISTINCT SELECT toFloat64('-inf') AS x", 2n],
      ["SELECT toFloat64('nan') AS x INTERSECT ALL SELECT toFloat64('nan') AS x", 1n],
      ["SELECT [toFloat64('0')] AS x INTERSECT ALL SELECT [toFloat64('-0')] AS x", 0n],
    ];
    for (const [query, count] of cases) {
      assert.deepEqual((await engine.execute('SELECT count() AS n FROM (' + query + ')')).rows, [{ n: count }], query);
    }
  });
});

const groupedCases = [
  ['SELECT 1 AS x UNION ALL (SELECT 1 AS x UNION DISTINCT SELECT 1 AS x)', [1, 1]],
  ['(SELECT 1 AS x UNION ALL SELECT 1 AS x) UNION DISTINCT SELECT 2 AS x', [1, 2]],
  ['SELECT 1 AS x EXCEPT ALL (SELECT 1 AS x UNION ALL SELECT 2 AS x)', []],
  ['SELECT 1 AS x INTERSECT ALL (SELECT 1 AS x UNION ALL SELECT 2 AS x)', [1]],
  ['SELECT 1 AS x UNION ALL (SELECT 2 AS x INTERSECT ALL SELECT 3 AS x) UNION ALL SELECT 4 AS x', [1, 4]],
  ['SELECT 1 AS x UNION ALL WITH 2 AS a SELECT a AS x', [1, 2]],
  ['SELECT 1 AS x UNION ALL WITH c AS (SELECT 2 AS x) SELECT x FROM c', [1, 2]],
  ['WITH 2 AS a SELECT a AS x UNION ALL (SELECT a+1 AS x)', [2, 3]],
];

test('parenthesized set queries and WITH branches keep their scope', async () => {
  await withEngine(async (engine) => {
    for (const [query, values] of groupedCases) {
      assert.deepEqual((await engine.execute(query)).rows, values.map((x) => ({ x })), query);
    }
    assert.deepEqual((await engine.execute(
      "SELECT 1 AS x UNION (SELECT 2 AS x) SETTINGS union_default_mode='ALL'",
    )).rows, [{ x: 1 }, { x: 2 }]);
    assert.deepEqual((await engine.execute(
      "SELECT getSetting('union_default_mode') AS x UNION ALL " +
      "(SELECT getSetting('union_default_mode') AS x SETTINGS union_default_mode='ALL')",
    )).rows, [{ x: 'ALL' }, { x: 'ALL' }]);
    const formatted = await engine.execute(
      "SELECT 1 AS x UNION (SELECT 2 AS x) SETTINGS union_default_mode='ALL' FORMAT JSONEachRow",
    );
    assert.equal(formatted.format, 'JSONEachRow');
    assert.deepEqual(formatted.rows, [{ x: 1 }, { x: 2 }]);
    await assert.rejects(engine.execute(
      'SELECT 1 AS x UNION ALL WITH 2 AS a SELECT a AS x UNION ALL SELECT a AS x',
    ));
    await engine.execute('CREATE TABLE grouped (x UInt8) ENGINE=MergeTree ORDER BY x');
    await engine.execute('INSERT INTO grouped SELECT 1 AS x UNION ALL (SELECT 2 AS x UNION DISTINCT SELECT 2 AS x)');
    assert.deepEqual((await engine.execute('SELECT x FROM grouped ORDER BY x')).rows, [{ x: 1 }, { x: 2 }]);
  });
});

test('parses long set operation chains without growing the call stack', () => {
  const query = Array.from({ length: 2000 }, () => 'SELECT 1 AS x').join(' UNION ALL ');
  const statement = parseStatement(query);
  assert.equal(statement.kind, 'select');
  assert.equal(statement.union.length, 1999);
});

test('set operation types agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    for (const [left, right] of typeCases) {
      const query = typeQuery(left, right);
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--format', 'TSVRaw', '--query', query,
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.equal((await engine.execute(query)).rows[0].type, reference.stdout.trim(), query);
    }
  });
});

test('grouped set queries agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    for (const [query] of groupedCases) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--format', 'TSVRaw', '--query', query,
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const rows = (await engine.execute(query)).rows;
      assert.equal(rows.map(({ x }) => String(x) + '\n').join(''), reference.stdout, query);
    }
  });
});
