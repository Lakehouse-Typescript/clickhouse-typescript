import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-test-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('uniqExact preserves floating point bits and merges multi-argument states', async () => {
  await withEngine(async (engine) => {
    const floats = await engine.execute(
      "SELECT uniqExact(x) AS n FROM (SELECT arrayJoin([toFloat64('0'),toFloat64('-0')," +
      "toFloat64('nan'),toFloat64('nan')]) AS x)",
    );
    assert.deepEqual(floats.rows, [{ n: 3n }]);
    const merged = await engine.execute(
      'SELECT uniqExactMerge(s) AS n FROM (SELECT uniqExactState(toUInt8(number%3),toString(number%2)) AS s ' +
      'FROM numbers(6) GROUP BY number%2)',
    );
    assert.deepEqual(merged.rows, [{ n: 6n }]);
  });
});

test('array aggregates merge nested values and retain distinct floating point bits', async () => {
  await withEngine(async (engine) => {
    const merged = await engine.execute(
      'SELECT groupUniqArrayMerge(s) AS a FROM (SELECT groupUniqArrayState(tuple(number%2,toString(number%2))) AS s ' +
      'FROM numbers(6) GROUP BY number%3)',
    );
    assert.deepEqual(merged.rows, [{ a: [[0, '0'], [1, '1']] }]);
    const floats = await engine.execute(
      "SELECT length(groupUniqArray(x)) AS n FROM (SELECT arrayJoin([toFloat64('0'),toFloat64('-0')," +
      "toFloat64('nan'),toFloat64('nan')]) AS x)",
    );
    assert.deepEqual(floats.rows, [{ n: 3n }]);
  });
});

test('filters the implicit row of a SELECT without FROM', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute('SELECT 1 AS x WHERE 0')).rows, []);
    assert.deepEqual((await engine.execute('SELECT 1 AS x WHERE NULL')).rows, []);
    assert.deepEqual((await engine.execute('SELECT 1 AS x WHERE 1')).rows, [{ x: 1 }]);
  });
});

test('reads enough MergeTree rows for LIMIT with OFFSET', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE events (id UInt64) ENGINE = MergeTree ORDER BY id');
    await engine.execute('INSERT INTO events VALUES (1), (2), (3), (4), (5)');
    const result = await engine.execute('SELECT id FROM events LIMIT 2 OFFSET 2');
    assert.deepEqual(result.rows, [{ id: 3n }, { id: 4n }]);
  });
});

test('toFixedString accepts a constant integer width', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT toTypeName(toFixedString('ab', 4)) AS type");
    assert.deepEqual(result.rows, [{ type: 'FixedString(4)' }]);
    await assert.rejects(engine.execute("SELECT toFixedString('ab', 1.5)"));
    await assert.rejects(engine.execute("SELECT toFixedString('ab', 0)"));
  });
});

test('numeric casts wrap integers and preserve wide values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toUInt8(256) AS a, toInt8(255) AS b, toUInt16(-1) AS c, " +
      "toInt16(3.9) AS d, toUInt64('18446744073709551615') AS e, toFloat32('1.25') AS f",
    );
    assert.deepEqual(result.rows, [{ a: 0, b: -1, c: 65535, d: 3, e: 18446744073709551615n, f: 1.25 }]);
    assert.deepEqual(result.columnTypes, ['UInt8', 'Int8', 'UInt16', 'Int16', 'UInt64', 'Float32']);
    await assert.rejects(engine.execute("SELECT toUInt8('1.5')"));
  });
});

test('wide integer comparisons retain adjacent values above the floating point precision limit', async () => {
  await withEngine(async (engine) => {
    const source = "FROM (SELECT number,CAST(if(number=0,'18446744073709551614'," +
      "if(number=1,'18446744073709551615','18446744073709551613')) AS UInt64) AS k FROM numbers(3))";
    assert.deepEqual((await engine.execute('SELECT number ' + source + ' ORDER BY k')).rows, [
      { number: 2n }, { number: 0n }, { number: 1n },
    ]);
    assert.deepEqual((await engine.execute("SELECT number " + source +
      " WHERE k > toUInt64('18446744073709551614')")).rows, [{ number: 1n }]);
    assert.deepEqual((await engine.execute('SELECT CAST(2 AS Bool) AS positive,CAST(-2 AS Bool) AS negative')).rows,
      [{ positive: true, negative: true }]);
  });
});

test('numeric literal and arithmetic types follow ClickHouse promotion rules', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT toTypeName(1) AS a, toTypeName(-129) AS b, toTypeName(1 + 1) AS c, ' +
      'toTypeName(1 - 2) AS d, toTypeName(1 / 2) AS e, toTypeName(-1 % 2) AS f, ' +
      'toTypeName(toUInt64(1) + 1) AS g, toTypeName(toFloat32(1) * toFloat32(2)) AS h',
    );
    assert.deepEqual(result.rows, [{
      a: 'UInt8', b: 'Int16', c: 'UInt16', d: 'Int16', e: 'Float64',
      f: 'Int16', g: 'UInt64', h: 'Float64',
    }]);
    const wide = await engine.execute('SELECT toUInt64(18446744073709551615) + 1 AS wrapped');
    assert.deepEqual(wide.rows, [{ wrapped: 0n }]);
    assert.deepEqual(
      (await engine.execute("SELECT -toUInt64('18446744073709551615') AS x")).rows,
      [{ x: 1n }],
    );
  });
});

test('resolves chained aliases in projections, filters and grouping', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual(
      (await engine.execute('SELECT 1 AS x, x + 1 AS y, y + 1 AS z WHERE x = 1')).rows,
      [{ x: 1, y: 2, z: 3 }],
    );
    assert.deepEqual(
      (await engine.execute(
        'SELECT number % 2 AS parity, count() AS c FROM numbers(5) GROUP BY parity ORDER BY parity',
      )).rows,
      [{ parity: 0, c: 3n }, { parity: 1, c: 2n }],
    );
    assert.deepEqual(
      (await engine.execute('SELECT number + 1 AS number FROM numbers(4) WHERE number = 2')).rows,
      [{ number: 2n }],
    );
  });
});

test('empty aggregates distinguish nullable values and type defaults', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT sum(number) AS s, avg(number) AS a, min(number) AS m, ' +
      'sum(toNullable(number)) AS ns, avg(toNullable(number)) AS na, min(toNullable(number)) AS nm ' +
      'FROM numbers(0)',
    );
    assert.equal(result.rows[0].s, 0n);
    assert.ok(Number.isNaN(result.rows[0].a));
    assert.deepEqual(result.rows[0], { s: 0n, a: NaN, m: 0n, ns: null, na: null, nm: null });
    assert.deepEqual(result.columnTypes, [
      'UInt64', 'Float64', 'UInt64', 'Nullable(UInt64)', 'Nullable(Float64)', 'Nullable(UInt64)',
    ]);
    assert.deepEqual((await engine.execute(
      'SELECT assumeNotNull(toNullable(toUInt8(7))) AS y',
    )).rows, [{ y: 7 }]);
    await assert.rejects(engine.execute('SELECT assumeNotNull(toUInt8(NULL))'), /non-empty column with type Nothing/);
  });
});

test('CAST supports type names and AS syntax', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT CAST('42' AS UInt64) AS n, CAST(255, 'Int8') AS i, " +
      "CAST(NULL AS Nullable(UInt8)) AS missing, CAST([1, 2] AS Array(UInt64)) AS items, " +
      "CAST('1.25' AS Decimal(9, 2)) AS amount",
    );
    assert.deepEqual(result.rows, [{ n: 42n, i: -1, missing: null, items: [1n, 2n], amount: 125n }]);
    await assert.rejects(engine.execute('SELECT CAST(NULL AS UInt8)'));
  });
});

test('Decimal types retain declared precision and use physical width for values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT CAST('123456.78' AS Decimal(5, 2)) AS a, CAST(1 AS Decimal32(2)) AS b, " +
      "CAST(1 AS Decimal(12, 3)) AS c, CAST(NULL AS Nullable(Decimal(5, 2))) AS d",
    );
    assert.deepEqual(result.columnTypes, ['Decimal(5, 2)', 'Decimal(9, 2)', 'Decimal(12, 3)', 'Nullable(Decimal(5, 2))']);
    assert.deepEqual(result.rows, [{ a: 12345678n, b: 100n, c: 1000n, d: null }]);
    assert.deepEqual((await engine.execute(
      'SELECT toTypeName(CAST(1 AS Decimal(5, 2)) + CAST(1 AS Decimal(7, 3))) AS a, ' +
      'toTypeName(toDecimal64(1, 3)) AS b, toTypeName(CAST([1] AS Array(Decimal(5, 2)))) AS c',
    )).rows, [{ a: 'Decimal(9, 3)', b: 'Decimal(18, 3)', c: 'Array(Decimal(5, 2))' }]);
    await assert.rejects(engine.execute("SELECT CAST('10000000.00' AS Decimal(5, 2))"));
    await assert.rejects(engine.execute('SELECT CAST(1 AS Decimal(2, 3))'));
  });
});

test('Decimal arithmetic and aggregates preserve their result types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT toTypeName(CAST(1 AS Decimal(5, 2)) + toUInt8(1)) AS a, ' +
      'toTypeName(CAST(1 AS Decimal(5, 2)) * CAST(1 AS Decimal(7, 3))) AS b, ' +
      'toTypeName(sum(CAST(1 AS Decimal(5, 2)))) AS c, ' +
      'toTypeName(if(1, CAST(1 AS Decimal(5, 2)), CAST(2 AS Decimal(6, 2)))) AS d, ' +
      'toTypeName(if(1, CAST(1 AS Decimal(5, 2)), toUInt64(2))) AS e',
    );
    assert.deepEqual(result.rows, [{ a: 'Decimal(5, 2)', b: 'Decimal(9, 5)', c: 'Decimal(38, 2)', d: 'Decimal(5, 2)', e: 'Decimal(38, 2)' }]);
    await assert.rejects(engine.execute('SELECT CAST(1 AS Decimal(5, 2)) / CAST(1 AS Decimal(7, 3))'));
    await assert.rejects(engine.execute('SELECT CAST(1 AS Decimal(5, 2)) % CAST(1 AS Decimal(7, 3))'));
  });
});

test('Dynamic casts retain Decimal types and scaled values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT dynamicType(CAST(CAST('1.25' AS Decimal(5, 2)) AS Dynamic)) AS type, " +
      "toString(dynamicElement(CAST(CAST('1.25' AS Decimal(5, 2)) AS Dynamic), 'Decimal(5,2)')) AS value, " +
      'dynamicType(CAST(toNullable(toUInt8(1)) AS Dynamic)) AS nullable, dynamicType(CAST(NULL AS Dynamic)) AS missing',
    );
    assert.deepEqual(result.rows, [{ type: 'Decimal(5, 2)', value: '1.25', nullable: 'UInt8', missing: 'None' }]);
  });
});

test('Decimal arithmetic follows integer and floating point promotion', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toTypeName(CAST(1 AS Decimal(5, 2)) + 1) AS a, " +
      "toTypeName(CAST(1 AS Decimal(5, 2)) + 1.5) AS b, " +
      "CAST('1.25' AS Decimal(5, 2)) + toFloat64(0.5) AS c, " +
      "CAST('1.25' AS Decimal(5, 2)) / 2 AS d, " +
      "CAST('1.25' AS Decimal(5, 2)) > 1.2 AS e",
    );
    assert.deepEqual(result.rows, [{ a: 'Decimal(5, 2)', b: 'Float64', c: 1.75, d: 62n, e: 1 }]);
    assert.deepEqual(result.columnTypes, ['String', 'String', 'Float64', 'Decimal(5, 2)', 'UInt8']);
  });
});

test('SQL predicates return UInt8 values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT 1 = 1 AS a, 2 < 1 AS b, 2 BETWEEN 1 AND 3 AS c, 2 NOT BETWEEN 1 AND 3 AS d, " +
      "2 IN (1, 2) AS e, 1 AND 0 AS f, NOT 0 AS g, 'abc' LIKE 'a%' AS h, NULL IS NULL AS i",
    );
    assert.deepEqual(result.rows, [{ a: 1, b: 0, c: 1, d: 0, e: 1, f: 0, g: 1, h: 1, i: 1 }]);
    assert.deepEqual(result.columnTypes, Array(9).fill('UInt8'));
  });
});

test('Predicate functions return UInt8 values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT has([1], 1) AS a, empty('') AS b, notEmpty([1]) AS c, isNull(NULL) AS d, " +
      "isNotNull(1) AS e, arrayExists(x -> x > 0, [1]) AS f, arrayAll(x -> x > 0, [0]) AS g, " +
      "mapContains(map('a', 1), 'a') AS h",
    );
    assert.deepEqual(result.rows, [{ a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 0, h: 1 }]);
    assert.deepEqual(result.columnTypes, Array(8).fill('UInt8'));
  });
});

test('MergeTree sorting keys accept tuple syntax', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE unsorted (id UInt8) ENGINE = MergeTree ORDER BY tuple()');
    await engine.execute('INSERT INTO unsorted VALUES (2), (1)');
    assert.deepEqual((await engine.execute('SELECT id FROM unsorted ORDER BY id')).rows, [{ id: 1 }, { id: 2 }]);
    await engine.execute('CREATE TABLE sorted (a UInt8, b UInt8) ENGINE = MergeTree ORDER BY tuple(a, b)');
    await engine.execute('INSERT INTO sorted VALUES (2, 1), (1, 2)');
    assert.deepEqual((await engine.execute('SELECT a, b FROM sorted ORDER BY a, b')).rows, [{ a: 1, b: 2 }, { a: 2, b: 1 }]);
  });
});

test('Nullable predicates preserve NULL and ignore NULL membership candidates', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT NULL IN (NULL) AS a, toNullable(CAST(NULL AS Nullable(UInt8))) IN (1, 2) AS b, ' +
      '1 IN (NULL, 2) AS c, NULL = 1 AS d, NULL AND 1 AS e, NOT NULL AS f, ' +
      'toTypeName(NULL = 1) AS g, toTypeName(NULL AND 1) AS h, toTypeName(NOT NULL) AS i',
    );
    assert.deepEqual(result.rows, [{
      a: null, b: null, c: 0, d: null, e: null, f: null,
      g: 'Nullable(Nothing)', h: 'Nullable(UInt8)', i: 'Nullable(Nothing)',
    }]);
    assert.deepEqual(result.columnTypes?.slice(0, 6), [
      'Nullable(Nothing)', 'Nullable(UInt8)', 'UInt8', 'Nullable(Nothing)', 'Nullable(UInt8)', 'Nullable(Nothing)',
    ]);
  });
});

test('infers long logical expressions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-inference-'));
  try {
    const script = `
      import { ClickHouseEngine, MergeTreeStore } from './dist/index.js';
      const store = new MergeTreeStore(process.argv[1]);
      await store.open();
      const expression = Array(30).fill('1').join(' AND ');
      const result = await new ClickHouseEngine(store).execute('SELECT toTypeName(' + expression + ') AS type');
      process.stdout.write(result.rows[0].type);
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, root], {
      encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, 'UInt8');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('integer division and remainder follow ClickHouse types and signs', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT intDiv(-7, 2) AS a, intDiv(7, -2) AS b, intDivOrZero(1, 0) AS c, ' +
      'intDivOrNull(toInt8(-128), toInt8(-1)) AS d, modulo(-7, 2) AS e, ' +
      'gcd(-12, 18) AS f, lcm(-12, -18) AS g, intDiv(toFloat64(7.9), 2) AS h',
    );
    assert.deepEqual(result.rows, [{ a: -3, b: -3, c: 0, d: null, e: -1, f: 6, g: 36, h: 3n }]);
    await assert.rejects(engine.execute('SELECT intDiv(1, 0)'));
    await assert.rejects(engine.execute('SELECT intDiv(toInt8(-128), toInt8(-1))'));
    await assert.rejects(engine.execute('SELECT gcd(0, 4)'));
    assert.deepEqual((await engine.execute('SELECT arrayEnumerate([4, 5]) AS a')).rows, [{ a: [1, 2] }]);
  });
});

test('parses query and session settings with equals signs', async () => {
  await withEngine(async (engine) => {
    const sessionSettings = new Map();
    await engine.execute('SET join_use_nulls = 1', { sessionSettings });
    assert.equal(sessionSettings.get('join_use_nulls'), '1');
    const query = 'SELECT a, b FROM (SELECT 1 AS a) AS l LEFT JOIN (SELECT 2 AS b) AS r ON a = b';
    assert.deepEqual((await engine.execute(query, { sessionSettings })).rows, [{ a: 1, b: null }]);
    assert.deepEqual((await engine.execute(query + ' SETTINGS join_use_nulls = 0', { sessionSettings })).rows, [{ a: 1, b: 0 }]);
    assert.deepEqual((await engine.execute(query, { sessionSettings })).rows, [{ a: 1, b: null }]);
    await engine.execute('CREATE TABLE settings_test (n UInt8) ENGINE = MergeTree ORDER BY n');
    await engine.execute('INSERT INTO settings_test VALUES (1 + 1) SETTINGS input_format_values_interpret_expressions = 1');
    assert.deepEqual((await engine.execute('SELECT n FROM settings_test')).rows, [{ n: 2 }]);
    await assert.rejects(engine.execute('SET join_use_nulls 1', { sessionSettings }));
  });
});

test('set operators follow table sources and preserve duplicates', async () => {
  await withEngine(async (engine) => {
    const left = 'SELECT number % 2 AS n FROM numbers(4)';
    const right = 'SELECT number % 2 AS n FROM numbers(1)';
    assert.deepEqual((await engine.execute(left + ' INTERSECT DISTINCT ' + right)).rows, [{ n: 0 }]);
    assert.deepEqual((await engine.execute(left + ' INTERSECT ALL ' + right)).rows, [{ n: 0 }]);
    assert.deepEqual((await engine.execute(left + ' EXCEPT DISTINCT ' + right)).rows, [{ n: 1 }]);
    assert.deepEqual((await engine.execute(left + ' EXCEPT ' + right)).rows, [{ n: 1 }, { n: 0 }, { n: 1 }]);
    assert.deepEqual((await engine.execute(left + ' EXCEPT ALL ' + right)).rows, [{ n: 1 }, { n: 0 }, { n: 1 }]);
  });
});

test('arrayJoin expands rows before filtering and grouping', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE arrays (id UInt8, items Array(UInt8)) ENGINE = MergeTree ORDER BY id');
    await engine.execute('INSERT INTO arrays VALUES (1, [1, 2]), (2, []), (3, [3])');
    assert.deepEqual((await engine.execute(
      'SELECT id, arrayJoin(items) AS item FROM arrays WHERE item > 1 ORDER BY id, item',
    )).rows, [{ id: 1, item: 2 }, { id: 3, item: 3 }]);
    assert.deepEqual((await engine.execute(
      'SELECT id FROM arrays WHERE arrayJoin(items) > 1 ORDER BY id',
    )).rows, [{ id: 1 }, { id: 3 }]);
    assert.deepEqual((await engine.execute(
      'SELECT arrayJoin(items) AS item, count() AS n FROM arrays GROUP BY item ORDER BY item',
    )).rows, [{ item: 1, n: 1n }, { item: 2, n: 1n }, { item: 3, n: 1n }]);
    assert.deepEqual((await engine.execute(
      'SELECT arrayJoin([1, 2]) AS x, arrayJoin([1, 2]) AS y ORDER BY x',
    )).rows, [{ x: 1, y: 1 }, { x: 2, y: 2 }]);
    assert.deepEqual((await engine.execute(
      'SELECT arrayJoin([1, 2]) AS x, arrayJoin([x, x + 1]) AS y ORDER BY x, y',
    )).rows, [{ x: 1, y: 1 }, { x: 1, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 3 }]);
    assert.deepEqual((await engine.execute(
      'SELECT arrayJoin(arrayJoin([[1, 2], [3]])) AS x ORDER BY x',
    )).rows, [{ x: 1 }, { x: 2 }, { x: 3 }]);
    assert.deepEqual((await engine.execute(
      "SELECT tupleElement(arrayJoin(map('a', 1, 'b', 2)), 'keys') AS k",
    )).rows, [{ k: 'a' }, { k: 'b' }]);
    assert.deepEqual((await engine.execute(
      "SELECT toTypeName(arrayJoin(map('a', 1))) AS t",
    )).rows, [{ t: 'Tuple(\n    keys String,\n    `values` UInt8)' }]);
    await assert.rejects(engine.execute('SELECT arrayJoin(1) AS x'));
    await assert.rejects(engine.execute('SELECT arrayJoin() AS x'));
    await assert.rejects(engine.execute('SELECT arrayJoin([]) AS x'));
    assert.deepEqual((await engine.execute('SELECT count(arrayJoin([])) AS n FROM numbers(3)')).rows, [{ n: 0n }]);
  });
});

test('INSERT settings precede VALUES, FORMAT and SELECT', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE incoming (n Nullable(UInt8)) ENGINE = MergeTree ORDER BY tuple()');
    await engine.execute('INSERT INTO incoming SETTINGS input_format_values_interpret_expressions = 1 VALUES (1 + 1)');
    await assert.rejects(engine.execute(
      'INSERT INTO incoming SETTINGS input_format_values_interpret_expressions = 0 VALUES (1 + 1)',
    ));
    await engine.execute('INSERT INTO incoming SETTINGS input_format_values_interpret_expressions = 1 FORMAT Values', {
      inputData: '(2 + 1), (4)',
    });
    await engine.execute(
      'INSERT INTO incoming SETTINGS join_use_nulls = 1 SELECT b FROM ' +
      '(SELECT 1 AS a) AS l LEFT JOIN (SELECT 2 AS b) AS r ON a = b',
    );
    assert.deepEqual((await engine.execute('SELECT n FROM incoming ORDER BY n')).rows, [
      { n: 2 }, { n: 3 }, { n: 4 }, { n: null },
    ]);
  });
});

test('sorts nulls and NaN according to NULLS placement', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT if(number = 1, NULL, toInt8(number)) AS x FROM numbers(3) ORDER BY x';
    assert.deepEqual((await engine.execute(query)).rows, [{ x: 0 }, { x: 2 }, { x: null }]);
    assert.deepEqual((await engine.execute(query + ' DESC')).rows, [{ x: 2 }, { x: 0 }, { x: null }]);
    assert.deepEqual((await engine.execute(query + ' NULLS FIRST')).rows, [{ x: null }, { x: 0 }, { x: 2 }]);
    assert.deepEqual((await engine.execute(query + ' DESC NULLS FIRST')).rows, [{ x: null }, { x: 2 }, { x: 0 }]);
    const special = "SELECT number FROM numbers(5) ORDER BY multiIf(number = 0, CAST(NULL AS Nullable(Float64)), " +
      "number = 1, toFloat64('nan'), number = 2, toFloat64('inf'), number = 3, toFloat64('-inf'), toFloat64(0))";
    for (const [order, expected] of [
      ['', [3n, 4n, 2n, 1n, 0n]], [' DESC', [2n, 4n, 3n, 1n, 0n]],
      [' NULLS FIRST', [0n, 1n, 3n, 4n, 2n]], [' DESC NULLS FIRST', [0n, 1n, 2n, 4n, 3n]],
    ]) {
      assert.deepEqual((await engine.execute(special + order)).rows.map((row) => row.number), expected);
    }
    await assert.rejects(engine.execute(query + ' NULLS MIDDLE'));
  });
});

test('streams limited array joins over numbers', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT number, arrayJoin([1, 2]) AS x FROM numbers()';
    assert.deepEqual((await engine.execute(query + ' LIMIT 3')).rows, [
      { number: 0n, x: 1 }, { number: 0n, x: 2 }, { number: 1n, x: 1 },
    ]);
    assert.deepEqual((await engine.execute(query + ' WHERE x = 2 LIMIT 2 OFFSET 1')).rows, [
      { number: 1n, x: 2 }, { number: 2n, x: 2 },
    ]);
    assert.deepEqual((await engine.execute('SELECT number, x FROM numbers() ARRAY JOIN [1, 2] AS x LIMIT 3')).rows, [
      { number: 0n, x: 1 }, { number: 0n, x: 2 }, { number: 1n, x: 1 },
    ]);
    assert.deepEqual((await engine.execute(
      'SELECT number FROM numbers() ARRAY JOIN CAST([] AS Array(UInt8)) AS x LIMIT 1',
    )).rows, []);
    await assert.rejects(engine.execute(query + ' ORDER BY number LIMIT 3'));
  });
});

test('If composes with state, merge and simple state suffixes', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(
      'SELECT sumMerge(s) AS n, toTypeName(sumMergeState(s)) AS t FROM ' +
      '(SELECT sumStateIf(if(number%2=0,NULL,number),number<4) AS s FROM numbers(5))',
    )).rows, [{ n: 4n, t: 'AggregateFunction(sum, UInt64)' }]);
    assert.deepEqual((await engine.execute(
      'SELECT toTypeName(argMaxStateIf(toNullable(number),toNullable(number),number>1)) AS t FROM numbers(3)',
    )).rows, [{ t: 'AggregateFunction(argMax, UInt64, UInt64)' }]);
    assert.deepEqual((await engine.execute(
      'SELECT sumMerge(s) AS n, toTypeName(sumMergeState(s)) AS t FROM ' +
      '(SELECT sumStateIf(number,number%2=0) AS s FROM numbers(5))',
    )).rows, [{ n: 6n, t: 'AggregateFunction(sum, UInt64)' }]);
    assert.deepEqual((await engine.execute(
      'SELECT sumMergeIf(s,number%2=0) AS n, toTypeName(sumMergeStateIf(s,number%2=0)) AS t FROM ' +
      '(SELECT number,sumState(number) AS s FROM numbers(5) GROUP BY number)',
    )).rows, [{ n: 6n, t: 'AggregateFunction(sum, UInt64)' }]);
    assert.deepEqual((await engine.execute(
      'SELECT sumIfMerge(s) AS n FROM ' +
      '(SELECT sumIfStateIf(number,number%2=0,number>1) AS s FROM numbers(5))',
    )).rows, [{ n: 6n }]);
    assert.deepEqual((await engine.execute(
      'SELECT toTypeName(sumStateIf(number,NULL)) AS a, ' +
      'toTypeName(sumSimpleStateIf(number,number>1)) AS b FROM numbers(3)',
    )).rows, [{ a: 'AggregateFunction(sum, UInt64)', b: 'SimpleAggregateFunction(sum, UInt64)' }]);
    assert.deepEqual((await engine.execute(
      'SELECT argMaxMergeIf(s,number>9) AS a, toTypeName(argMaxMergeIf(s,number>9)) AS t FROM ' +
      '(SELECT number,argMaxState(number,toNullable(number)) AS s FROM numbers(3) GROUP BY number)',
    )).rows, [{ a: null, t: 'Nullable(UInt64)' }]);
    await assert.rejects(engine.execute('SELECT sumStateIf(number,toUInt16(1)) FROM numbers(3)'));
  });
});

test('ordinary aggregate states preserve nullable ClickHouse encoding', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT sumState(toNullable(number)) AS s, minState(toNullable(number)) AS m, ' +
      'argMaxState(number,toNullable(number)) AS a, ' +
      'sumState(CAST(NULL AS Nullable(UInt64))) AS empty, ' +
      'toTypeName(argMaxState(number,toNullable(number))) AS t FROM numbers(3)',
    );
    const row = result.rows[0];
    assert.equal(Buffer.from(row.s).toString('hex'), '010300000000000000');
    assert.equal(Buffer.from(row.m).toString('hex'), '01010000000000000000');
    assert.equal(Buffer.from(row.a).toString('hex'), '01010200000000000000010200000000000000');
    assert.equal(Buffer.from(row.empty).toString('hex'), '00');
    assert.equal(row.t, 'AggregateFunction(argMax, UInt64, Nullable(UInt64))');
    assert.deepEqual((await engine.execute(
      'SELECT sumMerge(s) AS n FROM (SELECT sumState(toNullable(number)) AS s FROM numbers(3))',
    )).rows, [{ n: 3n }]);
    assert.deepEqual((await engine.execute(
      'SELECT toTypeName(toLowCardinality(toNullable(toUInt64(1)))) AS a, ' +
      'toTypeName(minState(toLowCardinality(toNullable(number)))) AS b, ' +
      'toTypeName(sumIfState(number,toLowCardinality(number>0))) AS c, ' +
      'min(toLowCardinality(number)) AS n FROM numbers(3)',
    )).rows, [{
      a: 'LowCardinality(Nullable(UInt64))', b: 'AggregateFunction(min, Nullable(UInt64))',
      c: 'AggregateFunction(sumIf, UInt64, UInt8)', n: 0n,
    }]);
    await assert.rejects(engine.execute('SELECT toLowCardinality(NULL)'));
    await assert.rejects(engine.execute('SELECT toLowCardinality([1,2])'));
  });
});

test('conditional aggregates support nullable conditions and mergeable states', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(
      'SELECT minIf(number,number%2=0) AS a, maxIf(number,number%2=0) AS b, ' +
      'argMaxIf(number,number,number%2=0) AS c, uniqExactIf(number,number%2=0) AS d, ' +
      'groupArrayIf(number,number%2=0) AS e, countIf(number,number%2=0) AS f ' +
      'FROM numbers(5)',
    )).rows, [{ a: 0n, b: 4n, c: 4n, d: 3n, e: [0n,2n,4n], f: 3n }]);
    assert.deepEqual((await engine.execute(
      'SELECT minIf(toNullable(number),NULL) AS a, groupArrayIf(number,NULL) AS b, ' +
      'countIf(toNullable(number%2=0)) AS c FROM numbers(5)',
    )).rows, [{ a: null, b: [], c: 3n }]);
    assert.deepEqual((await engine.execute(
      'SELECT minIfMerge(s) AS a, toTypeName(minIfMerge(s)) AS t FROM ' +
      '(SELECT minIfState(number,number%2=0) AS s FROM numbers(5))',
    )).rows, [{ a: 0n, t: 'UInt64' }]);
    assert.deepEqual((await engine.execute(
      'SELECT toTypeName(argMaxIfState(number,number,number%2=0)) AS t FROM numbers(3)',
    )).rows, [{ t: 'AggregateFunction(argMaxIf, UInt64, UInt64, UInt8)' }]);
    const states = await engine.execute(
      'SELECT minIfState(toNullable(number),number%2=0) AS m, ' +
      'sumIfState(toNullable(number),number%2=0) AS s, ' +
      'countIfState(toNullable(number>1)) AS c, ' +
      'minIfState(CAST(NULL AS Nullable(UInt64)),number%2=0) AS empty FROM numbers(5)',
    );
    assert.equal(Buffer.from(states.rows[0].m).toString('hex'), '01010000000000000000');
    assert.equal(Buffer.from(states.rows[0].s).toString('hex'), '010600000000000000');
    assert.equal(Buffer.from(states.rows[0].c).toString('hex'), '0103');
    assert.equal(Buffer.from(states.rows[0].empty).toString('hex'), '00');
    const empty = await engine.execute(
      'SELECT avgIfMerge(a) AS a, avgIfMerge(b) AS b, sumIfMerge(c) AS c FROM ' +
      '(SELECT avgIfState(number,number>9) AS a, avgIfState(toNullable(number),number>9) AS b, ' +
      'sumIfState(toNullable(number),number>9) AS c FROM numbers(3))',
    );
    assert.ok(Number.isNaN(empty.rows[0].a));
    assert.equal(empty.rows[0].b, null);
    assert.equal(empty.rows[0].c, null);
    assert.deepEqual((await engine.execute(
      'SELECT argMaxIf(number,toNullable(number),number>9) AS a, ' +
      'toTypeName(argMaxIf(number,toNullable(number),number>9)) AS t FROM numbers(3)',
    )).rows, [{ a: null, t: 'Nullable(UInt64)' }]);
    assert.deepEqual((await engine.execute(
      'SELECT groupArrayIf(toNullable(number),number%2=0) AS a, ' +
      'toTypeName(groupUniqArrayIf(toNullable(number),number>9)) AS t, ' +
      'groupArrayIf(NULL,number>9) AS n FROM numbers(3)',
    )).rows, [{ a: [0n,2n], t: 'Array(UInt64)', n: null }]);
    await assert.rejects(engine.execute('SELECT minIf(1,toUInt16(1))'));
    await assert.rejects(engine.execute('SELECT argMaxIf(1,1)'));
  });
});

test('array indexing handles index arrays, nullable indexes and wide integers', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayElement([10,20,30],[1,3,0,-1,-4]) AS a, ' +
      'arrayElement([10,20],[toNullable(1),NULL]) AS b, ' +
      'arrayElement([1,2],toUInt64(18446744073709551615)) AS c, ' +
      'arrayElement([1,2],CAST(NULL AS Nullable(Int32))) AS d, ' +
      'toTypeName(arrayElement([1,2],NULL)) AS e, ' +
      'toTypeName(arrayElement([1,2],toNullable(1))) AS f, ' +
      "arrayElement([tuple(1,'a')],[toNullable(1),NULL]) AS g",
    );
    assert.deepEqual(result.rows, [{ a: [10,30,0,30,0], b: [10,null], c: 0, d: null,
      e: 'Nullable(Nothing)', f: 'Nullable(UInt8)', g: [[1,'a'],null] }]);
    assert.deepEqual(result.columnTypes?.slice(0, 4), [
      'Array(UInt8)', 'Array(Nullable(UInt8))', 'UInt8', 'Nullable(UInt8)',
    ]);
    assert.equal(result.columnTypes?.[6], 'Array(Nullable(Tuple(UInt8, String)))');
    await assert.rejects(engine.execute('SELECT arrayElement([1,2],[1.5])'));
    await assert.rejects(engine.execute('SELECT arrayElement([1,2],[NULL])'));
    await assert.rejects(engine.execute('SELECT arrayElement([1,2],toUInt128(1))'));
    await assert.rejects(engine.execute('SELECT arrayCount([NULL,1,0])'));
    await assert.rejects(engine.execute('SELECT arrayExists([toUInt16(1)])'));
    await assert.rejects(engine.execute('SELECT arrayAll(x -> toInt8(x),[1])'));
    assert.deepEqual((await engine.execute(
      'SELECT arrayCount(x -> x,[NULL,1,0]) AS a, arrayExists(x -> x,[NULL,0]) AS b, ' +
      'arrayAll(x -> x,[NULL,1]) AS c, arrayCount([toBool(1)]) AS d',
    )).rows, [{ a: 1n, b: 0, c: 0, d: 1n }]);
  });
});

test('range preserves integer types and supports signed steps', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT range(5) AS a, range(2, 7, 2) AS b, range(-2, 3) AS c, ' +
      'range(5, 2, -1) AS d, range(5, 2) AS e, range(toUInt64(3)) AS f, ' +
      'toTypeName(range(toInt8(1), toUInt8(3))) AS t, range(NULL, 3) AS missing',
    );
    assert.deepEqual(result.rows, [{
      a: [0, 1, 2, 3, 4], b: [2, 4, 6], c: [-2, -1, 0, 1, 2], d: [5, 4, 3],
      e: [], f: [0n, 1n, 2n], t: 'Array(Int16)', missing: null,
    }]);
    assert.deepEqual(result.columnTypes?.slice(0, 6), [
      'Array(UInt8)', 'Array(UInt8)', 'Array(Int16)', 'Array(Int16)', 'Array(UInt8)', 'Array(UInt64)',
    ]);
    assert.deepEqual((await engine.execute(
      "SELECT toBool('YES') AS a, toBool('off') AS b, toBool(2) AS c, toBool(NULL) AS d",
    )).rows, [{ a: true, b: false, c: true, d: null }]);
    await assert.rejects(engine.execute("SELECT toBool('perhaps')"));
    await assert.rejects(engine.execute('SELECT range(3) SETTINGS function_range_max_elements_in_block = 2'));
    await assert.rejects(engine.execute('SELECT range(-1)'));
    await assert.rejects(engine.execute('SELECT range(1, 5, 0)'));
    await assert.rejects(engine.execute('SELECT range(1.5)'));
    await assert.rejects(engine.execute('SELECT range(CAST(NULL AS Nullable(UInt8)))'));
    await assert.rejects(engine.execute('SELECT range(toUInt64(0), toInt8(3))'));
    assert.deepEqual((await engine.execute('SELECT arrayJoin(range(3)) AS n')).rows, [{ n: 0 }, { n: 1 }, { n: 2 }]);
  });
});

test('supports numbers_mt and zero table functions', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute('SELECT number FROM numbers_mt(3, 5, 2)')).rows, [
      { number: 3n }, { number: 5n }, { number: 7n },
    ]);
    assert.deepEqual((await engine.execute('SELECT zero FROM zeros_mt(3)')).rows, [
      { zero: 0 }, { zero: 0 }, { zero: 0 },
    ]);
    assert.deepEqual((await engine.execute('SELECT zero FROM system.zeros LIMIT 2')).rows, [{ zero: 0 }, { zero: 0 }]);
    assert.deepEqual((await engine.execute('SELECT number FROM system.numbers_mt LIMIT 2')).rows, [
      { number: 0n }, { number: 1n },
    ]);
    await assert.rejects(engine.execute('SELECT * FROM zeros(1, 2)'));
  });
});

test('range limits follow query, session and transport settings', async () => {
  await withEngine(async (engine) => {
    const setting = 'function_range_max_elements_in_block';
    const sessionSettings = new Map();
    const defaults = await engine.execute("SELECT getSetting('function_range_max_elements_in_block') AS n, " +
      "toTypeName(getSetting('function_range_max_elements_in_block')) AS t");
    assert.deepEqual(defaults.rows, [{ n: 500000000, t: 'UInt32' }]);
    await engine.execute(`SET ${setting} = 2`, { sessionSettings });
    await assert.rejects(engine.execute('SELECT range(3)', { sessionSettings }));
    assert.deepEqual((await engine.execute(
      `SELECT range(3) AS r, getSetting('${setting}') AS n SETTINGS ${setting} = 3`, { sessionSettings },
    )).rows, [{ r: [0, 1, 2], n: 3 }]);
    await assert.rejects(engine.execute('SELECT range(3)', {
      querySettings: [{ name: setting, value: '2', important: true }],
    }));
    await assert.rejects(engine.execute(
      `SELECT range(toUInt8(number)) AS r FROM numbers(3) SETTINGS ${setting} = 2`,
    ));
    const blocks = `SELECT range(toUInt8(number)) AS r FROM numbers(4) SETTINGS ${setting} = 5, max_block_size = 2`;
    assert.deepEqual((await engine.execute(blocks)).rows, [{ r: [] }, { r: [0] }, { r: [0, 1] }, { r: [0, 1, 2] }]);
    await assert.rejects(engine.execute(blocks.replace(`${setting} = 5`, `${setting} = 4`)));
    assert.deepEqual((await engine.execute(
      `SELECT range(toUInt8(2 + number % 1)) AS r FROM numbers(6) WHERE number % 2 = 0 ` +
      `SETTINGS ${setting} = 2, max_block_size = 2`,
    )).rows, [{ r: [0, 1] }, { r: [0, 1] }, { r: [0, 1] }]);
    assert.deepEqual((await engine.execute(
      `SELECT range(3) AS a, range(3) AS b FROM numbers(3) SETTINGS ${setting} = 3`,
    )).rows, Array(3).fill({ a: [0, 1, 2], b: [0, 1, 2] }));
    await assert.rejects(engine.execute(`SELECT range(0) SETTINGS ${setting} = -1`));
    await assert.rejects(engine.execute('SELECT 1 SETTINGS max_block_size = 0'));
    await assert.rejects(engine.execute("SELECT getSetting('unknown_setting')"));
  });
});
