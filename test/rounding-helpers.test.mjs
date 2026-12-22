import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-rounding-helpers-'));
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

test('rounding helpers select boundaries and preserve numeric types', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['roundAge(0)', 'UInt8', '00'],
      ['roundAge(17.9)', 'UInt8', '11'],
      ['roundAge(18)', 'UInt8', '12'],
      ['roundAge(54)', 'UInt8', '2D'],
      ["roundAge(toFloat64('nan'))", 'UInt8', '37'],
      ['roundDuration(119)', 'UInt16', '3C00'],
      ['roundDuration(18000)', 'UInt16', '5046'],
      ["roundDuration(toFloat64('nan'))", 'UInt16', 'A08C'],
      ["roundToExp2(toFloat64('-0.3'))", 'Float64', '000000000000D0BF'],
      ["roundToExp2(toFloat32('-nan'))", 'Float32', '000080FF'],
      ["roundToExp2(toFloat64('-1e-310'))", 'Float64', '0000000000000080'],
      ["roundToExp2(toUInt64('18446744073709551615'))", 'UInt64', '0000000000000080'],
      ['roundDown(5,[7,1,4,4])', 'UInt8', '04'],
      ['roundDown(0,[7,1,4])', 'UInt8', '01'],
      ['roundDown(toInt8(5),CAST([0,3,7] AS Array(Bool)))', 'Int16', '0300'],
      ["roundDown(toDecimal32('1.25',2),[toDecimal32('1.1',1),toDecimal32('1.3',1)])", 'Decimal(9, 2)', '6E000000'],
      ['roundDown(5,arrayMap(x -> x*2,[1,2,3]))', 'UInt16', '0400'],
      ['roundAge(CAST(toInt8(18) AS Dynamic))', 'Dynamic', '0112'],
      ['roundDuration(CAST(toInt8(18) AS Variant(Int8,String)))', 'Nullable(UInt16)', '000A00'],
      ['roundToExp2(toLowCardinality(toInt8(18)))', 'LowCardinality(Int8)', '10'],
    ];
    for (const [expression, type, bytes] of cases) {
      const result = await engine.execute('SELECT ' + expression + ' AS v', { nativeOutput: true });
      assert.deepEqual(result.columnTypes, [type], expression);
      assert.equal(encodeRowBinary(result, 'RowBinary').toString('hex').toUpperCase(), bytes, expression);
    }
    for (const expression of [
      'roundDown(5,[])', 'roundDown(5,materialize([1,3]))', 'roundDown(NULL,materialize([1,3]))',
      'roundDown(toInt128(2),[1,3])', 'roundAge(toDecimal32(1,2))', 'roundToExp2(toBFloat16(3))',
      'roundDown(5,CAST([1,3] AS Array(Nullable(UInt8))))',
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('rounding helpers match ClickHouse for rows and catalog metadata', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const sql = `SELECT roundDown(toInt16(number)-2,[5,0,3]) AS boundary,
      roundToExp2(toInt16(number)-2) AS power,
      roundAge(number*7) AS age, roundDuration(number*1000) AS duration
      FROM numbers(10)`;
    const result = await engine.execute(sql, { nativeOutput: true });
    const reference = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '-q', sql + ' FORMAT RowBinary'], { timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference.stdout);

    const catalog = "SELECT name,syntax,description,arguments,returned_value FROM system.functions " +
      "WHERE name IN ('roundAge','roundDuration','roundToExp2','roundDown') ORDER BY name";
    const metadata = spawnSync(binary, ['local', '--max_threads', '1', '-q', catalog + ' FORMAT JSONEachRow'],
      { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(metadata.error);
    assert.equal(metadata.status, 0, metadata.stderr);
    assert.deepEqual((await engine.execute(catalog)).rows, metadata.stdout.trim().split('\n').map((line) => JSON.parse(line)));
  });
});
