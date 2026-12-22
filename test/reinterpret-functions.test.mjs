import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-reinterpret-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('reinterpretation copies bytes, pads wider values, and truncates narrower values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT reinterpretAsUInt32('ABC') AS text,reinterpretAsInt64(toInt8(-1)) AS widened," +
      "reinterpretAsFloat32(unhex('0000803F')) AS float,reinterpretAsUInt32(toFloat32(1)) AS bits," +
      "hex(reinterpretAsFixedString(toUInt32(255))) AS fixed,hex(reinterpretAsString(toUInt32(255))) AS trimmed," +
      "hex(reinterpretAsString(unhex('6100'))) AS identity,reinterpret(toUInt32(257),concat('UInt','8')) AS narrow," +
      "reinterpret(unhex('01020304'),'Array(UInt16)') AS array," +
      "hex(reinterpretAsString([toUInt16(1),toUInt16(256)])) AS array_bytes," +
      "reinterpret(toDecimal32('1.25',2),'Int32') AS decimal_bits," +
      "toString(reinterpret(toInt32(125),'Decimal32(2)')) AS decimal",
    );
    assert.deepEqual(result.rows[0], {
      text: 4407873, widened: 255n, float: 1, bits: 1065353216, fixed: 'FF000000',
      trimmed: 'FF', identity: '6100', narrow: 1, array: [513, 1027], array_bytes: '01000001',
      decimal_bits: 125, decimal: '1.25',
    });
    await assert.rejects(engine.execute("SELECT reinterpret(unhex('010203'),'Array(UInt16)')"), /length/);
    for (const query of [
      "SELECT reinterpretAsFixedString('abc')", "SELECT reinterpret('abc','FixedString(4)')",
      "SELECT reinterpretAsUInt32(toDate32('1969-12-31'))", "SELECT reinterpretAsUInt32(toIPv4('1.2.3.4'))",
      "SELECT reinterpret('abc','Array(Nullable(UInt8))')", "SELECT reinterpret(1,number) FROM numbers(1)",
    ]) await assert.rejects(engine.execute(query));
  });
});

test('reinterpretation preserves nullable and low-cardinality result types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toTypeName(reinterpretAsUInt32(NULL)) AS nil," +
      "toTypeName(reinterpretAsUInt32(CAST(NULL AS Nullable(String)))) AS nullable," +
      "toTypeName(reinterpretAsFixedString(CAST(NULL AS Nullable(UInt32)))) AS fixed," +
      "toTypeName(reinterpretAsUInt32(toLowCardinality(toUInt16(1)))) AS low," +
      "reinterpret(CAST(NULL AS Nullable(String)),'Array(UInt8)') AS empty," +
      "reinterpret(CAST(NULL AS Nullable(FixedString(2))),'Array(UInt16)') AS zeros",
    );
    assert.deepEqual(result.rows[0], {
      nil: 'Nullable(Nothing)', nullable: 'Nullable(UInt32)', fixed: 'Nullable(FixedString(4))',
      low: 'LowCardinality(UInt32)', empty: [], zeros: [0],
    });
  });
});

test('reinterpretation agrees with ClickHouse across physical types', { skip: !binary }, async () => {
  const expressions = [
    ...['UInt8', 'UInt16', 'UInt32', 'UInt64', 'UInt128', 'UInt256',
      'Int8', 'Int16', 'Int32', 'Int64', 'Int128', 'Int256', 'Float32', 'Float64', 'Date', 'DateTime', 'UUID']
      .flatMap((type) => [`reinterpretAs${type}(unhex('0102030405060708090A0B0C0D0E0F10'))`,
        `reinterpretAs${type}(toInt8(-1))`]),
    ...["toBool(1)", "toDate32('1969-12-31')", "toDecimal32('1.25',2)",
      "toDateTime64('1970-01-01 00:00:01.25',2,'UTC')", "toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0')",
      "toIPv4('1.2.3.4')", "toIPv6('::1')", "CAST(1 AS Enum8('one'=1))", "toFixedString('a',3)"]
      .flatMap((source) => [`reinterpretAsString(${source})`, `reinterpretAsFixedString(${source})`]),
    "reinterpret(toDecimal32('1.25',2),'Int32')", "reinterpret(toInt32(125),'Decimal32(2)')",
    "reinterpret(toFixedString('abc',3),'FixedString(2)')",
  ];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 12) {
      const query = 'SELECT ' + expressions.slice(offset, offset + 12).flatMap((expression, index) => [
        `hex(${expression}) AS v${index}`, `toTypeName(${expression}) AS t${index}`,
      ]).join(',');
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', query + ' FORMAT JSONEachRow'], {
        encoding: 'utf8', timeout: 60_000,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual((await engine.execute(query)).rows, [JSON.parse(reference.stdout)]);
    }
  });
});
