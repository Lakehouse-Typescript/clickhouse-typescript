import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, DynamicValue, MergeTreeStore } from '../dist/index.js';
import { encodeNativeBlock, decodeNativeBlocks } from '../dist/protocol/native.js';
import { encodeRowBinary, decodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const expressions = [
  "toTypeName([1,'x',NULL])", "toString([1,'x',NULL])",
  "toTypeName(if(1,1,'x'))", "toString(if(0,1,'x'))",
  "toTypeName([toUInt64(1),toInt64(-1),toInt128(-2)])",
  "toTypeName([['x'],[1]])", "toTypeName(if(1,NULL,[1]))",
  "toTypeName(coalesce(1,'x'))", "toTypeName(greatest(toUInt64(1),toInt64(1),toInt128(1)))",
  "variantType(CAST('42' AS Variant(String,UInt64)))",
  "variantElement(CAST('hello' AS Variant(String,UInt64)),'String')",
  "isNull(variantElement(CAST('hello' AS Variant(String,UInt64)),'UInt64'))",
  "variantType(CAST('true' AS Variant(Bool,String)))",
  "variantType(CAST('1.25' AS Variant(Decimal(9,2),String)))",
  "variantType(CAST('[1,2]' AS Variant(Array(UInt8),String)))",
  "toString(CAST(NULL AS Variant(String,UInt8)))",
];
const scalarSql = 'SELECT ' + expressions.map((expression, index) => expression + ' AS c' + index).join(',');
const operationExpressions = [
  'CAST(7 AS Variant(String,UInt8))+1',
  'CAST(7 AS Variant(String,UInt8))-1',
  'CAST(7 AS Variant(String,UInt8))/2',
  'CAST(7 AS Variant(String,UInt8))%2',
  'CAST(7 AS Variant(String,UInt8))=7',
  "CAST('hello' AS Variant(String,UInt8)) LIKE 'h%'",
  'CAST(NULL AS Variant(String,UInt8))+1',
  'CAST(toInt64(7) AS Variant(Int64,UInt64))+1',
  'abs(CAST(toInt8(-3) AS Variant(Int8,String)))',
  'length(CAST([1,2] AS Variant(Array(UInt8),String)))',
  "lower(CAST('HELLO' AS Variant(String,UInt8)))",
  'CAST(CAST(NULL AS Variant(String,UInt8)) AS UInt64)',
  'CAST(CAST(NULL AS Variant(String,UInt8)) AS Nullable(UInt8))',
  'CAST(CAST(7 AS Variant(String,UInt8)) AS Decimal(9,2))',
  'toBool(CAST(NULL AS Variant(String,UInt8)))',
];
const operationsSql = 'SELECT ' + operationExpressions.flatMap((expression, index) => [
  `toTypeName(${expression}) AS t${index}`, `toString(${expression}) AS v${index}`,
]).join(',');
const wireSql = "SELECT number AS id, multiIf(number=0,toUInt8(42),number=1,'hello',NULL) AS v," +
  "[CAST(toUInt8(7) AS Variant(String,UInt8)),CAST('x' AS Variant(String,UInt8)),CAST(NULL AS Variant(String,UInt8))] AS a " +
  'FROM numbers(3)';
async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-variant-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally { await rm(root, { recursive: true, force: true }); }
}
function reference(sql, options = {}) {
  const result = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql], {
    timeout: 60_000, ...options,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr?.toString());
  return result.stdout;
}

test('Variant inference, casts and extraction follow ClickHouse types', async () => {
  await withEngine(async (engine) => {
    const [row] = (await engine.execute(scalarSql)).rows;
    assert.deepEqual(expressions.map((_expression, index) => row['c' + index]), [
      'Array(Variant(String, UInt8))', "[1,'x',NULL]", 'Variant(String, UInt8)', 'x',
      'Array(Int128)', 'Array(Variant(Array(String), Array(UInt8)))', 'Variant(Array(UInt8))',
      'UInt8', 'Int128', 'UInt64', 'hello', 1, 'Bool', 'Decimal(9, 2)', 'Array(UInt8)', '',
    ]);
    await assert.rejects(engine.execute("SELECT toTypeName([1,'x']) SETTINGS use_variant_as_common_type=0"), /incompatible|compatible/i);
    await assert.rejects(engine.execute('SELECT CAST(NULL AS Variant(Variant(String),UInt8))'), /Nested Variant/);
    await assert.rejects(engine.execute('SELECT CAST(NULL AS Variant(UInt8,UInt16))'), /allow_suspicious_variant_types/);
    assert.equal((await engine.execute(
      'SELECT toTypeName(CAST(NULL AS Variant(UInt8,UInt16))) AS t SETTINGS allow_suspicious_variant_types=1',
    )).rows[0].t, 'Variant(UInt16, UInt8)');
  });
});

test('Variant values survive inserts, merges and reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE values_test (id UInt8,v Variant(String,UInt8),a Array(Variant(String,UInt8))) ' +
      'ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO values_test VALUES (1,42,[1,'x',NULL]),(2,'42',['y',2]),(3,NULL,[])");
    await engine.execute('INSERT INTO values_test FORMAT JSONEachRow', { inputData: [
      '{"id":4,"v":"42","a":[3,"hello",null]}',
      '{"id":5,"v":"hello","a":[]}',
    ].join('\n') });
    await engine.execute('INSERT INTO values_test FORMAT TSV', { inputData: '6\t42\t[]\n7\t\\N\t[]\n' });
    await engine.execute('OPTIMIZE TABLE values_test FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const result = await new ClickHouseEngine(reopened).execute(
      "SELECT id,variantType(v) AS t,variantElement(v,'UInt8') AS n,variantElement(v,'String') AS s,toString(a) AS a " +
      'FROM values_test ORDER BY id',
    );
    assert.deepEqual(result.rows.map(({ id, t, n, s, a }) => [id, t, n, s, a]), [
      [1, 'UInt8', 42, null, "[1,'x',NULL]"],
      [2, 'String', null, '42', "['y',2]"],
      [3, 'None', null, null, '[]'],
      [4, 'UInt8', 42, null, "[3,'hello',NULL]"],
      [5, 'String', null, 'hello', '[]'],
      [6, 'UInt8', 42, null, '[]'],
      [7, 'None', null, null, '[]'],
    ]);
  });
});

test('Variant Native and RowBinary values round trip', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(wireSql, { nativeOutput: true });
    const native = await decodeNativeBlocks(encodeNativeBlock(result), 0);
    assert.deepEqual(native[0].rows, result.rows);
    const rowBinary = encodeRowBinary(result, 'RowBinary');
    assert.deepEqual(decodeRowBinary(rowBinary, 'RowBinary', result), result.rows);
    const damaged = Buffer.from([254]);
    assert.throws(() => decodeRowBinary(damaged, 'RowBinary', { columns: ['v'], columnTypes: ['Variant(String, UInt8)'] }),
      /discriminator/);
  });
});

test('Variant operations dispatch on the selected alternative', async () => {
  await withEngine(async (engine) => {
    const [row] = (await engine.execute(operationsSql)).rows;
    assert.deepEqual(operationExpressions.map((_expression, index) => [row['t' + index], row['v' + index]]), [
      ['Nullable(UInt16)', '8'], ['Nullable(Int16)', '6'], ['Nullable(Float64)', '3.5'],
      ['Nullable(UInt8)', '1'], ['Nullable(UInt8)', '1'], ['Nullable(UInt8)', '1'],
      ['Nullable(UInt16)', null], ['Variant(Int64, UInt64)', '8'], ['Nullable(UInt8)', '3'],
      ['Nullable(UInt64)', '2'], ['Nullable(String)', 'hello'], ['UInt64', '0'],
      ['Nullable(UInt8)', null], ['Decimal(9, 2)', '7'], ['Bool', 'false'],
    ]);
    await assert.rejects(engine.execute("SELECT CAST('hello' AS Variant(String,UInt8))+1"), /Cannot apply/);
    assert.equal((await engine.execute(
      "SELECT CAST('hello' AS Variant(String,UInt8))+1 AS v SETTINGS variant_throw_on_type_mismatch=0",
    )).rows[0].v, null);
    await assert.rejects(engine.execute(
      'SELECT CAST(CAST(NULL AS Variant(String,UInt8)) AS Variant(String))',
    ), /target Variant must extend/);
    assert.equal((await engine.execute(
      'SELECT variantType(CAST(CAST(7 AS Variant(String,UInt8)) AS Variant(String,UInt8,Date))) AS t',
    )).rows[0].t, 'UInt8');
  });
});

test('Variant operations match ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const expected = JSON.parse(reference(operationsSql + ' FORMAT JSONEachRow').toString());
    assert.deepEqual((await engine.execute(operationsSql)).rows[0], expected);
  });
});

test('Variant text and binary formats exchange with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const expected = JSON.parse(reference(scalarSql + ' FORMAT JSONEachRow').toString());
    assert.deepEqual((await engine.execute(scalarSql)).rows[0], expected);
    const result = await engine.execute(wireSql, { nativeOutput: true });
    const native = reference(wireSql + ' FORMAT Native');
    const rowBinary = reference(wireSql + ' FORMAT RowBinary');
    assert.deepEqual(encodeNativeBlock(result), native);
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), rowBinary);
    assert.deepEqual((await decodeNativeBlocks(native, 0))[0].rows, result.rows);
    assert.deepEqual(decodeRowBinary(rowBinary, 'RowBinary', result), result.rows);
    for (const [format, input] of [['Native', encodeNativeBlock(result)], ['RowBinary', encodeRowBinary(result, 'RowBinary')]]) {
      const read = spawnSync(binary, [
        'local', '--max_threads', '2', '--structure',
        'id UInt64, v Variant(String, UInt8), a Array(Variant(String, UInt8))',
        '--input-format', format, '--query', 'SELECT id,variantType(v) AS t,toString(a) AS a FROM table ORDER BY id FORMAT JSONEachRow',
      ], { input, encoding: 'utf8', timeout: 60_000 });
      assert.ifError(read.error);
      assert.equal(read.status, 0, read.stderr);
      const rows = read.stdout.trim().split('\n').map(JSON.parse);
      assert.deepEqual(rows.map((row) => row.t), ['UInt8', 'String', 'None']);
      assert.deepEqual(rows.map((row) => row.a), ["[7,'x',NULL]", "[7,'x',NULL]", "[7,'x',NULL]"]);
    }
  });
});

test('Nested LowCardinality defaults match the Native dictionary', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const sql = `SELECT tuple(CAST(7 AS Variant(String,UInt8)),toLowCardinality('abc'),
      toLowCardinality(toUInt8(7)),toLowCardinality(CAST(if(number=0,NULL,'abc') AS Nullable(String)))) AS v
      FROM numbers(3)`;
    const result = await engine.execute(sql, { nativeOutput: true });
    const native = reference(sql + ' FORMAT Native');
    assert.deepEqual(encodeNativeBlock(result), native);
    assert.deepEqual((await decodeNativeBlocks(native, 0))[0].rows, result.rows);
  });
});

test('Native preserves time zones inside compound types', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const sql = `SELECT toDateTime(123,'UTC') AS t,
      [toDateTime(123,'Europe/Berlin')] AS a,
      tuple(toNullable(toDateTime(123,'UTC')),toLowCardinality(toDateTime(123,'UTC'))) AS p,
      map('x',toDateTime(123,'UTC')) AS m`;
    const result = await engine.execute(sql, { nativeOutput: true });
    const native = reference(sql + ' FORMAT Native');
    assert.deepEqual(encodeNativeBlock(result), native);
    assert.deepEqual((await decodeNativeBlocks(native, 0))[0].rows, result.rows);
  });
});

test('Native Dynamic reads compact discriminator granules', async () => {
  for (const constant of [false, true]) {
    const rows = [7, 8, 9].map((value) => ({ v: new DynamicValue('UInt8', value) }));
    if (!constant) rows[1] = { v: new DynamicValue('Nothing', null) };
    const native = encodeNativeBlock({ columns: ['v'], columnTypes: ['Dynamic'], rows });
    const typeOffset = native.indexOf(Buffer.from('UInt8'));
    assert.notEqual(typeOffset, -1);
    const modeOffset = typeOffset + 'UInt8'.length;
    const dataOffset = modeOffset + 8;
    const prefix = Buffer.from(native.subarray(0, dataOffset));
    assert.equal(prefix.readBigUInt64LE(modeOffset), 0n);
    prefix.writeBigUInt64LE(1n, modeOffset);
    const discriminators = native.subarray(dataOffset, dataOffset + rows.length);
    const granule = constant
      ? Buffer.from([rows.length, 1, discriminators[0]])
      : Buffer.concat([Buffer.from([rows.length, 0]), discriminators]);
    const compact = Buffer.concat([prefix, granule, native.subarray(dataOffset + rows.length)]);
    assert.deepEqual((await decodeNativeBlocks(compact, 0))[0].rows, rows);
  }
});

test('Native Dynamic handles shared values and wide flattened indexes', { skip: !binary }, async () => {
  for (const count of [40, 260]) {
    const rows = Array.from({ length: count }, (_, index) => {
      const value = Buffer.alloc(index + 1);
      value[0] = 120;
      return { v: new DynamicValue(`FixedString(${index + 1})`, value) };
    });
    rows.push({ v: new DynamicValue('Nothing', null) });
    const values = Array.from({ length: count }, (_, index) =>
      `CAST(CAST('x' AS FixedString(${index + 1})) AS Dynamic)`);
    values.push('CAST(NULL AS Dynamic)');
    const sql = `SELECT arrayJoin([${values.join(',')}]) AS v`;
    for (const settings of [
      ' SETTINGS allow_suspicious_fixed_string_types=1',
      ' SETTINGS allow_suspicious_fixed_string_types=1,output_format_native_use_flattened_dynamic_and_json_serialization=1',
    ]) {
      const native = reference(sql + settings + ' FORMAT Native');
      assert.deepEqual((await decodeNativeBlocks(native, 0))[0].rows, rows);
    }
    if (count === 40) {
      const native = encodeNativeBlock({ columns: ['v'], columnTypes: ['Dynamic'], rows });
      assert.deepEqual((await decodeNativeBlocks(native, 0))[0].rows, rows);
      const read = spawnSync(binary, [
        'local', '--max_threads', '2', '--structure', 'v Dynamic', '--input-format', 'Native',
        '--query', 'SELECT dynamicType(v) AS t FROM table FORMAT JSONEachRow',
      ], { input: native, encoding: 'utf8', timeout: 60_000 });
      assert.ifError(read.error);
      assert.equal(read.status, 0, read.stderr);
      assert.deepEqual(read.stdout.trim().split('\n').map((line) => JSON.parse(line).t),
        rows.map(({ v }) => v.type === 'Nothing' ? 'None' : v.type));
    }
  }
});

test('Nested Native prefixes and JSON paths exchange with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const queries = [
      `SELECT tuple(CAST(7 AS Variant(String,UInt8)),toLowCardinality('abc'),
        CAST('hello' AS Dynamic),CAST('{"a":{"b":1},"s":"x"}' AS JSON)) AS v FROM numbers(3)`,
      `SELECT [tuple(CAST('x' AS Dynamic),CAST(7 AS Variant(String,UInt8)),
        toLowCardinality('abc'))] AS v FROM numbers(3)`,
      `SELECT CAST(if(number=0,'{"a":{"b":1},"s":"x"}','{"a":{"b":2},"t":[1,2]}')
        AS JSON(max_dynamic_paths=1)) AS v FROM numbers(3)`,
      `SELECT CAST(if(number=0,'{"a":{"b":1},"s":"x"}','{"a":{"b":2},"t":[1,2]}')
        AS JSON(a.b UInt64)) AS v FROM numbers(3)`,
    ];
    for (const sql of queries) {
      const result = await engine.execute(sql, { nativeOutput: true });
      for (const settings of ['', ' SETTINGS output_format_native_use_flattened_dynamic_and_json_serialization=1']) {
        const native = reference(sql + settings + ' FORMAT Native');
        assert.deepEqual((await decodeNativeBlocks(native, 0))[0].rows, result.rows, sql + settings);
      }
      const read = spawnSync(binary, [
        'local', '--max_threads', '2', '--structure', 'v ' + result.columnTypes[0],
        '--input-format', 'Native', '--query', 'SELECT v FROM table FORMAT JSONEachRow',
      ], { input: encodeNativeBlock(result), encoding: 'utf8', timeout: 60_000 });
      assert.ifError(read.error);
      assert.equal(read.status, 0, read.stderr);
      assert.equal(read.stdout, reference(sql + ' FORMAT JSONEachRow').toString(), sql);
    }
  });
});
