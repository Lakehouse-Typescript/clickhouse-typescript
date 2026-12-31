import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as arrow from 'arrow-typescript';
import { tableFromIPC } from 'arrow-typescript';
import { readParquetLayout } from 'parquet-typescript';
import { parquetFooter } from 'parquet-typescript/internal';
import { readTable } from '../dist/protocol/parquet-read.js';
import { writeTable } from '../dist/protocol/parquet-write.js';
import { decodeParquet, encodeParquet } from '../dist/protocol/parquet.js';
import { encodeRowBinaryValue } from '../dist/protocol/row-binary.js';
import { DynamicValue } from '../dist/storage/types.js';
import { columnarTableSchema } from '../dist/protocol/columnar-schema.js';
import { readParquet } from 'parquet-wasm';
import { ClickHouseEngine, MergeTreeStore, closeHttpServer, createHttpServer } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const columns = [
  'id UInt64', 'u8 UInt8', 'u16 UInt16', 'u32 UInt32', 'i8 Int8', 'i16 Int16', 'i32 Int32', 'i64 Int64',
  'f32 Float32', 'f64 Float64', 'b Bool', 's String', 'fs FixedString(5)', 'd Date', 'd32 Date32',
  "dt DateTime('UTC')", "dt64 DateTime64(9, 'UTC')", 'dec Decimal(18, 3)', 'uuid UUID', 'ip4 IPv4',
  'ip6 IPv6', 'nul Nullable(Int32)', 'arr Array(UInt8)', 'tup Tuple(UInt8, String)',
  'mp Map(String, UInt8)', "en Enum8('a' = 1, 'b' = 2)", 'wide UInt128',
];
const projection = [
  'number AS id', 'toUInt8(255) AS u8', 'toUInt16(65535) AS u16', 'toUInt32(4294967295) AS u32',
  'toInt8(-3) AS i8', 'toInt16(-300) AS i16', 'toInt32(-123456) AS i32',
  "toInt64('-12345678900') AS i64", 'toFloat32(1.25) AS f32', 'toFloat64(-3.14) AS f64',
  'true AS b', "'hello' AS s", "toFixedString('abc', 5) AS fs", "toDate('2024-01-02') AS d",
  "toDate32('1960-01-01') AS d32", "toDateTime('2024-01-02 03:04:05', 'UTC') AS dt",
  "toDateTime64('2024-01-02 03:04:05.123456789', 9, 'UTC') AS dt64", "toDecimal64('-123.450', 3) AS dec",
  "toUUID('12345678-1234-1234-1234-123456789abc') AS uuid", "toIPv4('1.2.3.4') AS ip4",
  "toIPv6('2001:db8::1') AS ip6", 'if(number % 2 = 0, CAST(NULL AS Nullable(Int32)), toInt32(number)) AS nul',
  '[toUInt8(1), toUInt8(2)] AS arr', "tuple(toUInt8(4), 'x') AS tup", "map('x', toUInt8(3)) AS mp",
  "CAST('a' AS Enum8('a' = 1, 'b' = 2)) AS en", "toUInt128('340282366920938463463374607431768211455') AS wide",
].join(', ');
const select = 'SELECT ' + projection + ' FROM numbers(4)';

async function withServer(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-parquet-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const server = createHttpServer(engine);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const request = async (sql, body) => {
    const response = await fetch(url + (body === undefined || sql === undefined ? '' : '?query=' + encodeURIComponent(sql)), {
      method: 'POST', body: body ?? sql,
    });
    const data = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, data.toString());
    return data;
  };
  try {
    await run(request, engine);
  } finally {
    await closeHttpServer(server);
    await rm(root, { recursive: true, force: true });
  }
}

function reference(args, input) {
  const result = spawnSync(binary, ['local', '--max_threads', '2', ...args], {
    input, timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('Parquet HTTP round trips typed values and accepts inline binary input', async () => {
  await withServer(async (request) => {
    await request('CREATE TABLE target (' + columns.join(', ') + ') ENGINE=Memory');
    const data = await request(select + ' FORMAT Parquet');
    assert.equal(data.subarray(0, 4).toString(), 'PAR1');
    assert.equal(data.subarray(-4).toString(), 'PAR1');
    await request('INSERT INTO target FORMAT Parquet', data);
    const expected = await request(select + ' ORDER BY id FORMAT JSONEachRow');
    const actual = await request('SELECT * FROM target ORDER BY id FORMAT JSONEachRow');
    assert.deepEqual(actual, expected);
    await request('TRUNCATE TABLE target');
    const inline = Buffer.concat([Buffer.from('INSERT INTO target FORMAT Parquet\n'), data]);
    await request(undefined, inline);
    assert.deepEqual(await request('SELECT * FROM target ORDER BY id FORMAT JSONEachRow'), expected);
    assert.equal(inline.subarray(-4).toString(), 'PAR1');
  });
});

test('Parquet settings control codecs, logical types and missing columns', async () => {
  await withServer(async (request) => {
    for (const compression of ['none', 'snappy', 'gzip', 'brotli', 'lz4', 'zstd']) {
      const data = await request("SELECT toDate('2024-01-02') AS d, toFixedString('abc', 5) AS f, " +
        "CAST('a' AS Enum8('a'=1)) AS e SETTINGS output_format_parquet_compression_method='" + compression +
        "', output_format_parquet_date_as_uint16=1, output_format_parquet_fixed_string_as_fixed_byte_array=0, " +
        'output_format_parquet_enum_as_byte_array=0, output_format_parquet_row_group_size=2 FORMAT Parquet');
      const codec = { none: 'UNCOMPRESSED', lz4: 'LZ4_RAW' }[compression] ?? compression.toUpperCase();
      const { metadata } = await readParquetLayout(data);
      assert.deepEqual(metadata.row_groups[0].columns.map(c => c.meta_data.codec), [codec, codec, codec]);
      const table = tableFromIPC(readParquet(data).intoIPCStream());
      assert.deepEqual(table.schema.fields.map((field) => String(field.type)), ['uint16', 'utf8', 'int8']);
    }
    await request('CREATE TABLE target (A UInt8, c String DEFAULT \'fallback\') ENGINE=Memory');
    const data = await request('SELECT toUInt8(7) AS a FORMAT Parquet');
    await request('INSERT INTO target SETTINGS input_format_parquet_case_insensitive_column_matching=1 FORMAT Parquet', data);
    assert.equal((await request('SELECT * FROM target FORMAT JSONEachRow')).toString(), '{"A":7,"c":"fallback"}\n');
    await assert.rejects(() => request('INSERT INTO target SETTINGS input_format_parquet_allow_missing_columns=0 FORMAT Parquet', data));
  });
});

test('Parquet handles empty results and arbitrary string bytes', async () => {
  await withServer(async (request) => {
    const empty = await request('SELECT toUInt32(number) AS n FROM numbers(0) FORMAT Parquet');
    assert.equal(tableFromIPC(readParquet(empty).intoIPCStream()).numRows, 0);
    await request('CREATE TABLE target (s String) ENGINE=Memory');
    const data = await request("SELECT unhex('00ff41') AS s FORMAT Parquet");
    await request('INSERT INTO target FORMAT Parquet', data);
    assert.equal((await request('SELECT hex(s) AS h FROM target FORMAT JSONEachRow')).toString(), '{"h":"00FF41"}\n');
  });
});

test('Parquet fills nested nulls and rejects invalid files', async () => {
  await withServer(async (request) => {
    await request('CREATE TABLE target (a Array(Int32), t Tuple(Int32, Int32)) ENGINE=Memory');
    const data = await request(
      'SELECT [toNullable(toInt32(1)), CAST(NULL AS Nullable(Int32))] AS a, ' +
      'tuple(toNullable(toInt32(2)), CAST(NULL AS Nullable(Int32))) AS t FORMAT Parquet',
    );
    await request('INSERT INTO target FORMAT Parquet', data);
    assert.equal((await request('SELECT * FROM target FORMAT JSONEachRow')).toString(),
      '{"a":[1,0],"t":[2,0]}\n');
    await assert.rejects(() => request(
      'INSERT INTO target SETTINGS input_format_null_as_default=0 FORMAT Parquet', data,
    ));
    await assert.rejects(() => request('INSERT INTO target FORMAT Parquet', Buffer.from('not a parquet file')));
    await assert.rejects(() => request('INSERT INTO target FORMAT Parquet', Buffer.alloc(0)));
  });
});

test('Parquet preserves nested maps, duplicate keys and empty entries across row groups', async () => {
  const columns = ['tuples', 'arrays', 'maps', 'nested'];
  const columnTypes = ['Map(UInt8, Tuple(UInt8, String))', 'Map(String, Array(Nullable(Int32)))',
    'Array(Map(String, Nullable(Int32)))', 'Map(String, Map(String, UInt8))'];
  const rows = [
    {
      tuples: [[2, [3, 'x']], [2, [4, 'y']]], arrays: [['a', [3, null]], ['a', []]],
      maps: [[['b', 2], ['b', null]], []], nested: [['x', [['y', 1], ['y', 2]]]],
    },
    { tuples: [], arrays: [], maps: [], nested: [] },
    { tuples: [[1, [0, '']]], arrays: [['c', [1]]], maps: [[['d', -7]]], nested: [['z', []]] },
  ];
  const file = encodeParquet({ columns, columnTypes, rows, outputSettings: { parquet: { rowGroupSize: 2 } } });
  assert.deepEqual(await decodeParquet(file, { columns, columnTypes }), rows);
  assert.deepEqual(await decodeParquet(file, { columns: ['nested'], columnTypes: [columnTypes[3]] }),
    rows.map(({ nested }) => ({ nested })));
});

test('Parquet converts numeric columns to the target types', async () => {
  await withServer(async (request) => {
    await request('CREATE TABLE target (n UInt8, f Int32, d Int32, s UInt32, b UInt8, ft String, dt String) ENGINE=Memory');
    const data = await request(
      "SELECT toInt64(300) AS n, toFloat64(12.75) AS f, toDecimal64('-12.75', 2) AS d, " +
      "'123' AS s, true AS b, toFloat64(1.25) AS ft, toDecimal64('12.750', 3) AS dt FORMAT Parquet",
    );
    await request('INSERT INTO target FORMAT Parquet', data);
    assert.equal((await request('SELECT * FROM target FORMAT JSONEachRow')).toString(),
      '{"n":44,"f":12,"d":-12,"s":123,"b":1,"ft":"1.25","dt":"12.75"}\n');
  });
});

test('Parquet preserves unsigned extrema, large decimals, and named timezones across row groups', async () => {
  const source = arrow.tableFromArrays({
    id: arrow.vectorFromArray([0n, (1n << 64n) - 1n, 3n], 'uint64'),
    n: arrow.vectorFromArray([0, 0xffff_ffff, 3], 'uint32'),
    amount: arrow.vectorFromArray([-(10n ** 59n), 1n, null], arrow.decimal(60, 12, 256)),
    at: arrow.vectorFromArray([-1n, 1n, 2n], arrow.timestamp('ns', 'Europe/Berlin')),
  });
  const file = writeTable(source, { rowGroupSize: 2 });
  const footer = file.subarray(file.length - 8 - file.readUInt32LE(file.length - 8), -8);
  const { metadata } = parquetFooter.parseParquetFooter(footer);
  assert.deepEqual(metadata.row_groups.map(group => group.num_rows), [2n, 1n]);
  for (const [i, length] of [8, 4].entries()) {
    const stats = metadata.row_groups[0].columns[i].meta_data.statistics;
    // A writer can omit bounds. Inverted bounds lose rows in predicate-aware readers.
    if (stats?.min_value !== undefined || stats?.max_value !== undefined) {
      // Footer versions return either encoded bytes or the signed physical word.
      const unsigned = bound => bound instanceof Uint8Array
        ? BigInt('0x' + Buffer.from(bound).reverse().toString('hex'))
        : BigInt.asUintN(length * 8, BigInt(bound));
      assert.equal(unsigned(stats.min_value), 0n);
      assert.equal(unsigned(stats.max_value), (1n << BigInt(length * 8)) - 1n);
    }
  }
  const decoded = await readTable(file);
  assert.deepEqual(decoded.batches.map(batch => batch.numRows), [2, 1]);
  for (const table of [decoded, tableFromIPC(readParquet(file).intoIPCStream())]) {
    assert.deepEqual(table.schema.fields[3].type, source.schema.fields[3].type);
    assert.deepEqual(table.toArray(), source.toArray());
  }
});

test('Parquet infers the schema from the footer and reads just the requested columns', async () => {
  const source = arrow.tableFromArrays({ id: [1, 2, 3], payload: ['one', 'two', 'three'] });
  const file = writeTable(source, { compression: 'none' });
  const { metadata } = await readParquetLayout(file);
  const payload = metadata.row_groups[0].columns[1].meta_data;
  const start = Number(payload.dictionary_page_offset ?? payload.data_page_offset);
  file.fill(0, start, start + Number(payload.total_compressed_size));
  const schema = await readTable(file, { schemaOnly: true });
  assert.deepEqual(schema.schema.fields.map(field => field.name), ['id', 'payload']);
  assert.equal(schema.numRows, 0);
  const rows = await decodeParquet(file, { columns: ['ID'], columnTypes: ['UInt32'] }, { caseInsensitiveColumnMatching: true });
  assert.deepEqual(rows, [{ ID: 1 }, { ID: 2 }, { ID: 3 }]);
  assert.equal((await decodeParquet(file, { columns: ['missing'], columnTypes: ['String'] })).length, 3);
  await assert.rejects(readTable(file), /Invalid Parquet input/);
});

test('Parquet keeps Arrow extension metadata for UUID inference and exact Dynamic values', async () => {
  const value = new DynamicValue('UInt64', 9007199254740993n);
  const uuid = { kind: 'fixedSizeBinary', byteWidth: 16 };
  const schema = arrow.schema([
    arrow.field('uuid', uuid, false, { 'ARROW:extension:name': 'arrow.uuid' }),
    arrow.field('x', 'binary', false, { 'ARROW:extension:name': 'clickhouse.opaque', 'ARROW:extension:metadata': 'Dynamic' }),
  ]);
  const batch = new arrow.RecordBatch(schema, [
    arrow.vectorFromArray([Buffer.alloc(16)], uuid),
    arrow.vectorFromArray([encodeRowBinaryValue('Dynamic', value)], 'binary'),
  ], 1);
  const file = writeTable(new arrow.Table(schema, [batch]), {});
  const inferred = columnarTableSchema(await readTable(file, { schemaOnly: true }));
  assert.deepEqual(inferred.map(column => column.type), ['UUID', 'Dynamic']);
  assert.deepEqual(await decodeParquet(file, { columns: ['x'], columnTypes: ['Dynamic'] }), [{ x: value }]);
});

test('Parquet interoperates with ClickHouse in both directions', { skip: !binary }, async () => {
  await withServer(async (request) => {
    const ours = await request(select + ' FORMAT Parquet');
    const expected = reference(['--query', select + ' ORDER BY id FORMAT JSONEachRow']);
    const fromOurs = reference([
      '--structure', columns.join(', '), '--input-format', 'Parquet', '--file', '-',
      '--query', 'SELECT * FROM table ORDER BY id FORMAT JSONEachRow',
    ], ours);
    assert.equal(fromOurs.toString(), expected.toString());
    const fromReference = reference(['--query', select + ' FORMAT Parquet']);
    await request('CREATE TABLE target (' + columns.join(', ') + ') ENGINE=Memory');
    await request('INSERT INTO target FORMAT Parquet', fromReference);
    assert.deepEqual(await request('SELECT * FROM target ORDER BY id FORMAT JSONEachRow'),
      await request(select + ' ORDER BY id FORMAT JSONEachRow'));
  });
});

test('Parquet reads each ClickHouse compression codec', { skip: !binary }, async () => {
  await withServer(async (request) => {
    await request('CREATE TABLE target (n UInt64, s String) ENGINE=Memory');
    for (const compression of ['none', 'snappy', 'gzip', 'brotli', 'lz4', 'zstd']) {
      const data = reference(['--query', "SELECT number AS n, repeat('hello', 4) AS s FROM numbers(3) " +
        "SETTINGS output_format_parquet_compression_method='" + compression + "' FORMAT Parquet"]);
      await request('INSERT INTO target FORMAT Parquet', data);
    }
    assert.equal((await request('SELECT count() AS n FROM target FORMAT JSONEachRow')).toString(), '{"n":18}\n');
  });
});
