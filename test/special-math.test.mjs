import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';
import { specialMath } from '../dist/sql/special-math.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-special-math-'));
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

test('special functions preserve native types and floating point values', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ["erf(0)", "Float64", "0000000000000000"],
      ["erf(1)", "Float64", "8B0841A767F7EA3F"],
      ["erf(-1)", "Float64", "8B0841A767F7EABF"],
      ["erf(0.1)", "Float64", "34B34FA25ECABC3F"],
      ["erf(toFloat64('-0'))", "Float64", "0000000000000080"],
      ["erf(toFloat64('inf'))", "Float64", "000000000000F03F"],
      ["erf(toFloat64('-inf'))", "Float64", "000000000000F0BF"],
      ["erf(toFloat64('nan'))", "Float64", "000000000000F87F"],
      ["erfc(0)", "Float64", "000000000000F03F"],
      ["erfc(1)", "Float64", "D5DDFB626122C43F"],
      ["erfc(-1)", "Float64", "4584A0D3B37BFD3F"],
      ["erfc(20)", "Float64", "DF93DF44F2548B1B"],
      ["erfc(toFloat64('-0'))", "Float64", "000000000000F03F"],
      ["erfc(toFloat64('inf'))", "Float64", "0000000000000000"],
      ["erfc(toFloat64('-inf'))", "Float64", "0000000000000040"],
      ["lgamma(1)", "Float64", "0000000000000000"],
      ["lgamma(2)", "Float64", "0000000000000000"],
      ["lgamma(0.5)", "Float64", "BDA1E748D050E23F"],
      ["lgamma(-0.5)", "Float64", "D6EDF0A3893FF43F"],
      ["lgamma(-1)", "Float64", "000000000000F87F"],
      ["lgamma(-2.0000000000000004)", "Float64", "6901145B36484140"],
      ["lgamma(100)", "Float64", "639487B425727640"],
      ["lgamma(toFloat64('-0'))", "Float64", "000000000000F07F"],
      ["lgamma(toFloat64('-inf'))", "Float64", "000000000000F87F"],
      ["lgamma(toFloat64('nan'))", "Float64", "000000000000F87F"],
      ["tgamma(1)", "Float64", "000000000000F03F"],
      ["tgamma(0.5)", "Float64", "6BEFB491F85BFC3F"],
      ["tgamma(-0.5)", "Float64", "6BEFB491F85B0CC0"],
      ["tgamma(-1)", "Float64", "000000000000F87F"],
      ["tgamma(-2.0000000000000004)", "Float64", "FCFFFFFFFFFF0FC3"],
      ["tgamma(171.6)", "Float64", "B10751DCDA3AEC7F"],
      ["tgamma(toFloat64('-0'))", "Float64", "000000000000F0FF"],
      ["tgamma(toFloat64('-inf'))", "Float64", "000000000000F87F"],
      ["tgamma(toFloat64('nan'))", "Float64", "000000000000F87F"],
      ["erf(toFloat32(1))", "Float64", "8B0841A767F7EA3F"],
      ["erfc(toBFloat16(1))", "Float64", "D5DDFB626122C43F"],
      ["lgamma(toDecimal32(1,2))", "Float64", "0000000000000000"],
      ["tgamma(toInt128(-5))", "Float64", "000000000000F87F"],
      ["erf(toNullable(toFloat32(1)))", "Nullable(Float64)", "008B0841A767F7EA3F"],
      ["erfc(toLowCardinality(toNullable(toFloat32(-1))))", "LowCardinality(Nullable(Float64))", "004584A0D3B37BFD3F"],
      ["lgamma(CAST(toFloat32(1) AS Dynamic))", "Nullable(Float64)", "000000000000000000"],
      ["tgamma(CAST(NULL AS Dynamic))", "Nullable(Float64)", "01"],
      ["erf(CAST(toFloat32(1) AS Variant(Float32,String)))", "Nullable(Float64)", "008B0841A767F7EA3F"],
      ["erfc(CAST(NULL AS Variant(Float32,String)))", "Nullable(Float64)", "01"],
      ["lgamma(NULL)", "Nullable(Nothing)", "01"],
    ];
    for (const [expression, type, bytes] of cases) {
      const result = await engine.execute('SELECT ' + expression + ' AS v', { nativeOutput: true });
      assert.deepEqual(result.columnTypes, [type], expression);
      assert.equal(encodeRowBinary(result, 'RowBinary').toString('hex').toUpperCase(), bytes, expression);
    }
    for (const expression of [
      'ERF(1)', 'ERFC(1)', 'LGAMMA(1)', 'TGAMMA(1)', "erf('1')", 'erfc([1])',
      'lgamma(toDate(1))', 'tgamma(1,2)', 'erf()',
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('special functions match ClickHouse across floating point ranges', { skip: !binary }, () => {
  const count = 50_000;
  const input = Buffer.alloc(count * 8);
  const actual = Buffer.alloc(count * 32);
  const names = ['erf', 'erfc', 'lgamma', 'tgamma'];
  const patterns = [
    '000000000000f07f', '000000000000f0ff', '000000000000f87f', '000000000000f8ff',
    '010000000000f07f', '341200000000f87f', '010000000000f0ff', '341200000000f8ff',
    '0000000000000000', '0000000000000080', '0100000000000000', '0100000000000080',
    'ffffffffffffef7f', 'ffffffffffffefff',
  ];
  let seed = 0x724ad91b;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const scratch = Buffer.alloc(8);
  for (let index = 0; index < count; index += 1) {
    const offset = index * 8;
    if (index < patterns.length) Buffer.from(patterns[index], 'hex').copy(input, offset);
    else if (index < count / 4) {
      scratch.writeDoubleLE(-(index % 5000));
      const bits = scratch.readBigUInt64LE();
      scratch.writeBigUInt64LE(BigInt.asUintN(64, bits + BigInt(index % 7 - 3)));
      scratch.copy(input, offset);
    } else if (index < count / 2) input.writeDoubleLE((random() / 2 ** 32 - 0.5) * 4000, offset);
    else if (index < 3 * count / 4) input.writeDoubleLE((random() / 2 ** 32 - 0.5) * 30, offset);
    else {
      input.writeUInt32LE(random(), offset);
      input.writeUInt32LE(random(), offset + 4);
    }
    const value = input.readDoubleLE(offset);
    for (let column = 0; column < names.length; column += 1) {
      actual.writeDoubleLE(specialMath(names[column], value), index * 32 + column * 8);
    }
  }
  const reference = spawnSync(binary, [
    'local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--input-format', 'RowBinary', '--structure', 'x Float64', '-q',
    'SELECT erf(x),erfc(x),lgamma(x),tgamma(x) FROM table FORMAT RowBinary',
  ], { input, maxBuffer: 4 * 1024 * 1024, timeout: 30_000 });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr.toString());
  assert.equal(reference.stdout.length, actual.length);
  for (let offset = 0; offset < actual.length; offset += 8) {
    assert.ok(actual.subarray(offset, offset + 8).equals(reference.stdout.subarray(offset, offset + 8)),
      names[(offset / 8) % 4] + '(' + input.readDoubleLE(Math.floor(offset / 32) * 8) + ')');
  }
});

test('special functions match ClickHouse metadata', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const sql = "SELECT name,syntax,description,arguments,returned_value FROM system.functions " +
      "WHERE name IN ('erf','erfc','lgamma','tgamma') ORDER BY name";
    const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONEachRow'],
      { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual((await engine.execute(sql)).rows, reference.stdout.trim().split('\n').map((line) => JSON.parse(line)));
  });
});
