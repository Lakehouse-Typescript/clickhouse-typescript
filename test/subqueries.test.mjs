import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-subqueries-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const membershipCases = [
  ['1 IN (SELECT [1,2])', 1],
  ['3 IN (SELECT [1,2] UNION ALL SELECT [3])', 1],
  ['4 IN (SELECT [1,2] UNION ALL SELECT [3])', 0],
  ['1 IN (SELECT [1,2] WHERE 0)', 0],
  ['[1,2] IN (SELECT [1,2])', 1],
  ['[1,2] IN (SELECT [[1,2],[3]])', 1],
  ['[3,4] IN (SELECT [[1,2],[3]])', 0],
  ["(toUInt8(1),'x') IN (SELECT toUInt8(1),'x')", 1],
  ["(toUInt8(1),'x') IN (SELECT tuple(toUInt8(1),'x'))", 1],
  ["(toUInt8(1),'x') IN (SELECT [tuple(toUInt8(1),'x')])", 1],
  ["(toUInt8(2),'x') IN (SELECT tuple(toUInt8(1),'x'))", 0],
  ["'x' IN (SELECT CAST('x' AS Variant(String,UInt8)))", 1],
  ["CAST(toUInt8(7) AS Variant(String,UInt8)) IN (SELECT '7')", 1],
  ["CAST('7' AS Variant(String,UInt8)) IN (SELECT CAST(toUInt8(7) AS Variant(String,UInt8)))", 1],
  ["toDecimal32('1.23',2) IN (SELECT toDecimal64('1.230',3))", 1],
  ["toUInt8(1) IN (SELECT toDecimal32('1.9',1))", 0],
  ['toUInt64(256) IN (SELECT toUInt8(0))', 0],
  ['toInt64(-1) IN (SELECT toUInt8(255))', 0],
  ['toUInt8(255) IN (SELECT toInt8(-1))', 0],
  ['toUInt8(255) IN (SELECT toUInt64(255))', 1],
  ["'01' IN (SELECT toUInt8(1))", 1],
  ["toUInt8(1) IN (SELECT '01')", 0],
  ["CAST(1 AS Bool) IN (SELECT 'true')", 1],
  ["CAST(1 AS Bool) IN (SELECT '1')", 0],
  ["toUInt8(1) IN (SELECT CAST(1 AS Bool))", 1],
  ["'1' IN (SELECT CAST('1' AS Variant(String,UInt8)))", 0],
  ["toUInt8(1) IN (SELECT CAST('1' AS Variant(String,UInt8)))", 1],
  ["(1,2) IN (SELECT '(1,2)')", 1],
  ["CAST(1 AS Bool) IN (SELECT toDate('1970-01-02'))", 1],
  ["[1] IN (SELECT toDecimal32('1.0',1))", 0],
  ["map('x',1) IN (SELECT toDecimal32('1.0',1))", 0],
  ["toFloat64('nan') IN (SELECT toFloat64('nan'))", 1],
  ["toFloat64('-0') IN (SELECT toFloat64('0'))", 0],
];

test('scalar subqueries preserve compound values and nullable types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT (SELECT [toUInt8(1),toUInt8(2)]) AS a, " +
      "(SELECT tuple(toUInt8(1),'x')) AS t, (SELECT toUInt8(1) WHERE 0) AS n",
    );
    assert.deepEqual(result.rows, [{ a: [1, 2], t: [1, 'x'], n: null }]);
    assert.deepEqual(result.columnTypes, ['Array(UInt8)', 'Nullable(Tuple(UInt8, String))', 'Nullable(UInt8)']);
    assert.deepEqual((await engine.execute(
      "SELECT variantType((SELECT CAST('x' AS Variant(String,UInt8)))) AS v, " +
      "arrayElement((SELECT map('a',toUInt8(3))),'a') AS m",
    )).rows, [{ v: 'String', m: 3 }]);
    assert.deepEqual((await engine.execute(
      "SELECT toTypeName((SELECT CAST(1 AS Dynamic))) AS d",
    )).rows, [{ d: 'Dynamic' }]);
    for (const expression of [
      '(SELECT [1] WHERE 0)', "(SELECT map('a',1) WHERE 0)",
      "(SELECT CAST('x' AS Variant(String,UInt8)) WHERE 0)", '(SELECT CAST(1 AS Dynamic) WHERE 0)',
      '(SELECT number FROM numbers(2))',
    ]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
    }
    // Several columns make a tuple.
    assert.deepEqual((await engine.execute('SELECT (SELECT 1,2) AS t')).rows, [{ t: [1, 2] }]);
  });
});

test('IN subqueries preserve compound values and their types', async () => {
  await withEngine(async (engine) => {
    for (const [expression, expected] of membershipCases) {
      assert.deepEqual((await engine.execute('SELECT ' + expression + ' AS ok')).rows, [{ ok: expected }], expression);
    }
    assert.deepEqual((await engine.execute(
      'SELECT n IN (SELECT [1,2]) AS ok FROM (SELECT toUInt8(2) AS n)',
    )).rows, [{ ok: 1 }]);
    assert.deepEqual((await engine.execute(
      'SELECT a IN (SELECT [1,2]) AS ok FROM (SELECT [1,2] AS a)',
    )).rows, [{ ok: 1 }]);
    await assert.rejects(engine.execute('SELECT 1 IN (SELECT tuple(1,2))'), /Cannot cast/);
    await assert.rejects(engine.execute('SELECT [1] IN (SELECT 1)'), /Cannot cast/);
    await assert.rejects(engine.execute("SELECT toDate('1970-01-02') IN (SELECT toDecimal32('1.0',1))"), /Cannot cast/);
    await assert.rejects(engine.execute("SELECT toDecimal32('1.0',1) IN (SELECT toDate('1970-01-02'))"), /Cannot cast/);
    await assert.rejects(engine.execute("SELECT 'x' IN (SELECT tuple(1,'x'))"));
  });
});

test('reuses scalar IN sets across rows', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(
      'SELECT count() AS n FROM numbers(10000) WHERE number IN (SELECT number FROM numbers(10000))',
    )).rows, [{ n: 10000n }]);
    assert.deepEqual((await engine.execute(
      'SELECT number FROM numbers(5) WHERE number NOT IN (SELECT number FROM numbers(2)) ORDER BY number',
    )).rows, [{ number: 2n }, { number: 3n }, { number: 4n }]);
    assert.deepEqual((await engine.execute(
      'SELECT count() AS n FROM numbers(5) WHERE number IN (SELECT toUInt8(number) FROM numbers(3))',
    )).rows, [{ n: 3n }]);
    assert.deepEqual((await engine.execute(
      'SELECT count() AS n FROM numbers(10000) WHERE number IN ' +
      '(SELECT toUInt8(number) FROM numbers(10000))',
    )).rows, [{ n: 256n }]);
    assert.deepEqual((await engine.execute(
      'SELECT count() AS n FROM numbers(10000) WHERE CAST(NULL AS Nullable(UInt8)) NOT IN ' +
      '(SELECT toUInt8(number) FROM numbers(10000)) SETTINGS transform_null_in=1',
    )).rows, [{ n: 10000n }]);
  });
});

const nullable = 'CAST(NULL AS Nullable(UInt8))';
const nullMembershipCases = [
  ['NULL IN (NULL)', null, 1, 'Nullable(Nothing)'],
  ['NULL IN (1)', null, 0, 'Nullable(Nothing)'],
  ['NULL GLOBAL IN (NULL)', null, 1, 'Nullable(Nothing)'],
  ['NULL GLOBAL NOT IN (NULL)', null, 0, 'Nullable(Nothing)'],
  ['1 GLOBAL IN (SELECT number FROM numbers(3))', 1, 1, 'UInt8'],
  ['3 GLOBAL NOT IN (1,2)', 1, 1, 'UInt8'],
  [nullable + ' NOT IN (SELECT ' + nullable + ')', null, 0, 'Nullable(UInt8)'],
  [nullable + ' IN (SELECT ' + nullable + ' WHERE 0)', null, 0, 'Nullable(UInt8)'],
  [nullable + ' IN (SELECT [' + nullable + '])', null, 1, 'Nullable(UInt8)'],
  ['1 IN (NULL,2)', 0, 0, 'UInt8'],
  ['tuple(' + nullable + ',1) IN (tuple(' + nullable + ',1))', 0, 1, 'UInt8'],
  ['tuple(' + nullable + ',1) IN ([tuple(' + nullable + ',1)])', 0, 1, 'UInt8'],
  ['tuple(' + nullable + ',1) IN (SELECT ' + nullable + ',1)', 0, 1, 'UInt8'],
  ['tuple(' + nullable + ',1) IN (SELECT tuple(' + nullable + ',1))', 1, 1, 'UInt8'],
  ['tuple(' + nullable + ',1) IN (SELECT [tuple(' + nullable + ',1)])', 1, 1, 'UInt8'],
  ['tuple(' + nullable + ',1) IN (NULL)', 0, 0, 'UInt8'],
  ['tuple(1,' + nullable + ') IN ([' + nullable + '])', 0, 0, 'UInt8'],
  ['tuple(tuple(' + nullable + ',1),2) IN (tuple(tuple(' + nullable + ',1),2))', 1, 1, 'UInt8'],
  ['[' + nullable + '] IN ([' + nullable + '])', 1, 1, 'UInt8'],
];

test('transform_null_in controls nullable membership and its result type', async () => {
  await withEngine(async (engine) => {
    for (const [expression, defaultValue, transformedValue, defaultType] of nullMembershipCases) {
      for (const setting of [0, 1]) {
        const query = 'SELECT ' + expression + ' AS value, toTypeName(' + expression +
          ') AS type SETTINGS transform_null_in=' + setting;
        assert.deepEqual((await engine.execute(query)).rows, [{
          value: setting ? transformedValue : defaultValue,
          type: setting ? 'UInt8' : defaultType,
        }], query);
      }
    }
    const sessionSettings = new Map();
    await engine.execute('SET transform_null_in=1', { sessionSettings });
    assert.deepEqual((await engine.execute('SELECT NULL IN (NULL) AS value', { sessionSettings })).rows, [{ value: 1 }]);
    assert.deepEqual((await engine.execute('SELECT NULL IN (NULL) AS value', {
      querySettings: [{ name: 'transform_null_in', value: '1', important: true }],
    })).rows, [{ value: 1 }]);
  });
});

const invalidMembershipCases = [
  '[1] IN (1)', "1 IN (map('a',1))", nullable + ' IN (SELECT tuple(1,2))',
  '[' + nullable + '] IN (SELECT [1])',
  'tuple(' + nullable + ',1) IN (SELECT tuple(1,' + nullable + '))',
  'tuple(tuple(1,2),3) IN (NULL)', 'tuple(tuple(1,2),3) IN (tuple(NULL,3))',
];

test('membership validates compound types and nested null conversions', async () => {
  await withEngine(async (engine) => {
    const nullableMap = nullable + " IN (SELECT map('a'," + nullable + '))';
    assert.deepEqual((await engine.execute('SELECT ' + nullableMap + ' AS value')).rows, [{ value: null }]);
    await assert.rejects(engine.execute('SELECT ' + nullableMap + ' SETTINGS transform_null_in=1'), /Cannot cast/);
    for (const expression of invalidMembershipCases) {
      for (const setting of [0, 1]) {
        await assert.rejects(engine.execute('SELECT ' + expression + ' SETTINGS transform_null_in=' + setting),
          /Cannot cast|Unsupported types for IN|Type mismatch in IN/, expression);
      }
    }
    await assert.rejects(engine.execute(
      'SELECT CAST(NULL AS Nullable(String)) IN (SELECT tuple(1,2)) SETTINGS transform_null_in=1',
    ), /Cannot cast/);
  });
});

test('invalid compound membership agrees with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, () => {
  for (const expression of invalidMembershipCases) {
    for (const setting of [0, 1]) {
      const query = 'SELECT ' + expression + ' SETTINGS transform_null_in=' + setting;
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--query', query,
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.notEqual(reference.status, 0, query);
    }
  }
});

test('nullable membership agrees with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    for (const setting of [0, 1]) {
      const fields = nullMembershipCases.map(([expression], index) =>
        expression + ' AS c' + index + ', toTypeName(' + expression + ') AS t' + index);
      const query = 'SELECT ' + fields.join(', ') + ' SETTINGS transform_null_in=' + setting;
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--format', 'TSVRaw', '--query', query,
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const row = (await engine.execute(query)).rows[0];
      const actual = nullMembershipCases.flatMap((_item, index) => [row['c' + index] ?? '\\N', row['t' + index]]);
      assert.equal(actual.join('\t'), reference.stdout.trim(), query);
    }
  });
});

const namedMembershipCases = [
  ['in(1,(1,2))', 1, 1, 'UInt8'],
  ['notIn(3,[1,2])', 1, 1, 'UInt8'],
  ['globalIn(2,(1,2))', 1, 1, 'UInt8'],
  ['globalNotIn(2,(1,2))', 0, 0, 'UInt8'],
  ['in(NULL,(NULL,1))', null, 1, 'Nullable(Nothing)'],
  ['notIn(NULL,(NULL,1))', null, 0, 'Nullable(Nothing)'],
  ['nullIn(NULL,(NULL,1))', 0, 1, 'UInt8'],
  ['notNullIn(NULL,(NULL,1))', 1, 0, 'UInt8'],
  ['globalNullIn(NULL,NULL)', 0, 1, 'UInt8'],
  ['globalNotNullIn(NULL,NULL)', 1, 0, 'UInt8'],
  ['in(tuple(1,2),tuple(tuple(1,2),tuple(3,4)))', 1, 1, 'UInt8'],
  ['in(tuple(1,2),[tuple(1,2),tuple(3,4)])', 1, 1, 'UInt8'],
  ['in(1,(SELECT number FROM numbers(3)))', 1, 1, 'UInt8'],
  ['notIn(3,(SELECT number FROM numbers(3)))', 1, 1, 'UInt8'],
  ['nullIn(NULL,(SELECT CAST(NULL AS Nullable(UInt8))))', 0, 1, 'UInt8'],
];

test('named membership functions share IN behavior', async () => {
  await withEngine(async (engine) => {
    for (const [expression, defaultValue, transformedValue, defaultType] of namedMembershipCases) {
      for (const setting of [0, 1]) {
        const query = 'SELECT ' + expression + ' AS value, toTypeName(' + expression +
          ') AS type SETTINGS transform_null_in=' + setting;
        assert.deepEqual((await engine.execute(query)).rows, [{
          value: setting ? transformedValue : defaultValue,
          type: setting ? 'UInt8' : defaultType,
        }], query);
      }
    }
    for (const expression of ['in(1)', 'notIn(1,2,3)', 'nullIn()']) {
      await assert.rejects(engine.execute('SELECT ' + expression), /expects 2 arguments/);
    }
    assert.deepEqual((await engine.execute(
      'SELECT number FROM numbers(4) WHERE in(number,(1,3)) ORDER BY number',
    )).rows, [{ number: 1n }, { number: 3n }]);
    assert.deepEqual((await engine.execute(
      "SELECT in(1,(1,2)), notIn(3,[1,2]), nullIn(NULL,NULL), globalIn(1,tuple(1,2)), in('x',('x','y'))",
    )).columns, [
      'in(1, (1, 2))', 'notIn(3, [1, 2])', 'nullIn(NULL, NULL)', 'globalIn(1, (1, 2))', "in('x', ('x', 'y'))",
    ]);
    await engine.execute('CREATE TABLE t (x UInt8, y UInt8 DEFAULT in(x,(1,2)), ' +
      'z UInt8 DEFAULT notNullIn(CAST(NULL AS Nullable(UInt8)),(NULL,1))) ENGINE=Memory');
    await engine.execute('INSERT INTO t (x) VALUES (1),(3)');
    assert.deepEqual((await engine.execute('SELECT * FROM t ORDER BY x')).rows, [
      { x: 1, y: 1, z: 1 }, { x: 3, y: 0, z: 1 },
    ]);
  });
});

test('IN accepts tables, columns, arrays, and expressions', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE rights (n UInt64) ENGINE=Memory');
    await engine.execute('INSERT INTO rights VALUES (2),(3)');
    assert.deepEqual((await engine.execute(
      'SELECT 2 IN rights AS a, 1 NOT IN default.rights AS b, 2 IN (rights) AS c, ' +
      '2 GLOBAL IN rights AS d, in(2,rights) AS e',
    )).rows, [{ a: 1, b: 1, c: 1, d: 1, e: 1 }]);
    assert.deepEqual((await engine.execute(
      'SELECT 2 IN rights AS a, 2 IN (rights) AS b FROM (SELECT toUInt64(1) AS rights)',
    )).rows, [{ a: 0, b: 0 }]);
    assert.deepEqual((await engine.execute(
      'SELECT 2 IN [1,2] AS a, 2 IN tuple(1,2) AS b, 2 IN 1+1 AS c, ' +
      '(1,2) IN ((1,2)) AS d, [1,2] IN ([1,2]) AS e',
    )).rows, [{ a: 1, b: 1, c: 1, d: 1, e: 1 }]);
    assert.deepEqual((await engine.execute(
      'SELECT arrayMap(x -> x IN (1,2),[1,2,3]) AS a',
    )).rows, [{ a: [1, 1, 0] }]);
    assert.deepEqual((await engine.execute(
      'SELECT 1 IN t AS a, 3 IN t AS b, (1,2) IN t AS c, (1,3) IN t AS d ' +
      'FROM (SELECT tuple(1,2) AS t)',
    )).rows, [{ a: 1, b: 0, c: 1, d: 0 }]);
    assert.deepEqual((await engine.execute(
      'SELECT (1,2) IN arr AS a, (1,3) IN arr AS b FROM (SELECT [tuple(1,2),tuple(3,4)] AS arr)',
    )).rows, [{ a: 1, b: 0 }]);
    assert.deepEqual((await engine.execute(
      'SELECT arrayMap((x,y) -> x IN y,[1,2],[tuple(1,2),tuple(2,3)]) AS a',
    )).rows, [{ a: [1, 1] }]);
  });
});

const columnMembershipCases = [
  ['1', '[1,2]', 1],
  ['toUInt8(1)', '[toUInt16(257)]', 0],
  ['(1,2)', '[tuple(1,2),tuple(3,4)]', 1],
  ['(1,3)', '[tuple(1,2),tuple(3,4)]', 0],
  ['(1,2)', 'NULL', 0],
  ['(1,2)', '[NULL]', 0],
  ['(1,2)', "'(1,2)'", 1],
  ['[1,2]', "['1','2']", 1],
  ['[toUInt8(1)]', "['257']", 1],
  ['[1,2]', '[CAST(NULL AS Nullable(UInt8)),1]', 0],
  ['[CAST(NULL AS Nullable(UInt8))]', '[CAST(NULL AS Nullable(UInt8))]', 1],
  ['tuple(CAST(NULL AS Nullable(UInt8)),1)', 'tuple(CAST(NULL AS Nullable(UInt8)),1)', 0],
  ['[1,2]', 'tuple([1,2],[3])', 1],
  ["'1'", 'tuple([1],[2])', 0],
  ["'[1]'", 'tuple([1],[2])', 1],
  ["'1'", '[[1,2],[3]]', 0],
  ["'[[1,2],[3]]'", '[[1,2],[3]]', 1],
  [nullable, '[1,2]', null],
  [nullable, '[tuple(1,2)]', null],
  [nullable, '[[1,2],[3]]', null],
  [nullable, 'tuple([1,2],[3])', null],
];

const invalidColumnMembershipCases = [
  ['1', "['1','2']"],
  ["'1'", '[1,2]'],
  ['1', 'tuple([1,2],[3])'],
  ['(1,2)', 'tuple([1,2],[3])'],
  ['(1,2)', nullable],
  ['[1,2]', 'NULL'],
  ['[1,2]', "['x','2']"],
  ['(1,2)', "[tuple('1','2')]"],
];

function columnMembershipQuery(operand, rhs) {
  return 'SELECT ' + operand + ' IN rhs AS value FROM (SELECT ' + rhs + ' AS rhs)';
}

test('column IN expressions use ClickHouse type and container rules', async () => {
  await withEngine(async (engine) => {
    for (const [operand, rhs, expected] of columnMembershipCases) {
      const query = columnMembershipQuery(operand, rhs);
      assert.deepEqual((await engine.execute(query)).rows, [{ value: expected }], query);
    }
    for (const [operand, rhs] of invalidColumnMembershipCases) {
      const query = columnMembershipQuery(operand, rhs);
      await assert.rejects(engine.execute(query), undefined, query);
    }
    await assert.rejects(engine.execute(columnMembershipQuery(nullable, "['1','2']") +
      ' SETTINGS transform_null_in=1'));
  });
});

test('column IN rules agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, () => {
  for (const [operand, rhs, expected] of [...columnMembershipCases, ...invalidColumnMembershipCases]) {
    const query = columnMembershipQuery(operand, rhs);
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '1', '--format', 'JSONCompactEachRow', '--query', query,
    ], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(reference.error);
    if (expected === undefined) assert.notEqual(reference.status, 0, query);
    else {
      assert.equal(reference.status, 0, reference.stderr);
      assert.equal(JSON.parse(reference.stdout)[0], expected, query);
    }
  }
});

test('named membership functions agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    for (const setting of [0, 1]) {
      const fields = namedMembershipCases.map(([expression], index) =>
        expression + ' AS c' + index + ', toTypeName(' + expression + ') AS t' + index);
      const query = 'SELECT ' + fields.join(', ') + ' SETTINGS transform_null_in=' + setting;
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--format', 'TSVRaw', '--query', query,
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const row = (await engine.execute(query)).rows[0];
      const actual = namedMembershipCases.flatMap((_item, index) => [row['c' + index] ?? '\\N', row['t' + index]]);
      assert.equal(actual.join('\t'), reference.stdout.trim(), query);
    }
  });
});

test('compound subqueries agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    for (const [expression] of membershipCases) {
      const query = 'SELECT ' + expression + ' AS ok';
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--format', 'TSVRaw', '--query', query,
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.equal(String((await engine.execute(query)).rows[0].ok), reference.stdout.trim(), query);
    }
  });
});
