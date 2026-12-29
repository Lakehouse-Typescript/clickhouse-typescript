import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as arrow from 'arrow-typescript';
import { tableFromIPC } from 'arrow-typescript';
import { columnarFileSchema } from '../dist/protocol/columnar-schema.js';
import { ClickHouseEngine, DynamicValue, MergeTreeStore, closeHttpServer, createHttpServer } from '../dist/index.js';
import { decodeArrow, encodeArrow } from '../dist/protocol/arrow-ipc.js';
import { rowsFromArrowTable } from '../dist/protocol/columnar.js';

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
    if (body === undefined && sql?.startsWith('SELECT') && / FORMAT Arrow(Stream)?$/.test(sql)) {
      const format = sql.endsWith('ArrowStream') ? 'ArrowStream' : 'Arrow';
      const suffix = format === 'ArrowStream' ? 'stream' : 'file';
      assert.equal(response.headers.get('content-type'), 'application/vnd.apache.arrow.' + suffix);
      assert.equal(response.headers.get('content-disposition'), 'attachment; filename="result.' + format + '"');
    }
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
        const table = tableFromIPC(data);
        assert.equal(table.schema.fields[0].type.fields.at(-1).nullable, true);
        const indices = table.batches[0].getChild('lc').indices;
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

test('Arrow HTTP preserves exact ids, prices, UTC microseconds and float embeddings across batches', async () => {
  await withServer(async (request) => {
    await request("CREATE TABLE product (id Int64, price Decimal(20, 4), label Nullable(String), " +
      "embedding Array(Float32), created DateTime64(6, 'UTC')) ENGINE=Memory");
    const vectors = {
      id: arrow.vectorFromArray([9007199254740993n, 9007199254740994n, 9007199254740995n], 'int64'),
      price: arrow.vectorFromArray([12345678901234567890n, -230001n, 1n], arrow.decimal(20, 4)),
      label: arrow.vectorFromArray(['Oslo', null, 'Lima'], 'utf8'),
      embedding: arrow.vectorFromArray([[1,0,0], [0,1,0], [0,0,1]], arrow.fixedSizeList('float32', 3, false)),
      created: arrow.vectorFromArray([1767225600123456n, -1n, 1767398400000000n], arrow.timestamp('us', 'UTC')),
    };
    const batch = arrow.recordBatchFromArrays(vectors);
    const input = new arrow.Table(batch.schema, [batch.slice(0, 1), batch.slice(1)]);
    for (const format of ['Arrow', 'ArrowStream']) {
      const data = arrow.tableToIPC(input, format === 'Arrow' ? 'file' : 'stream');
      await request('INSERT INTO product FORMAT ' + format, data);
      const result = await request('SELECT * FROM product ORDER BY id SETTINGS output_format_arrow_record_batch_size=2 FORMAT ' + format);
      const output = tableFromIPC(result);
      assert.deepEqual(output.batches.map(b => b.numRows), [2, 1]);
      assert.deepEqual(output.schema.fields[1].type, arrow.decimal(20, 4));
      assert.equal(output.schema.fields[3].type.child.type, 'float32');
      assert.equal(output.schema.fields[3].type.child.nullable, false);
      assert.deepEqual(output.toArray(), input.toArray());
      await request('TRUNCATE TABLE product');
    }
  });
});

test('Arrow decimals normalize negative scales and scales above precision without losing digits', async () => {
  const table = arrow.tableFromArrays({
    hundreds: arrow.vectorFromArray([123n, -2345n, 0n], arrow.decimal(9, -2)),
    tiny: arrow.vectorFromArray([123n, -234n, 0n], arrow.decimal(3, 8)),
  });
  for (const frame of ['file', 'stream']) {
    const data = Buffer.from(arrow.tableToIPC(table, frame));
    const format = frame === 'file' ? 'ARROW' : 'ARROWSTREAM';
    const fields = columnarFileSchema(data, format);
    assert.deepEqual(fields.map(f => f.type), ['Nullable(Decimal(11, 0))', 'Nullable(Decimal(8, 8))']);
    const schema = { columns: ['hundreds', 'tiny'], columnTypes: fields.map(f => f.type) };
    assert.deepEqual(decodeArrow(data, format, schema), [
      { hundreds: '12300', tiny: '0.00000123' },
      { hundreds: '-234500', tiny: '-0.00000234' },
      { hundreds: '0', tiny: '0.00000000' },
    ]);
    assert.deepEqual(decodeArrow(data, format, { columns: ['hundreds'], columnTypes: ['Int64'] }),
      [{ hundreds: 12300n }, { hundreds: -234500n }, { hundreds: 0n }]);
  }
  const huge = arrow.tableFromArrays({ a: arrow.vectorFromArray([1n], arrow.decimal(3, -1000)) });
  const data = Buffer.from(arrow.tableToIPC(huge, 'stream'));
  assert.throws(() => columnarFileSchema(data, 'ARROWSTREAM'), /precision/);
  assert.throws(() => decodeArrow(data, 'ARROWSTREAM', { columns: ['a'], columnTypes: ['String'] }), /precision/);
});

test('wide arrays stream past the JavaScript argument limit and preserve nullable children', () => {
  const columns = ['f', 'i', 'nullable'];
  const columnTypes = ['Array(Float64)', 'Array(Int32)', 'Array(Nullable(Float32))'];
  const values = Array.from({ length: 180000 }, (_, i) => i - 1000);
  const rows = [{ f: values, i: values, nullable: [null, 1.5] }, { f: [], i: [], nullable: [] }];
  const data = encodeArrow({ columns, columnTypes, rows, kind: 'rows' }, 'ARROWSTREAM');
  assert.deepEqual(decodeArrow(data, 'ARROWSTREAM', { columns, columnTypes }), rows);
  const dense = { columns: ['nullable'], columnTypes: ['Array(Float32)'] };
  assert.deepEqual(decodeArrow(data, 'ARROWSTREAM', dense), [{ nullable: [0, 1.5] }, { nullable: [] }]);
  assert.deepEqual(decodeArrow(data, 'ARROWSTREAM', dense, { nullAsDefault: false }),
    [{ nullable: [null, 1.5] }, { nullable: [] }]);
});

test('Arrow schema inference distinguishes missing structs from tuples of default values', () => {
  const type = arrow.struct([arrow.field('i', 'int32', false)]);
  const types = [type];
  if (arrow.runEndEncoded) types.push(arrow.runEndEncoded('int16', type));
  for (const item of types) {
    const table = arrow.tableFromArrays({
      x: arrow.vectorFromArray([null, { i: 0 }], item),
      items: arrow.vectorFromArray([[null, { i: 0 }], []], arrow.list(type)),
    });
    for (const frame of ['file', 'stream']) {
      const data = Buffer.from(arrow.tableToIPC(table, frame));
      const format = frame === 'file' ? 'ARROW' : 'ARROWSTREAM';
      const columnTypes = columnarFileSchema(data, format).map(field => field.type);
      assert.deepEqual(columnTypes, ['Nullable(Tuple(i Int32))', 'Array(Nullable(Tuple(i Int32)))']);
      assert.deepEqual(decodeArrow(data, format, { columns: ['x', 'items'], columnTypes }), [
        { x: null, items: [null, [0]] }, { x: [0], items: [] },
      ]);
    }
  }
});

test('sliced Arrow structs read children from the parent offset', () => {
  const type = arrow.struct([arrow.field('i', 'int32', false)]);
  const x = arrow.vectorFromArray([{ i: 77 }, { i: 23 }, null, { i: 42 }], type).slice(1, 4);
  const schema = { columns: ['x'], columnTypes: ['Nullable(Tuple(i Int32))'] };
  assert.deepEqual(rowsFromArrowTable(arrow.tableFromArrays({ x }), schema), [
    { x: [23] }, { x: null }, { x: [42] },
  ]);
});

if (arrow.listView && arrow.runEndEncoded) {
  test('Arrow list views and run-end encodings keep independent offsets and logical value types', () => {
    for (const makeView of [arrow.listView, arrow.largeListView]) {
      const positions = array => makeView === arrow.listView ? Int32Array.from(array) : BigInt64Array.from(array, BigInt);
      const embedding = arrow.vectorFromBuffers(makeView('float32', false), {
        length: 4, children: [arrow.vectorFromArray([1, 2, 3, 4], 'float32')],
        valueOffsets: positions([2, 0, 1, 4]), valueSizes: positions([2, 2, 2, 0]),
      });
      const price = arrow.vectorFromArray([123n, 123n, null, -1n], arrow.runEndEncoded('int16', arrow.decimal(20, 4)));
      const created = arrow.vectorFromArray([-1n, 1n, 1n, null], arrow.runEndEncoded('int64', arrow.timestamp('us', 'UTC')));
      const table = arrow.tableFromArrays({ embedding, price, created });
      const data = Buffer.from(arrow.tableToIPC(table, 'stream'));
      const fields = columnarFileSchema(data, 'ARROWSTREAM');
      assert.deepEqual(fields.map(f => f.type), [
        'Array(Float32)', 'Nullable(Decimal(20, 4))', "Nullable(DateTime64(6, 'UTC'))",
      ]);
      assert.deepEqual(decodeArrow(data, 'ARROWSTREAM', {
        columns: fields.map(f => f.name), columnTypes: fields.map(f => f.type),
      }), [
        { embedding: [3, 4], price: '0.0123', created: '-0.000001' },
        { embedding: [1, 2], price: '0.0123', created: '0.000001' },
        { embedding: [2, 3], price: null, created: '0.000001' },
        { embedding: [], price: '-0.0001', created: null },
      ]);
    }
  });
}
