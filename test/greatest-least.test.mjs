import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-greatest-least-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const cases = [
  ['greatest(toUInt64(1),toInt8(-1))', 'Int128', 1n],
  ['least(toUInt64(1),toInt8(-1))', 'Int128', -1n],
  ['greatest(toUInt64(1),toInt64(-1))', 'UInt64', 1n],
  ['least(toUInt64(1),toInt64(-1))', 'Int64', -1n],
  ['greatest(toInt64(-1),toUInt64(3))', 'UInt64', 3n],
  ['least(toInt64(-1),toUInt64(3))', 'Int64', -1n],
  ['greatest(toFloat32(1.5),toInt32(2))', 'Float64', 2],
  ['least(toFloat32(1.5),toInt16(2))', 'Float32', 1.5],
  ["greatest(toDecimal32('1.25',2),toUInt64(3))", 'Decimal(9, 2)', 300n],
  ["least(toDecimal32('1.25',2),toInt64(-2))", 'Decimal(9, 2)', -200n],
  ["greatest(toDecimal32('1.25',2),toDecimal64('2.5',1))", 'Decimal(18, 2)', 250n],
  ["least(toDecimal32('1.25',2),toFloat32(1.5))", 'Float64', 1.25],
  ["greatest(toFloat32(1.5),toDecimal32('1.25',2))", 'Float64', 1.5],
  ['greatest(true,false)', 'UInt8', 1],
  ['greatest(NULL,toUInt8(3))', 'Nullable(UInt8)', 3],
  ['least(CAST(NULL AS Nullable(Decimal(9,2))),toUInt64(3))', 'Nullable(Decimal(38, 2))', 300n],
  ["greatest(toDecimal32('1.25',2),toUInt64(3),toInt8(-1))", 'Decimal(38, 2)', 300n],
];

const structures = [
  ['greatest([1,NULL],[1,2])', 'Array(Nullable(UInt8))', '[1,2]'],
  ['least([1,NULL],[1,2])', 'Array(Nullable(UInt8))', '[1,2]'],
  ['greatest([NULL,2],[1,3])', 'Array(Nullable(UInt8))', '[1,3]'],
  ['least([NULL,2],[1,3])', 'Array(Nullable(UInt8))', '[1,3]'],
  ["greatest([toFloat64(1),toFloat64(2)],[toFloat64(2),toFloat64('nan')])", 'Array(Float64)', '[2,nan]'],
  ["least([toFloat64(1),toFloat64(2)],[toFloat64(2),toFloat64('nan')])", 'Array(Float64)', '[1,2]'],
  [
    "greatest([toDate('2024-01-01')],[toDateTime64('2023-12-31 23:59:59.123',3,'UTC')])",
    "Array(DateTime64(3, 'UTC'))", "['2024-01-01 00:00:00.000']",
  ],
  [
    "least([toDateTime64('2024-01-01 00:00:00.123',3,'UTC')],[toDateTime64('2024-01-01 00:00:00.1234',4,'UTC')])",
    "Array(DateTime64(4, 'UTC'))", "['2024-01-01 00:00:00.1230']",
  ],
  [
    "greatest(tuple(toDate('2024-01-01'),1),tuple(toDateTime64('2023-12-31 23:59:59.123',3,'UTC'),2))",
    "Tuple(DateTime64(3, 'UTC'), UInt8)", "('2024-01-01 00:00:00.000',1)",
  ],
];

test('least and greatest promote numeric values and preserve decimal scales', async () => {
  await withEngine(async (engine) => {
    for (const [expression, type, value] of cases) {
      const [row] = (await engine.execute(`SELECT toTypeName(${expression}) AS t,${expression} AS v`)).rows;
      assert.deepEqual(row, { t: type, v: value }, expression);
    }
    await assert.rejects(engine.execute("SELECT greatest(toDecimal32('1.25',2),toUInt64(21474837))"), /overflow/i);
    await assert.rejects(engine.execute('SELECT least(toFloat64(1),toInt64(2))'), /incompatible/i);
    await assert.rejects(engine.execute('SELECT greatest(toBFloat16(1),toDecimal128(2,2))'), /incompatible/i);
  });
});

test('least and greatest compare converted arrays and tuples', async () => {
  await withEngine(async (engine) => {
    for (const [expression, type, value] of structures) {
      const [row] = (await engine.execute(`SELECT toTypeName(${expression}) AS t,toString(${expression}) AS v`)).rows;
      assert.deepEqual(row, { t: type, v: value }, expression);
    }
  });
});

test('least and greatest honor null settings and floating point ordering', async () => {
  await withEngine(async (engine) => {
    for (const name of ['greatest', 'least']) {
      const nullable = `${name}(CAST(NULL AS Nullable(Int64)),toUInt64(3))`;
      await assert.rejects(engine.execute(`SELECT ${nullable}`), /incompatible/i);
      const type = name === 'greatest' ? 'Nullable(UInt64)' : 'Nullable(Int64)';
      assert.deepEqual((await engine.execute(
        `SELECT toTypeName(${nullable}) AS t,${nullable} AS v SETTINGS least_greatest_legacy_null_behavior=1`,
      )).rows, [{ t: type, v: null }]);
      assert.deepEqual((await engine.execute(
        `SELECT toTypeName(${name}(NULL,toUInt8(3))) AS t SETTINGS least_greatest_legacy_null_behavior=1`,
      )).rows, [{ t: 'Nullable(Nothing)' }]);
      const row = (await engine.execute(
        `SELECT ${name}(toFloat64('nan'),toFloat64(2)) AS a,` +
        `${name}(toFloat64(2),toFloat64('nan')) AS b,` +
        `${name}(toFloat64(2),toFloat64('nan'),toFloat64(1)) AS c,` +
        `${name}(toFloat64('0'),toFloat64('-0')) AS z`,
      )).rows[0];
      assert.equal(row.a, 2);
      assert.ok(Number.isNaN(row.b));
      assert.equal(row.c, name === 'greatest' ? 2 : 1);
      assert.ok(Object.is(row.z, -0));
    }
  });
});

test('numeric promotion agrees with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withEngine(async (engine) => {
    for (const legacy of [0, 1]) {
      const expressions = [...cases, ...structures].map(([expression]) => expression);
      const sql = 'SELECT ' + expressions.flatMap((expression, index) => [
        `toTypeName(${expression}) AS t${index}`, `toString(${expression}) AS v${index}`,
      ]).join(',') + ` SETTINGS least_greatest_legacy_null_behavior=${legacy}`;
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--query', sql + ' FORMAT JSONEachRow',
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual((await engine.execute(sql)).rows, [JSON.parse(reference.stdout)]);
    }
  });
});
