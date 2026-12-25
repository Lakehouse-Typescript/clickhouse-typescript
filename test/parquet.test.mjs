import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tableFromIPC } from 'arrow-typescript';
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
