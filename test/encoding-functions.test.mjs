import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { decodeNativeBlock, encodeNativeBlock, NativeBufferReader } from '../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const digests = ['MD5', 'RIPEMD160', 'SHA1', 'SHA224', 'SHA256', 'SHA384', 'SHA512'];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-encoding-functions-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

function reference(query) {
  const result = spawnSync(binary, ['local', '--max_threads', '2', '--query', query + ' FORMAT JSONEachRow'], {
    encoding: 'utf8', timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('hex and unhex preserve bytes, odd digits, and integer widths', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT hex('é😀') AS utf8,hex(toFixedString('a',3)) AS fixed,hex(toInt8(-1)) AS i8," +
      "hex(toInt16(-1)) AS i16,hex(toUInt64(256)) AS u64,hex(toFloat32(1.5)) AS f32," +
      "hex(toDecimal32('-1.25',2)) AS decimal,hex(unhex('aBcDe')) AS odd," +
      "hex(unhex('g10f')) AS invalid,hex(unhex('00FF80C3A9')) AS binary," +
      "to_hex('abc') AS alias,hex(from_hex('616263')) AS decoded,unhex('616263') AS text",
    );
    assert.deepEqual(result.rows[0], {
      utf8: 'C3A9F09F9880', fixed: '610000', i8: 'FF', i16: 'FFFF', u64: '0100',
      f32: '0000C03F', decimal: '83FFFFFF', odd: '0ABCDE', invalid: 'FF0F',
      binary: '00FF80C3A9', alias: '616263', decoded: '616263', text: 'abc',
    });
    assert.deepEqual((await engine.execute("SELECT unhex('FF00') AS bytes")).rows[0].bytes, Buffer.from('ff00', 'hex'));
  });
});

test('standard digests return fixed-size binary strings and respect nulls', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT ' + digests.flatMap((name, index) => [
      `hex(${name}(unhex('00FF80'))) AS v${index}`, `toTypeName(${name}('abc')) AS t${index}`,
    ]).join(',') + ",hex(CAST(NULL AS Nullable(String))) AS nil,toTypeName(MD5(NULL)) AS null_type";
    const row = (await engine.execute(query)).rows[0];
    const sizes = [16, 20, 20, 28, 32, 48, 64];
    digests.forEach((name, index) => {
      assert.equal(row['v' + index], createHash(name.toLowerCase()).update(Buffer.from('00ff80', 'hex')).digest('hex').toUpperCase());
      assert.equal(row['t' + index], 'FixedString(' + sizes[index] + ')');
    });
    assert.equal(row.nil, null);
    assert.equal(row.null_type, 'Nullable(Nothing)');
    for (const query of ['SELECT hex()', 'SELECT unhex(1)', 'SELECT SHA256(1)', 'SELECT hex([1,2])',
      "SELECT hex(toDate32('1969-12-31'))", 'SELECT MD5(1,2)']) {
      await assert.rejects(engine.execute(query));
    }
  });
});

test('binary strings round trip through storage, Native, and RowBinary', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE bytes (id UInt8,s String,d FixedString(32)) ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO bytes SELECT 1,unhex('00FF80C3A9'),SHA256('abc')");
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const result = await new ClickHouseEngine(reopened).execute('SELECT id,s,d FROM bytes');
    assert.deepEqual(result.rows[0].s, Buffer.from('00ff80c3a9', 'hex'));
    const rowBinary = encodeRowBinary(result, 'RowBinary');
    assert.deepEqual(decodeRowBinary(rowBinary, 'RowBinary', result), result.rows);
    const native = encodeNativeBlock(result);
    const decoded = await decodeNativeBlock(new NativeBufferReader(native), 0);
    assert.deepEqual(decoded.rows, result.rows);
  });
});

test('binary string output agrees with ClickHouse wire formats', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const query = "SELECT unhex('00FF80C3A9') AS s,SHA256('abc') AS d";
    const result = await engine.execute(query);
    for (const format of ['RowBinary', 'Native']) {
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', query + ' FORMAT ' + format], {
        timeout: 60_000,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      const encoded = format === 'Native' ? encodeNativeBlock(result) : encodeRowBinary(result, format);
      assert.deepEqual(encoded, reference.stdout, format);
    }
  });
});

test('byte-oriented string operations preserve binary values', async () => {
  await withEngine(async (engine) => {
    const query = "SELECT hex(concat(unhex('FF00'),'é',unhex('80'))) AS joined," +
      "hex(substring(unhex('00FF80C3A9'),2,2)) AS slice,hex(substring('é',1,1)) AS partial," +
      "hex(reverse('é')) AS reversed,hex(reverse(unhex('C3A9FF00'))) AS binary_reverse," +
      "hex(lower(unhex('FF41415A00'))) AS lower_bytes,hex(upper(unhex('FF61617A00'))) AS upper_bytes," +
      "hex(replaceAll(unhex('FF01FF01'),unhex('FF01'),unhex('80'))) AS replaced," +
      "hex(replaceOne(unhex('FF01FF01'),unhex('FF01'),unhex('80'))) AS first," +
      "toString(position(unhex('FF00FF'),unhex('00FF'))) AS position," +
      "startsWith(unhex('FF00'),unhex('FF')) AS starts,endsWith(unhex('FF00'),unhex('00')) AS ends," +
      "unhex('FF') IN (unhex('FF'),unhex('FE')) AS member,unhex('FF')=unhex('FF00') AS same," +
      "toFixedString(unhex('FF'),2)=unhex('FF') AS padded," +
      "hex(substring('abc',-5,2)) AS outside,hex(substring('abcdef',2,-2)) AS negative_length," +
      "hex(substring('abcdef',-7,10)) AS overlap";
    const row = (await engine.execute(query)).rows[0];
    assert.deepEqual(row, {
      joined: 'FF00C3A980', slice: 'FF80', partial: 'C3', reversed: 'A9C3', binary_reverse: '00FFA9C3',
      lower_bytes: 'FF61617A00', upper_bytes: 'FF41415A00', replaced: '8080', first: '80FF01',
      position: '2', starts: 1, ends: 1, member: 1, same: 0, padded: 1,
      outside: '', negative_length: '626364', overlap: '616263646566',
    });
    if (binary) assert.deepEqual(row, reference(query));
  });
});

test('hex and digests agree with ClickHouse across types', { skip: !binary }, async () => {
  const expressions = [
    ...['UInt8', 'UInt16', 'UInt32', 'UInt64', 'UInt128', 'UInt256', 'Int8', 'Int16', 'Int32', 'Int64', 'Int128', 'Int256']
      .flatMap((type) => [0, 1, 15, 16, 255, -1].map((value) => `to${type}(${value})`)),
    'toFloat32(1.5)', 'toFloat32(-1.5)', 'toFloat64(-1.5)', "toDecimal32('-1.25',2)",
    "toDecimal64('1.25',2)", "toDecimal128('1.25',2)", "toDecimal256('1.25',2)",
    "toDate('1970-01-02')", "toDateTime('1970-01-01 00:00:01','UTC')",
    "toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0')", "toIPv4('0.0.0.1')", "toIPv6('2001:db8::1')",
    'toBool(1)', "'é😀'", "toFixedString('a',3)", "unhex('g10f')", "unhex('é')", 'NULL',
    'CAST(NULL AS Nullable(UInt8))', "toLowCardinality('abc')",
  ];
  const queries = [];
  for (let offset = 0; offset < expressions.length; offset += 30) {
    queries.push('SELECT ' + expressions.slice(offset, offset + 30).flatMap((expression, index) => [
      `hex(${expression}) AS v${index}`, `toTypeName(hex(${expression})) AS t${index}`,
    ]).join(','));
  }
  queries.push('SELECT ' + digests.flatMap((name, index) => [
    `hex(${name}(unhex('00FF80'))) AS v${index}`, `toTypeName(${name}(toLowCardinality('abc'))) AS t${index}`,
    `hex(${name}(toFixedString('a',3))) AS f${index}`,
  ]).join(','));
  await withEngine(async (engine) => {
    for (const query of queries) assert.deepEqual((await engine.execute(query)).rows, [reference(query)]);
  });
});
