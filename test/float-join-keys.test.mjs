import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary } from '../dist/protocol/row-binary.js';
import { formatResult } from '../dist/protocol/text-formats.js';
import { floatBitsKey } from '../dist/storage/float-bits.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const bits = {
  32: ['0', '2147483648', '2143289344', '2143289345', '4290772992', '2139095041', '2139095040', '4286578688'],
  64: ['0', '9223372036854775808', '9221120237041090560', '9221120237041090561',
    '18444492273895866368', '9218868437227405313', '9218868437227405312', '18442240474082181120'],
};
const bitExpression = (width) => `reinterpretAsFloat${width}(arrayElement([` +
  bits[width].map((value) => `toUInt${width}('${value}')`).join(',') + '],number+1))';
const source = (width, wrap, cast = false) => {
  let key = bitExpression(width);
  if (cast) key = `toFloat64(${key})`;
  if (wrap === 'array') key = `[${key}]`;
  if (wrap === 'doublearray') key = `[${key},${key}]`;
  if (wrap === 'tuple') key = `tuple(${key})`;
  if (wrap === 'pair') key = `tuple(toUInt8(1),${key})`;
  if (wrap === 'mapvalue') key = `map(toUInt8(1),${key})`;
  if (wrap === 'mapkey') key = `map(${key},toUInt8(1))`;
  return `(SELECT toUInt8(number) AS id,${key} AS k FROM numbers(8))`;
};

test('floating join keys preserve signed zero and NaN bits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-float-joins-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    const identity = Array.from({ length: 8 }, (_, id) => `[${id}, ${id}]\n`).join('');
    for (const width of [32, 64]) for (const wrap of ['scalar', 'array', 'doublearray', 'tuple', 'pair', 'mapvalue', 'mapkey']) {
      for (const condition of ['ON l.k=r.k', 'ON l.k IS NOT DISTINCT FROM r.k', 'USING(k)']) {
        const sql = `SELECT l.id AS lid,r.id AS rid FROM ${source(width, wrap)} l ` +
          `INNER JOIN ${source(width, wrap)} r ${condition} ORDER BY lid,rid`;
        const actual = Buffer.from(formatResult(await engine.execute(sql), 'JSONCompactEachRow', 0).body).toString();
        assert.equal(actual, identity, sql);
        if (binary) {
          const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONCompactEachRow'], {
            timeout: 30_000,
          });
          assert.ifError(reference.error);
          assert.equal(reference.status, 0, reference.stderr.toString());
          assert.equal(actual, reference.stdout.toString(), sql);
        }
      }
    }
    const mixed = `SELECT l.id AS lid,r.id AS rid FROM ${source(32, 'scalar')} l ` +
      `INNER JOIN ${source(32, 'scalar', true)} r ON l.k=r.k ORDER BY lid,rid`;
    const actual = Buffer.from(formatResult(await engine.execute(mixed), 'JSONCompactEachRow', 0).body).toString();
    assert.equal(actual, '[0, 0]\n[1, 1]\n[2, 2]\n[3, 3]\n[3, 5]\n[4, 4]\n[5, 3]\n[5, 5]\n[6, 6]\n[7, 7]\n');
    if (binary) {
      const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', mixed + ' FORMAT JSONCompactEachRow'], {
        timeout: 30_000,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.equal(actual, reference.stdout.toString());
    }
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('floating bit patterns survive storage and binary formats', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-float-bits-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE floats (id UInt8, a Float32, b Float64, items Array(Float32), ' +
      'kv Map(UInt8,Float64), tup Tuple(Float32,Float64), ' +
      'lc32 LowCardinality(Float32), lc64 LowCardinality(Float64)) ENGINE=MergeTree ORDER BY id ' +
      'SETTINGS index_granularity=2, allow_suspicious_low_cardinality_types=1');
    await engine.execute(`INSERT INTO floats SELECT toUInt8(number),${bitExpression(32)},${bitExpression(64)},` +
      `[${bitExpression(32)}],map(toUInt8(1),${bitExpression(64)}),` +
      `tuple(${bitExpression(32)},${bitExpression(64)}),${bitExpression(32)},${bitExpression(64)} FROM numbers(8)`);
    await engine.execute('OPTIMIZE TABLE floats FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const reader = new ClickHouseEngine(reopened);
    const expected32 = ['00000000', '80000000', '7FC00000', '7FC00001', 'FFC00000', '7F800001', '7F800000', 'FF800000'];
    const expected64 = ['0000000000000000', '8000000000000000', '7FF8000000000000', '7FF8000000000001',
      'FFF8000000000000', '7FF0000000000001', '7FF0000000000000', 'FFF0000000000000'];
    const result = await reader.execute('SELECT a,b,items,kv,tup,lc32,lc64 FROM floats ORDER BY id');
    const check = (rows) => {
      assert.deepEqual(rows.map((row) => floatBitsKey(row.a, 32).match(/../g).reverse().join('').toUpperCase()), expected32);
      assert.deepEqual(rows.map((row) => floatBitsKey(row.b, 64).match(/../g).reverse().join('').toUpperCase()), expected64);
      for (const [extract, width, expected] of [
        [(row) => row.items[0], 32, expected32], [(row) => row.kv[0][1], 64, expected64],
        [(row) => row.tup[0], 32, expected32], [(row) => row.tup[1], 64, expected64],
        [(row) => row.lc32, 32, expected32], [(row) => row.lc64, 64, expected64],
      ]) {
        assert.deepEqual(rows.map((row) => floatBitsKey(extract(row), width).match(/../g).reverse().join('').toUpperCase()), expected);
      }
    };
    check(result.rows);
    check((await decodeNativeBlocks(encodeNativeBlock(result), 0))[0].rows);
    check(decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result));
    await reader.closeReplication();
    await engine.closeReplication();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
