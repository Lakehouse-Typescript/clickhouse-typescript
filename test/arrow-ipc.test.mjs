import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tableFromIPC } from 'arrow-typescript';
import { ClickHouseEngine, DynamicValue, MergeTreeStore, closeHttpServer, createHttpServer } from '../dist/index.js';
import { decodeArrow, encodeArrow } from '../dist/protocol/arrow-ipc.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const columns = [
  'id UInt64', 'u UInt64', 'i Int64', 'f Float32', 'b Bool', 's String', 'fs FixedString(5)',
  'd Date32', "dt DateTime('UTC')", "dt64 DateTime64(9, 'UTC')", 't Time64(3)', 'dec Decimal(18, 3)',
  'uuid UUID', 'ip4 IPv4', 'ip6 IPv6', 'nul Nullable(Int32)', 'arr Array(Nullable(Int32))',
  'tup Tuple(UInt8, String)', 'mp Map(String, UInt8)', "en Enum8('a' = 1, 'b' = 2)",
  'wide UInt128', 'lc LowCardinality(String)', 'dyn Dynamic', 'j JSON', 'v Variant(String, UInt8)',
];
const projection = [
  'number AS id', "toUInt64('18446744073709551615') AS u", "toInt64('-9223372036854775808') AS i",
  'toFloat32(1.25) AS f', 'true AS b', "'hello' AS s", "toFixedString('abc', 5) AS fs",
  "toDate32('1960-01-01') AS d", "toDateTime('2024-01-02 03:04:05', 'UTC') AS dt",
  "toDateTime64('2024-01-02 03:04:05.123456789', 9, 'UTC') AS dt64", "toTime64('12:34:56.123', 3) AS t",
  "toDecimal64('-123.450', 3) AS dec", "toUUID('12345678-1234-1234-1234-123456789abc') AS uuid",
  "toIPv4('1.2.3.4') AS ip4", "toIPv6('2001:db8::1') AS ip6",
  'if(number % 2 = 0, CAST(NULL AS Nullable(Int32)), toInt32(number)) AS nul',
  '[toNullable(toInt32(1)), CAST(NULL AS Nullable(Int32))] AS arr',
  "tuple(toUInt8(4), 'x') AS tup", "map('x', toUInt8(3)) AS mp", "CAST('a' AS Enum8('a' = 1, 'b' = 2)) AS en",
  "toUInt128('340282366920938463463374607431768211455') AS wide",
  "CAST('abc' AS LowCardinality(String)) AS lc", 'CAST(toUInt8(1) AS Dynamic) AS dyn',
  `CAST('{"a":1}' AS JSON) AS j`, 'CAST(toUInt8(1) AS Variant(String, UInt8)) AS v',
].join(', ');
const select = 'SELECT ' + projection + ' FROM numbers(3)';

async function withServer(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-arrow-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const server = createHttpServer(new ClickHouseEngine(store));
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
    await run(request);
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

test('Arrow file and stream round trip typed values with every codec', async () => {
  await withServer(async (request) => {
    await request('CREATE TABLE target (' + columns.join(', ') + ') ENGINE=Memory');
    const expected = await request(select + ' ORDER BY id FORMAT JSONEachRow');
    for (const format of ['Arrow', 'ArrowStream']) {
      for (const codec of ['none', 'lz4_frame', 'zstd']) {
        const data = await request(select + " SETTINGS output_format_arrow_compression_method='" + codec +
          "', output_format_arrow_record_batch_size=2, output_format_arrow_low_cardinality_as_dictionary=1 FORMAT " + format);
        const table = tableFromIPC(data);
        assert.equal(table.numRows, 3);
        assert.equal(table.batches.length, 2);
        assert.equal(table.batches[0].getChild('lc').indices.type, 'int32');
        assert.equal(table.batches[0].getChild('lc').dictionary.type, 'utf8');
        await request('INSERT INTO target FORMAT ' + format, data);
        assert.deepEqual(await request('SELECT * FROM target ORDER BY id FORMAT JSONEachRow'), expected);
        await request('TRUNCATE TABLE target');
        await request(undefined, Buffer.concat([Buffer.from('INSERT INTO target FORMAT ' + format + '\n'), data]));
        assert.deepEqual(await request('SELECT * FROM target ORDER BY id FORMAT JSONEachRow'), expected);
        await request('TRUNCATE TABLE target');
      }
    }
  });
});

test('Arrow validates framing and honors column matching settings', async () => {
  await withServer(async (request) => {
    await request('CREATE TABLE target (A UInt8, c String DEFAULT \'fallback\') ENGINE=Memory');
    const file = await request('SELECT toUInt8(7) AS a FORMAT Arrow');
    const stream = await request('SELECT toUInt8(7) AS a FORMAT ArrowStream');
    await assert.rejects(() => request('INSERT INTO target FORMAT ArrowStream', file));
    await assert.rejects(() => request('INSERT INTO target FORMAT Arrow', stream));
    await assert.rejects(() => request('INSERT INTO target FORMAT Arrow', Buffer.from('invalid')));
    await request('INSERT INTO target SETTINGS input_format_arrow_case_insensitive_column_matching=1 FORMAT Arrow', file);
    assert.equal((await request('SELECT * FROM target FORMAT JSONEachRow')).toString(), '{"A":7,"c":"fallback"}\n');
    await assert.rejects(() => request('INSERT INTO target SETTINGS input_format_arrow_allow_missing_columns=0 FORMAT Arrow', file));
    await assert.rejects(() => request("SELECT CAST(1 AS Dynamic) AS d SETTINGS output_format_arrow_unsupported_types='throw' FORMAT Arrow"));
  });
});

test('Arrow preserves null variants and dictionary values across batches', () => {
  const columns = ['v', 'lc'];
  const columnTypes = ['Variant(String, UInt8)', 'LowCardinality(Nullable(String))'];
  const rows = [
    { v: new DynamicValue('UInt8', 7), lc: null },
    { v: new DynamicValue('String', 'hello'), lc: 'a' },
    { v: null, lc: 'b' },
  ];
  for (const format of ['ARROW', 'ARROWSTREAM']) {
    for (const wide of [false, true]) {
      for (const signed of [false, true]) {
        const data = encodeArrow({ columns, columnTypes, rows, kind: 'rows', outputSettings: { arrow: {
          lowCardinalityAsDictionary: true, dictionary64BitIndices: wide,
          dictionarySignedIndices: signed, recordBatchSize: 2,
        } } }, format);
        const indices = tableFromIPC(data).batches[0].getChild('lc').indices;
        assert.equal(indices.type, (signed ? 'int' : 'uint') + (wide ? '64' : '32'));
        assert.deepEqual(decodeArrow(data, format, { columns, columnTypes }), rows);
      }
    }
  }
});

test('Arrow interoperates with ClickHouse in both directions', { skip: !binary }, async () => {
  await withServer(async (request) => {
    await request('CREATE TABLE target (' + columns.join(', ') + ') ENGINE=Memory');
    const expected = await request(select + ' ORDER BY id FORMAT JSONEachRow');
    const referenceExpected = reference(['--query', select + ' ORDER BY id FORMAT JSONEachRow']);
    for (const format of ['Arrow', 'ArrowStream']) {
      for (const codec of ['none', 'lz4_frame', 'zstd']) {
        const settings = " SETTINGS output_format_arrow_compression_method='" + codec +
          "', output_format_arrow_low_cardinality_as_dictionary=1";
        const ours = await request(select + settings + ' FORMAT ' + format);
        const read = reference([
          '--structure', columns.join(', '), '--input-format', format, '--file', '-',
          '--query', 'SELECT * FROM table ORDER BY id FORMAT JSONEachRow',
        ], ours);
        assert.equal(read.toString(), referenceExpected.toString(), format + ' ' + codec);
        const theirs = reference(['--query', select + settings + ' FORMAT ' + format]);
        await request('INSERT INTO target FORMAT ' + format, theirs);
        assert.deepEqual(await request('SELECT * FROM target ORDER BY id FORMAT JSONEachRow'), expected);
        await request('TRUNCATE TABLE target');
      }
    }
  });
});
