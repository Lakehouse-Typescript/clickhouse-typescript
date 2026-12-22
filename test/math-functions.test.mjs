import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';
import { roundedCubeRoot } from '../dist/sql/precise-math.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-math-'));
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

test('math functions preserve native types and floating point values', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['e()', 'Float64', '6957148B0ABF0540'],
      ['pi()', 'Float64', '182D4454FB210940'],
      ['sin(true)', 'Float64', 'EE0C098F54EDEA3F'],
      ['cos(false)', 'Float64', '000000000000F03F'],
      ['sqrt(NULL)', 'Nullable(Nothing)', '01'],
      ['sin(toNullable(toFloat32(1)))', 'Nullable(Float64)', '00EE0C098F54EDEA3F'],
      ['sin(toLowCardinality(toNullable(toFloat32(1))))', 'LowCardinality(Nullable(Float64))', '00EE0C098F54EDEA3F'],
      ['pow(toLowCardinality(toInt8(2)),3)', 'LowCardinality(Float64)', '0000000000002040'],
      ['exp(toFloat32(1))', 'Float32', '54F82D40'],
      ['exp(1)', 'Float64', '5165148B0ABF0540'],
      ['exp(-1)', 'Float64', 'E7D82C36568BD73F'],
      ['exp(10)', 'Float64', '081795CF9D82D540'],
      ["exp(toFloat64('-745'))", 'Float64', '0100000000000000'],
      ["exp(toFloat64('710'))", 'Float64', '000000000000F07F'],
      ['log(toFloat32(2))', 'Float32', '1872313F'],
      ['log(2)', 'Float64', 'EF39FAFE422EE63F'],
      ['ln(10)', 'Float64', '91A8D2BBB16B0240'],
      ["log(toFloat64('-1'))", 'Float64', '000000000000F8FF'],
      ["log(toFloat64('-0'))", 'Float64', '000000000000F0FF'],
      ['tanh(1)', 'Float64', 'E24418C5FB5EE83F'],
      ['tanh(-1)', 'Float64', 'A46D6B0AFC5EE8BF'],
      ['tanh(toFloat32(0.1))', 'Float32', '601FCC3D'],
      ["tanh(toFloat64('nan'))", 'Float64', '000000000000F0BF'],
      ["tanh(toFloat64('-0'))", 'Float64', '0000000000000000'],
      ['sin(CAST(toInt8(1) AS Dynamic))', 'Nullable(Float64)', '00EE0C098F54EDEA3F'],
      ['sin(CAST(NULL AS Dynamic))', 'Nullable(Float64)', '01'],
      ['exp(CAST(toFloat32(1) AS Dynamic))', 'Dynamic', '0D54F82D40'],
      ['exp(CAST(NULL AS Dynamic))', 'Dynamic', '00'],
      ['log(CAST(toFloat32(1) AS Variant(Float32,String)))', 'Nullable(Float32)', '0000000000'],
      ['sin(CAST(NULL AS Variant(Int8,String)))', 'Nullable(Float64)', '01'],
      ['pow(CAST(toInt8(2) AS Dynamic),3)', 'Nullable(Float64)', '000000000000002040'],
      ['pow(-2,0.5)', 'Float64', '000000000000F8FF'],
      ["pow(toFloat64('nan'),0)", 'Float64', '000000000000F03F'],
      ["pow(1,toFloat64('nan'))", 'Float64', '000000000000F03F'],
      ["pow(-1,toFloat64('inf'))", 'Float64', '000000000000F03F'],
      ['acos(2)', 'Float64', '000000000000F87F'],
      ['acosh(0)', 'Float64', '000000000000F8FF'],
      ['atanh(2)', 'Float64', '000000000000F8FF'],
      ['sqrt(-1)', 'Float64', '000000000000F8FF'],
      ["sin(toFloat64('inf'))", 'Float64', '000000000000F87F'],
      ["degrees(toFloat64('0.1'))", 'Float64', '9401837B16EB1640'],
      ["radians(toFloat64('0.1'))", 'Float64', 'F561B70371985C3F'],
      ['sin(toInt128(1))', 'Float64', 'EE0C098F54EDEA3F'],
      ['cbrt(2)', 'Float64', '8B728DF9A228F43F'],
      ["cbrt(toFloat64('35.46500043012202'))", 'Float64', 'F39EDA58AE480A40'],
      ["cbrt(toFloat64('-2.714625304023284e-300'))", 'Float64', 'B13148B90F8733AB'],
      ['pow(toBFloat16(2),3)', 'Float64', '0000000000002040'],
      ["log10(toFloat64('-1'))", 'Float64', '000000000000F87F'],
    ];
    for (const [expression, type, bytes] of cases) {
      const result = await engine.execute('SELECT ' + expression + ' AS v', { nativeOutput: true });
      assert.deepEqual(result.columnTypes, [type], expression);
      assert.equal(encodeRowBinary(result, 'RowBinary').toString('hex').toUpperCase(), bytes, expression);
    }
    for (const expression of [
      'cot(NULL)', 'coth(NULL)', "sin('1')", 'pow(toInt128(1),2)',
      'atan2(1,toUInt256(2))', 'exp(toBFloat16(1))', 'log(toBFloat16(1))', 'tanh(toBFloat16(1))',
      "sin(CAST('bad' AS Dynamic))", "exp(CAST('bad' AS Variant(Int8,String)))", 'sin(1)(2)',
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('cube roots match ClickHouse across floating point ranges', { skip: !binary }, () => {
  const count = 20_000;
  const input = Buffer.alloc(count * 8);
  const actual = Buffer.alloc(count * 8);
  let seed = 42376;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let index = 0; index < count; index += 1) {
    const offset = index * 8;
    const value = index % 3 === 0 ? (random() / 2 ** 32 - 0.5) * 100 : undefined;
    if (value !== undefined) input.writeDoubleLE(value, offset);
    else {
      input.writeUInt32LE(random(), offset);
      const high = random();
      input.writeUInt32LE((high & 0x7ff0_0000) === 0x7ff0_0000 ? (high ^ 0x0010_0000) >>> 0 : high, offset + 4);
    }
    actual.writeDoubleLE(roundedCubeRoot(input.readDoubleLE(offset)), offset);
  }
  const reference = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--input-format=RowBinary', '--structure=x Float64', '-q', 'SELECT cbrt(x) FROM table FORMAT RowBinary'],
  { input, timeout: 30_000 });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr.toString());
  assert.deepEqual(actual, reference.stdout);
});

test('math functions match ClickHouse across rows', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const sql = `SELECT exp(toFloat64(toInt32(number)-5)) AS e,
      exp(toFloat32(toInt32(number)-5)) AS ef,
      log(toFloat64(number)+1) AS l, log(toFloat32(number)+1) AS lf,
      tanh(toFloat64(toInt32(number)-5)) AS t,
      tanh(toFloat32(toInt32(number)-5)) AS tf FROM numbers(12)`;
    const result = await engine.execute(sql, { nativeOutput: true });
    const reference = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '-q', sql + ' FORMAT RowBinary'], { timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference.stdout);
  });
});

test('sigmoid, integer powers and primality follow native boundaries', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['sigmoid(0)', 'Float64', '000000000000E03F'],
      ['sigmoid(1)', 'Float64', 'FC563DF7D564E73F'],
      ['sigmoid(-1)', 'Float64', 'F56F10565536D13F'],
      ['sigmoid(toFloat32(1))', 'Float32', 'B0263B3F'],
      ["sigmoid(toFloat64('nan'))", 'Float64', '0000000000000000'],
      ['sigmoid(CAST(toFloat32(1) AS Dynamic))', 'Dynamic', '0DB0263B3F'],
      ['sigmoid(CAST(NULL AS Dynamic))', 'Dynamic', '00'],
      ['intExp2(-1)', 'UInt64', '0000000000000000'],
      ['intExp2(0)', 'UInt64', '0100000000000000'],
      ['intExp2(63)', 'UInt64', '0000000000000080'],
      ['intExp2(64)', 'UInt64', 'FFFFFFFFFFFFFFFF'],
      ['intExp2(1.5)', 'UInt64', '0200000000000000'],
      ['intExp10(19)', 'UInt64', '0000E8890423C78A'],
      ['intExp10(20)', 'UInt64', 'FFFFFFFFFFFFFFFF'],
      ['intExp10(-0.5)', 'UInt64', '0000000000000000'],
      ['intExp10(toUInt32(4294967295))', 'UInt64', '0000000000000000'],
      ["intExp10(toInt64('-4294967295'))", 'UInt64', '0A00000000000000'],
      ["intExp10(toUInt64('4294967297'))", 'UInt64', '0A00000000000000'],
      ['intExp2(toLowCardinality(toUInt8(2)))', 'LowCardinality(UInt64)', '0400000000000000'],
      ['intExp10(CAST(toUInt8(2) AS Dynamic))', 'Dynamic', '046400000000000000'],
      ['intExp2(CAST(toUInt8(2) AS Variant(UInt8,String)))', 'Nullable(UInt64)', '000400000000000000'],
      ['isPrime(0)', 'UInt8', '00'],
      ['isPrime(2)', 'UInt8', '01'],
      ['isPrime(17)', 'UInt8', '01'],
      ['isPrime(341550071728321)', 'UInt8', '00'],
      ["isPrime(toUInt64('18446744073709551557'))", 'UInt8', '01'],
      ["isPrime(toUInt64('18446744073709551615'))", 'UInt8', '00'],
      ['isPrime(toLowCardinality(toUInt8(3)))', 'LowCardinality(UInt8)', '01'],
      ['isPrime(CAST(toUInt8(3) AS Dynamic))', 'Dynamic', '0101'],
      ['isPrime(CAST(NULL AS Dynamic))', 'Dynamic', '00'],
      ['isPrime(CAST(toUInt8(3) AS Variant(UInt8,String)))', 'Nullable(UInt8)', '0001'],
    ];
    for (const [expression, type, bytes] of cases) {
      const result = await engine.execute('SELECT ' + expression + ' AS v', { nativeOutput: true });
      assert.deepEqual(result.columnTypes, [type], expression);
      assert.equal(encodeRowBinary(result, 'RowBinary').toString('hex').toUpperCase(), bytes, expression);
    }
    for (const expression of [
      'SIGMOID(1)', 'intexp2(1)', 'isprime(2)', 'intExp2(toUInt128(1))', 'intExp10(toDecimal32(1,2))',
      'intExp2(toBFloat16(1))', "intExp10(toFloat64('nan'))", 'isPrime(-1)', 'isPrime(toUInt128(2))',
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('integer powers, sigmoid and primality match ClickHouse rows and metadata', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT intExp2(toInt64(number)-5) AS a, intExp10(toInt64(number)-5) AS b, ' +
      'isPrime(number) AS p, sigmoid(toFloat32(toInt32(number)-5)) AS s FROM numbers(100)';
    const result = await engine.execute(sql, { nativeOutput: true });
    const reference = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '-q', sql + ' FORMAT RowBinary'], { timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference.stdout);
    const catalog = "SELECT name,syntax,description,arguments,returned_value FROM system.functions " +
      "WHERE name IN ('sigmoid','intExp2','intExp10','isPrime') ORDER BY name";
    const metadata = spawnSync(binary, ['local', '--max_threads', '1', '-q', catalog + ' FORMAT JSONEachRow'],
      { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(metadata.error);
    assert.equal(metadata.status, 0, metadata.stderr);
    assert.deepEqual((await engine.execute(catalog)).rows, metadata.stdout.trim().split('\n').map((line) => JSON.parse(line)));
  });
});
