import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';
import { widthBucketValue } from '../dist/sql/width-bucket.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bucket-'));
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

test('widthBucket preserves native boundaries, types and aliases', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['widthBucket(-1,0,10,5)', 'UInt16', '0000'],
      ['widthBucket(0,0,10,5)', 'UInt16', '0100'],
      ['widthBucket(5,0,10,5)', 'UInt16', '0300'],
      ['widthBucket(10,0,10,5)', 'UInt16', '0600'],
      ['widthBucket(2,3,2,5)', 'UInt16', '0000'],
      ['widthBucket(3,3,2,5)', 'UInt16', '0000'],
      ['widthBucket(10.15,-8.6,23,18)', 'UInt16', '0B00'],
      ['WIDTH_BUCKET(1,0,2,5)', 'UInt16', '0300'],
      ["widthBucket(toFloat64('inf'),0,2,5)", 'UInt16', '0600'],
      ["widthBucket(toFloat64('-inf'),0,2,5)", 'UInt16', '0000'],
      ['widthBucket(2,0,2,toUInt8(255))', 'UInt16', '0001'],
      ['widthBucket(2,0,2,toUInt16(65535))', 'UInt32', '00000100'],
      ['widthBucket(2,0,2,toUInt32(4294967295))', 'UInt64', '0000000000000000'],
      ['widthBucket(2,0,2,toUInt64(18446744073709551615))', 'UInt64', '0000000000000000'],
      ['widthBucket(1,0,2,toUInt64(18446744073709551615))', 'UInt64', '0000000000000080'],
      ['widthBucket(toNullable(1),0,2,5)', 'Nullable(UInt16)', '000300'],
      ['widthBucket(toLowCardinality(toNullable(1)),0,2,5)', 'LowCardinality(Nullable(UInt16))', '000300'],
      ['widthBucket(CAST(toUInt8(1) AS Dynamic),0,2,5)', 'Dynamic', '020300'],
      ['widthBucket(1,0,2,CAST(toUInt8(5) AS Dynamic))', 'Dynamic', '020300'],
      ['widthBucket(CAST(NULL AS Dynamic),0,2,5)', 'Dynamic', '00'],
      ['widthBucket(CAST(toUInt8(1) AS Variant(UInt8,String)),0,2,5)', 'Nullable(UInt16)', '000300'],
      ['widthBucket(NULL,0,2,5)', 'Nullable(Nothing)', '01'],
      ['widthBucket(true,false,true,5)', 'UInt16', '0600'],
    ];
    for (const [expression, type, bytes] of cases) {
      const result = await engine.execute('SELECT ' + expression + ' AS v', { nativeOutput: true });
      assert.deepEqual(result.columnTypes, [type], expression);
      assert.equal(encodeRowBinary(result, 'RowBinary').toString('hex').toUpperCase(), bytes, expression);
    }
    for (const expression of [
      'widthbucket(1,0,2,5)', 'WIDTHBUCKET(1,0,2,5)', 'widthBucket(1,0,2)', 'widthBucket(1)(0,2,5)',
      'widthBucket(1,0,2,0)', 'widthBucket(1,0,2,-1)', 'widthBucket(1,0,2,2.5)',
      'widthBucket(toUInt128(1),0,2,5)', 'widthBucket(toDecimal32(1,2),0,2,5)',
      "widthBucket(toFloat64('nan'),0,2,5)", "widthBucket(1,toFloat64('-inf'),2,5)",
      "widthBucket(toFloat64(9e307),toFloat64(-1e308),toFloat64(1e308),5)",
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('widthBucket matches ClickHouse over numeric ranges and catalog metadata', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT widthBucket(toFloat64(toInt32(number)-50)/7,-3,4,toUInt16(number+1)) AS a, ' +
      'WiDtH_bUcKeT(toInt32(number)-50,0,25,toUInt32(number+1)) AS b FROM numbers(101)';
    const result = await engine.execute(sql, { nativeOutput: true });
    const reference = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '-q', sql + ' FORMAT RowBinary'], { timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference.stdout);
    const catalog = "SELECT name,alias_to,syntax,description,arguments,returned_value FROM system.functions " +
      "WHERE name IN ('widthBucket','width_bucket') ORDER BY name";
    const metadata = spawnSync(binary, ['local', '--max_threads', '1', '-q', catalog + ' FORMAT JSONEachRow'],
      { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(metadata.error);
    assert.equal(metadata.status, 0, metadata.stderr);
    assert.deepEqual((await engine.execute(catalog)).rows, metadata.stdout.trim().split('\n').map((line) => JSON.parse(line)));
  });
});

test('widthBucket matches native floating point and count boundaries', { skip: !binary }, () => {
  const size = 4096;
  let state = 0x12345678;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  for (const bits of [8, 16, 32, 64]) {
    const inputWidth = 24 + bits / 8;
    const outputWidth = bits === 8 ? 2 : bits === 16 ? 4 : 8;
    const input = Buffer.alloc(size * inputWidth);
    const output = Buffer.alloc(size * outputWidth);
    for (let index = 0; index < size; index += 1) {
      const low = (random() / 2 ** 32 - 0.5) * 100;
      const high = low + (random() / 2 ** 32) * 100;
      const operand = index % 4 === 0 ? high : low + (high - low) * (random() / 2 ** 32);
      const mask = (1n << BigInt(bits)) - 1n;
      const count = index % 5 === 0 ? mask : (((BigInt(random()) << 32n) | BigInt(random())) & mask) || 1n;
      const offset = index * inputWidth;
      input.writeDoubleLE(operand, offset);
      input.writeDoubleLE(low, offset + 8);
      input.writeDoubleLE(high, offset + 16);
      if (bits === 64) input.writeBigUInt64LE(count, offset + 24);
      else input.writeUIntLE(Number(count), offset + 24, bits / 8);
      const value = widthBucketValue([operand, low, high, count], 'UInt' + bits);
      if (outputWidth === 8) output.writeBigUInt64LE(BigInt(value), index * outputWidth);
      else output.writeUIntLE(Number(value), index * outputWidth, outputWidth);
    }
    const reference = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '--input-format', 'RowBinary', '--structure', `a Float64, b Float64, c Float64, n UInt${bits}`,
      '-q', 'SELECT widthBucket(a,b,c,n) FROM table FORMAT RowBinary'], { input, timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(output, reference.stdout, 'UInt' + bits);
  }
});
