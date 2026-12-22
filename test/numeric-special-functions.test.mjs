import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';
import { rewriteExactDivision } from '../dist/sql/parser.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-numeric-special-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function native(sql) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4', '-q', sql],
    { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  return result;
}

test('numeric functions preserve promotion, checked division and nulls', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT sqr(toInt8(-20)) AS square, toTypeName(sqr(toInt8(-20))) AS square_type," +
      "avg2(toInt8(-4),toInt8(1)) AS average, midpoint(NULL,toInt8(-3),toInt8(0)) AS middle," +
      "divideExact(toUInt64(10),toInt8(-2)) AS quotient, divideOrNull(1,0) AS safe," +
      "min2(toFloat64('nan'),1) AS minimum,max2(2,1) AS maximum",
    );
    assert.deepEqual(result.rows, [{
      square: 400, square_type: 'Int16', average: -1, middle: -1, quotient: -5n,
      safe: null, minimum: 1, maximum: 2,
    }]);
    for (const expression of [
      'divideExact(toInt8(-128),toInt8(-1))', 'divideExact(toUInt8(255),toInt8(1))',
      'divideExact(1,0)', "divideExact(toDecimal32('1.2',1),toInt64(2147483648))",
      "multiply(toDecimal32('999999999',0),3)",
      "plus(toDecimal128('99999999999999999999999999999999999999',0),toDecimal128('99999999999999999999999999999999999999',0))",
      'sqr(1,2)', "sqr('2')", 'min2(toInt128(1),2)',
      "avg2(toDecimal32('1',0),toInt128(1))", 'midpoint()',
    ]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
    }
  });
});

test('numeric functions agree with ClickHouse', { skip: !binary }, async () => {
  const cases = [
    'sqr(toUInt8(20))', 'sqr(toInt8(-20))', 'sqr(toUInt64(4294967296))',
    'sqr(toFloat32(1.234567))', 'sqr(toBFloat16(1.2345))', "sqr(toDecimal32('1.2',1))",
    'sqr(NULL)', 'sqr(CAST(NULL AS Nullable(Int8)))', 'sqr(toLowCardinality(toInt8(-5)))',
    'avg2(toInt64(-3),toInt64(0))', 'avg2(toInt64(0),toInt64(-3))',
    'avg2(toUInt64(18446744073709551615),toUInt64(18446744073709551615))',
    'avg2(CAST(NULL AS Nullable(Int8)),toFloat64(\'-0\'))',
    "avg2(toFloat64('-0'),toFloat64('-0'))", "midpoint(toFloat64('-0'),toFloat64('-0'),toFloat64('-0'))",
    "avg2(toDecimal32('1.2',1),toDecimal32('2.35',2))",
    'midpoint(NULL,2,4)', 'midpoint(toInt8(-3),toInt8(0),toInt8(0))',
    'midpoint(toInt128(0),toUInt128(1))', 'midpoint(toFloat32(1),toFloat32(2),toFloat32(3))',
    'avg2(toLowCardinality(toInt8(-3)),toInt8(0))',
    'min2(toFloat64(\'nan\'),1)', 'max2(1,toFloat64(\'nan\'))',
    'min2(toDecimal32(\'1.2\',1),2)', 'max2(toInt64(-1),toUInt64(18446744073709551615))',
    'divideExact(toUInt8(128),toInt8(-1))', 'divideExact(toInt128(-1),toUInt256(2))',
    'divideExact(toUInt256(1),toInt8(-1))', 'divideExact(toFloat32(3),toFloat32(2))',
    "divideExact(toDecimal32('3.25',2),toDecimal32('2',0))",
    "divideExact(3,toDecimal32('2.0',1))", 'divideOrNull(1,0)', 'divideOrNull(toInt128(4),toInt128(2))',
    "sqr(toDecimal32('40000',0))", "multiply(toDecimal32('999999999',0),2)",
    "plus(toDecimal32('999999999',0),1)",
    "multiply(toDecimal128('99999999999999999999999999999999999999',0),2)",
    "divideExact(toInt128('170141183460469231731687303715884105727'),toDecimal128('1.0',1))",
    "divideExact(toInt128('-170141183460469231731687303715884105728'),toDecimal128('3.125',3))",
    "divideExact(toInt64(100000000),toDecimal64('100.0',1))",
    "avg2(toLowCardinality(toFloat64('-0')),toLowCardinality(toFloat64('-0')))",
  ];
  await withEngine(async (engine) => {
    for (const expression of cases) {
      const sql = 'SELECT toTypeName(' + expression + ') AS t,' + expression + ' AS v';
      const reference = native(sql + ' FORMAT RowBinary');
      assert.equal(reference.status, 0, expression + ' ' + reference.stderr);
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), reference.stdout, expression);
    }
    for (const expression of [
      'midpoint(toDate(10),toDate(13))', "avg2(toDate(10),toDateTime(13,'UTC'))",
      "midpoint(toDateTime64('2020-01-01 00:00:00.123',3,'UTC'),toTime64('12:34:56.123',3))",
      "midpoint(toTime64('00:00:20.456',3),toTime64('00:00:20.45',2))",
    ]) {
      const sql = 'SELECT toTypeName(' + expression + ') AS t,toString(' + expression + ') AS v';
      const reference = native(sql + ' FORMAT JSONCompactEachRow');
      assert.equal(reference.status, 0, expression + ' ' + reference.stderr);
      const actual = (await engine.execute(sql)).rows[0];
      assert.deepEqual([actual.t, actual.v], JSON.parse(reference.stdout.toString()), expression);
    }
  });
});

test('checked division settings are captured in stored definitions', async () => {
  await withEngine(async (engine) => {
    const sessionSettings = new Map();
    const query = (sql) => engine.execute(sql, { sessionSettings });
    assert.deepEqual((await query('SELECT 5/2 AS v')).rows, [{ v: 2.5 }]);
    assert.deepEqual((await query('SELECT 5/2 AS a,divide(5,2) AS b,divideOrNull(5,2) AS c ' +
      'SETTINGS sql_compatible_division_for_integers=1')).rows, [{ a: 2, b: 2, c: 2.5 }]);
    await query('CREATE VIEW old_division AS SELECT 5/2 AS v');
    await query('SET sql_compatible_division_for_integers=1');
    await query('CREATE VIEW new_division AS SELECT 5/2 AS v,divide(9,2) AS w');
    await query('CREATE FUNCTION checked_half AS x -> x/2');
    assert.deepEqual((await query('SELECT 9/2/2 AS a,1+9/2*3 AS b,9/(4/2) AS c')).rows, [{ a: 2, b: 13, c: 4 }]);
    assert.deepEqual((await query('SELECT * FROM old_division')).rows, [{ v: 2.5 }]);
    await query('SET sql_compatible_division_for_integers=0');
    assert.deepEqual((await query('SELECT * FROM new_division')).rows, [{ v: 2, w: 4 }]);
    assert.deepEqual((await query('SELECT checked_half(5) AS v')).rows, [{ v: 2 }]);
    assert.deepEqual((await query("SELECT toTypeName(5.0/2) AS t,5.0/2 AS v " +
      'SETTINGS sql_compatible_division_for_integers=1')).rows, [{ t: 'Float64', v: 2.5 }]);
  });
});

test('division rewriting respects SQL tokens and precedence', () => {
  assert.equal(rewriteExactDivision("SELECT 'a/b', 9/2/2, 1+9/2*3, 9/(4/2), divide(9/2,2) -- end"),
    "SELECT 'a/b', divideExact(divideExact(9,2),2), 1+divideExact(9,2)*3, divideExact(9,(divideExact(4,2))), divideExact(divideExact(9,2),2) -- end");
  assert.equal(rewriteExactDivision('SELECT 9 /* x */ / /* y */ 2 -- end'),
    'SELECT divideExact(9 /* x */ , /* y */ 2) -- end');
});

test('explain includes the configured division expression', async () => {
  await withEngine(async (engine) => {
    for (const mode of ['AST', 'SYNTAX']) {
      const result = await engine.execute(
        'EXPLAIN ' + mode + ' SELECT 5/2 SETTINGS sql_compatible_division_for_integers=1',
      );
      assert.match(result.rows.map((row) => row.explain).join('\n'), /divideExact/);
    }
  });
});
