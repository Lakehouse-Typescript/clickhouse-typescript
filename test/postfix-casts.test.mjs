import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinaryValue } from '../dist/protocol/row-binary.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-postfix-'));
  const store = new MergeTreeStore(root); await store.open();
  const engine = new ClickHouseEngine(store);
  try { await run(engine); }
  finally { await engine.closeReplication(); await rm(root, { recursive: true, force: true }); }
}

test('postfix casts preserve literal precision and expression precedence', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT '123'::UInt32 AS n, 1::UInt8::Int64 AS wide, " +
      "(1+2)::String AS s, -toInt16(1)::UInt8 AS neg, (-1)::UInt8 AS wrapped, " +
      "[1,2]::Array(UInt32) AS a, (1,'x')::Tuple(UInt16,String) AS t, " +
      "'0.001234567890123456'::Decimal64(18) AS d, " +
      "isNaN(nan) AS isn, isInfinite(-infinity) AS isi");
    assert.deepEqual(result.rows, [{ n: 123, wide: 1n, s: '3', neg: -1, wrapped: 255,
      a: [1, 2], t: [1, 'x'], d: 1234567890123456n, isn: 1, isi: 1 }]);
    for (const sql of ['SELECT -1::UInt8', 'SELECT 1.5::Int8', "SELECT 'x'::UInt32",
      'SELECT 1::UnknownType', 'SELECT [1,2]::Array(String)']) await assert.rejects(engine.execute(sql));
    const nullable = await engine.execute("SELECT -1::Nullable(UInt8) AS a, 1.5::Nullable(UInt8) AS b, " +
      "'256'::Nullable(UInt8) AS c, '12'::Nullable(UInt8) AS d, -0::String AS z");
    assert.deepEqual(nullable.rows, [{ a: null, b: null, c: null, d: 12, z: '0' }]);
    const reversed = await engine.execute("SELECT reverse([1,2,3]) AS a, reverse(tuple(1,'x')) AS t, " +
      "reverse(toFixedString('abc',5)) AS f, toTypeName(reverse(toFixedString('abc',5))) AS ft");
    assert.deepEqual(reversed.rows, [{ a: [3, 2, 1], t: ['x', 1], f: '\0\0cba', ft: 'FixedString(5)' }]);
    await assert.rejects(engine.execute('SELECT reverseUTF8([1,2])'));
  });
});

test('postfix casts and reverse match ClickHouse binary results', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const queries = [
      "SELECT '123'::UInt32, 257::UInt8, (-1)::UInt8, -1::Int8, +1.5::Int8, " +
        "1::UInt8::Int64, -toInt16(1)::UInt8, (1+2)::String",
      "SELECT [1,2]::Array(UInt32), [(1,'x'),(2,'y')]::Array(Tuple(UInt16,String)), " +
        "(1,'x')::Tuple(a UInt8,b String), '0.001234567890123456'::Decimal64(18)",
      "SELECT reverse([1,2,3]), reverse(tuple(1,'x',toUInt16(2))), " +
        "reverse(toFixedString('abc',5)), reverse(toLowCardinality('abc')), reverseUTF8('äλ')",
      "SELECT isNaN(NaN), isInfinite(INF), isInfinite(-infinity), arraySort([1,nan,2,NULL,3,nan,-4,inf,-inf])",
      "SELECT -0::Float64, -0.0::Float64, -0::String, -1::Nullable(UInt32), " +
        "1.5::Nullable(UInt32), '256'::Nullable(UInt8), '12'::Nullable(UInt8)",
    ];
    for (const sql of queries) {
      const native = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '--query', sql + ' FORMAT RowBinary'], { timeout: 60_000 });
      assert.ifError(native.error); assert.equal(native.status, 0, native.stderr.toString());
      const result = await engine.execute(sql, { nativeOutput: true });
      const bytes = Buffer.concat(result.rows.flatMap((row) =>
        result.columns.map((name, index) => encodeRowBinaryValue(result.columnTypes[index], row[name]))));
      assert.deepEqual(bytes, native.stdout, sql);
    }
  });
});
