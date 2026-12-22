import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, closeHttpServer, createHttpServer } from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary, encodeRowBinaryDynamicValue } from '../dist/protocol/row-binary.js';
import { DynamicValue } from '../dist/storage/types.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-json-serialization-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('toJSONString preserves types, escaping, and nested values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toJSONString(NULL) AS nil," +
      "toJSONString(tuple(toUInt64(42),toDecimal64('1.2000',4),true,toFloat64('nan'))) AS scalars," +
      "toJSONString(map('a/b',toUInt64(42),'b',toUInt64(9))) AS mapping," +
      "toJSONString(CAST((1,NULL,'a/b') AS Tuple(a UInt64,b Nullable(String),c String))) AS named," +
      "toJSONString(toFixedString('a',3)) AS fixed," +
      "toJSONString(toDate('2024-01-02')) AS day",
    );
    assert.deepEqual(result.rows[0], {
      nil: null, scalars: '[42,1.2,true,null]', mapping: '{"a\\/b":42,"b":9}',
      named: '{"a":1,"b":null,"c":"a\\/b"}', fixed: '"a\\u0000\\u0000"', day: '"2024-01-02"',
    });
    assert.deepEqual((await engine.execute(
      "SELECT toTypeName(toJSONString(NULL)) AS nil," +
      "toTypeName(toJSONString(JSONExtract('1','Dynamic'))) AS dynamic," +
      "toTypeName(toJSONString(CAST('x' AS LowCardinality(String)))) AS low",
    )).rows[0], { nil: 'Nullable(Nothing)', dynamic: 'Nullable(String)', low: 'LowCardinality(String)' });
    await assert.rejects(engine.execute('SELECT toJSONString(1,2)'));
  });
});

test('JSON serialization settings apply to nested values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toJSONString(CAST((1,NULL,'a/b') AS Tuple(a UInt64,b Nullable(String),c String))) AS named," +
      "toJSONString(map(toUInt64(42),toDecimal64('1.2000',4))) AS mapping," +
      "toJSONString([toFloat64('nan'),toFloat64('inf'),toFloat64(1.5)]) AS floats," +
      "toJSONString(CAST('{\"z\":2,\"a\":1,\"n\":null}' AS JSON)) AS json" +
      " SETTINGS output_format_json_quote_64bit_integers=1,output_format_json_quote_64bit_floats=1," +
      "output_format_json_quote_decimals=1,output_format_decimal_trailing_zeros=1," +
      "output_format_json_quote_denormals=1,output_format_json_skip_null_value_in_named_tuples=1," +
      "output_format_json_map_as_array_of_tuples=1,output_format_json_escape_forward_slashes=0",
    );
    assert.deepEqual(result.rows[0], {
      named: '{"a":"1","c":"a/b"}', mapping: '[{"keys":"42","values":"1.2000"}]',
      floats: '["nan","inf","1.5"]', json: '{"a":"1","z":"2"}',
    });
    assert.equal((await engine.execute(
      "SELECT toJSONString(CAST((1,NULL) AS Tuple(a UInt8,b Nullable(String)))) AS t " +
      "SETTINGS output_format_json_named_tuples_as_objects=0,output_format_json_skip_null_value_in_named_tuples=1",
    )).rows[0].t, '[1,null]');
  });
});

test('Dynamic JSON inference follows settings and retains earlier alternatives per query', async () => {
  await withEngine(async (engine) => {
    const values = ['"2024-01-02"', '"abc"', '"2024-01-03"', '"2024-01-02 01:02:03"'];
    const sql = "SELECT dynamicType(JSONExtract(x,'Dynamic')) AS t,toJSONString(JSONExtract(x,'Dynamic')) AS s " +
      'FROM (SELECT arrayJoin([' + values.map(quote).join(',') + ']) AS x)';
    assert.deepEqual((await engine.execute(sql)).rows, [
      { t: 'Date', s: '"2024-01-02"' }, { t: 'String', s: '"abc"' },
      { t: 'Date', s: '"2024-01-03"' }, { t: 'String', s: '"2024-01-02 01:02:03"' },
    ]);
    assert.deepEqual((await engine.execute(
      "SELECT dynamicType(JSONExtract('\"2024-01-02\"','Dynamic')) AS date," +
      "dynamicType(JSONExtract('\"123\"','Dynamic')) AS number," +
      "dynamicType(JSONExtract('[1,2.5]','Dynamic')) AS array" +
      " SETTINGS input_format_try_infer_dates=0,input_format_json_try_infer_numbers_from_strings=1",
    )).rows[0], { date: 'DateTime', number: 'Int64', array: 'Array(Nullable(Float64))' });
    assert.equal((await engine.execute(
      "SELECT dynamicType(JSONExtract('\"2024-01-02\"','Dynamic')) AS t " +
      "SETTINGS input_format_try_infer_dates=0,input_format_try_infer_datetimes=0",
    )).rows[0].t, 'String');
    assert.equal((await engine.execute(
      "SELECT dynamicType(JSONExtract('\"2024-01-02\"','Dynamic')) AS t",
    )).rows[0].t, 'Date');
  });
});

test('native JSON fields retain numeric types through storage and binary formats', async () => {
  const document = '{"i":1,"f":1.0,"a":[1,2.0],"n":{"x":-0.0},"d":"2024-01-02","o":[{"x":1}]}';
  const select = "SELECT toTypeName(j.i) AS t,dynamicType(j.i) AS i,dynamicType(j.f) AS f," +
    "dynamicType(j.a) AS a,dynamicType(j.n.x) AS n,dynamicType(j.d) AS d,dynamicType(j.o) AS o," +
    "dynamicType(j.missing) AS missing,toJSONString(j) AS json,toString(j) AS text FROM ";
  const settings = ' SETTINGS output_format_json_quote_64bit_integers=1';
  const expected = {
    t: 'Dynamic', i: 'Int64', f: 'Float64', a: 'Array(Nullable(Float64))', n: 'Float64', d: 'Date',
    o: 'Array(JSON(max_dynamic_types=16, max_dynamic_paths=256))', missing: 'None',
    json: '{"a":[1,2],"d":"2024-01-02","f":1,"i":"1","n":{"x":-0},"o":[{"x":"1"}]}',
    text: '{"a":[1,2],"d":"2024-01-02","f":1,"i":"1","n":{"x":-0},"o":[{"x":"1"}]}',
  };
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-json-fields-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const expression = "CAST(" + quote(document) + ' AS JSON)';
    const result = await engine.execute('SELECT ' + expression + ' AS j');
    assert.deepEqual((await engine.execute(select + '(SELECT ' + expression + ' AS j)' + settings)).rows[0], expected);
    const native = encodeNativeBlock(result);
    const rowBinary = encodeRowBinary(result, 'RowBinary');
    const decoded = [
      (await decodeNativeBlocks(native, 0))[0].rows,
      decodeRowBinary(rowBinary, 'RowBinary', result),
    ];
    await engine.execute('CREATE TABLE events (id UInt8,j JSON) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO events VALUES (1,' + quote(document) + ')');
    await engine.execute('INSERT INTO events FORMAT JSONEachRow', { inputData: '{"id":2,"j":' + document + '}' });
    await engine.execute('CREATE TABLE imported (j JSON) ENGINE=MergeTree ORDER BY tuple()');
    for (const rows of decoded) await engine.executeNativeInsert('INSERT INTO imported FORMAT Native', rows);
    await engine.execute('OPTIMIZE TABLE events FINAL');
    await engine.execute('OPTIMIZE TABLE imported FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const restored = new ClickHouseEngine(reopened);
    assert.deepEqual((await restored.execute(select + 'events ORDER BY id' + settings)).rows, [expected, expected]);
    assert.deepEqual((await restored.execute(select + 'imported' + settings)).rows, [expected, expected]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('typed Dynamic JSON paths retain their types in queries and binary formats', async () => {
  await withEngine(async (engine) => {
    const type = 'JSON(a Dynamic,b Dynamic,c Dynamic,d Dynamic,e Dynamic,f Dynamic,n.x Dynamic)';
    const document = '{"a":1.0,"b":{"x":1},"c":[1,2.0],"d":null,"e":[{"x":1}],"f":"2024-01-02","n":{"x":-0.0}}';
    const query = 'SELECT CAST(' + quote(document) + ' AS ' + type + ') AS j';
    const select = 'SELECT dynamicType(j.a) AS a,dynamicType(j.b) AS b,dynamicType(j.c) AS c,' +
      'dynamicType(j.d) AS d,dynamicType(j.e) AS e,dynamicType(j.f) AS f,dynamicType(j.n.x) AS n FROM ';
    const expected = {
      a: 'Float64', b: 'JSON', c: 'Array(Nullable(Float64))', d: 'None',
      e: 'Array(JSON)', f: 'Date', n: 'Float64',
    };
    const result = await engine.execute(query);
    assert.deepEqual((await engine.execute(select + '(' + query + ')')).rows[0], expected);
    assert.equal((await engine.execute('SELECT toJSONString(j) AS json FROM (' + query + ')')).rows[0].json,
      '{"a":1,"b":{"x":1},"c":[1,2],"d":null,"e":[{"x":1}],"f":"2024-01-02","n":{"x":-0}}');
    for (const format of ['RowBinary', 'Native']) {
      const bytes = format === 'Native' ? encodeNativeBlock(result) : encodeRowBinary(result, format);
      const rows = format === 'Native' ? (await decodeNativeBlocks(bytes, 0))[0].rows :
        decodeRowBinary(bytes, format, result);
      const table = 'imported_' + format;
      await engine.execute('CREATE TABLE ' + table + ' (j ' + type + ') ENGINE=MergeTree ORDER BY tuple()');
      await engine.executeNativeInsert('INSERT INTO ' + table + ' FORMAT Native', rows);
      assert.deepEqual((await engine.execute(select + table)).rows[0], expected, format);
      if (!binary) continue;
      const read = spawnSync(binary, [
        'local', '--max_threads', '2', '--structure', 'j ' + type, '--input-format', format,
        '--file', '-', '--query', select + 'table FORMAT JSONEachRow',
      ], { input: bytes, encoding: 'utf8', timeout: 30_000 });
      assert.ifError(read.error);
      assert.equal(read.status, 0, read.stderr);
      assert.deepEqual(JSON.parse(read.stdout), expected, format);
      const written = spawnSync(binary, ['local', '--max_threads', '2', '--query', query + ' FORMAT ' + format],
        { timeout: 30_000 });
      assert.ifError(written.error);
      assert.equal(written.status, 0, written.stderr.toString());
      const referenceRows = format === 'Native' ? (await decodeNativeBlocks(written.stdout, 0))[0].rows :
        decodeRowBinary(written.stdout, format, result);
      await engine.executeNativeInsert('INSERT INTO ' + table + ' FORMAT Native', referenceRows);
      assert.deepEqual((await engine.execute(select + table)).rows, [expected, expected], format);
    }
  });
});

test('Native JSON retains explicitly typed dynamic and shared values', async () => {
  await withEngine(async (engine) => {
    const types = ['JSON(a Dynamic,b Dynamic,c Dynamic)', 'JSON(max_dynamic_paths=0)'];
    const schema = { columns: ['j', 'shared'], columnTypes: types };
    const json = (entries) => Buffer.concat([
      Buffer.from([entries.length]),
      ...entries.flatMap(([path, type, value]) => [
        Buffer.from([path.length]), Buffer.from(path), encodeRowBinaryDynamicValue(new DynamicValue(type, value)),
      ]),
    ]);
    const input = Buffer.concat([
      json([['a', 'UInt8', 7], ['b', 'Float32', 1.25], ['c', 'String', '2024-01-02']]),
      json([['x', 'Int8', -2]]),
    ]);
    await engine.execute('CREATE TABLE source (j ' + types[0] + ',shared ' + types[1] + ') ENGINE=MergeTree ORDER BY tuple()');
    await engine.executeNativeInsert('INSERT INTO source FORMAT Native', decodeRowBinary(input, 'RowBinary', schema));
    const select = 'SELECT dynamicType(j.a) AS a,dynamicType(j.b) AS b,dynamicType(j.c) AS c,' +
      'dynamicType(shared.x) AS x FROM ';
    const expected = { a: 'UInt8', b: 'Float32', c: 'String', x: 'Int8' };
    assert.deepEqual((await engine.execute(select + 'source')).rows[0], expected);
    const result = await engine.execute('SELECT j,shared FROM source');
    const bytes = encodeNativeBlock(result);
    const rows = (await decodeNativeBlocks(bytes, 0))[0].rows;
    await engine.execute('CREATE TABLE restored (j ' + types[0] + ',shared ' + types[1] + ') ENGINE=MergeTree ORDER BY tuple()');
    await engine.executeNativeInsert('INSERT INTO restored FORMAT Native', rows);
    assert.deepEqual((await engine.execute(select + 'restored')).rows[0], expected);
    if (binary) {
      const read = spawnSync(binary, [
        'local', '--max_threads', '2', '--structure', 'j ' + types[0] + ',shared ' + types[1],
        '--input-format', 'Native', '--file', '-', '--query', select + 'table FORMAT JSONEachRow',
      ], { input: bytes, encoding: 'utf8', timeout: 30_000 });
      assert.ifError(read.error);
      assert.equal(read.status, 0, read.stderr);
      assert.deepEqual(JSON.parse(read.stdout), expected);
    }
  });
});

test('typed JSON dates honor the input format', async () => {
  await withEngine(async (engine) => {
    for (const type of ["DateTime('UTC')", "DateTime64(3,'UTC')"]) {
      for (const input of ['1', '2.5', '20240102', '12/31/2024', '2024-01-02T03:04:05Z']) {
        for (const mode of ['basic', 'best_effort', 'best_effort_us']) {
          const sql = 'SELECT toJSONString(CAST(' + quote('{"a":' + JSON.stringify(input) + '}') +
            ' AS JSON(a ' + type + '))) AS v SETTINGS date_time_input_format=' + quote(mode);
          let actual;
          try { actual = (await engine.execute(sql)).rows[0].v; } catch { actual = undefined; }
          if (binary) {
            const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow'],
              { input: '', encoding: 'utf8', timeout: 30_000 });
            assert.ifError(reference.error);
            if (reference.status === 0) assert.equal(actual, JSON.parse(reference.stdout).v, sql);
            else assert.equal(actual, undefined, sql);
          } else if (mode !== 'basic') {
            assert.notEqual(actual, undefined, sql);
          }
        }
      }
    }
  });
});

test('typed JSON scaled values survive Native inserts and MergeTree reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-json-scaled-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const type = "JSON(a Decimal64(2),b DateTime64(3,'UTC'),c Array(Decimal128(5))," +
      "d Tuple(x UInt64,y DateTime64(6,'UTC')),e Map(String,Decimal64(2)),f IPv4)";
    const document = '{"a":"1234567890123456.78","b":"2024-01-02 03:04:05.123",' +
      '"c":["123456789012345678901.12345"],"d":{"x":18446744073709551615,"y":"2024-01-02 03:04:05.123456"},' +
      '"e":{"x":"1.23"},"f":"1.2.3.4"}';
    const source = 'SELECT CAST(' + quote(document) + ' AS ' + type + ') AS j';
    const result = await engine.execute(source);
    const expected = (await engine.execute('SELECT toJSONString(j) AS v FROM (' + source + ')')).rows[0].v;
    const bytes = encodeNativeBlock(result);
    const rows = (await decodeNativeBlocks(bytes, 0))[0].rows;
    await engine.execute('CREATE TABLE scaled (j ' + type + ') ENGINE=MergeTree ORDER BY tuple()');
    await engine.executeNativeInsert('INSERT INTO scaled FORMAT Native', rows);
    await engine.execute('INSERT INTO scaled VALUES (' + quote(document) + ')');
    await engine.execute('OPTIMIZE TABLE scaled FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const restored = new ClickHouseEngine(reopened);
    assert.deepEqual((await restored.execute('SELECT toJSONString(j) AS v FROM scaled')).rows,
      [{ v: expected }, { v: expected }]);
    if (binary) {
      const reference = spawnSync(binary, [
        'local', '--max_threads', '2', '--structure', 'j ' + type, '--input-format', 'Native', '--file', '-',
        '--query', 'SELECT toJSONString(j) AS v FROM table FORMAT JSONEachRow',
      ], { input: bytes, encoding: 'utf8', timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.equal(JSON.parse(reference.stdout).v, expected);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('invalid typed JSON paths can use their declared defaults', async () => {
  await withEngine(async (engine) => {
    const type = 'JSON(a UInt8,b Nullable(UInt8),c Array(UInt8),d Tuple(x UInt8,y String),' +
      'e Map(String,UInt8),nested.bad UInt8,nested.keep String)';
    const document = '{"a":{"x":1},"b":"bad","c":[1,"bad"],"d":{"x":"bad","y":"ok"},' +
      '"e":{"x":1,"y":"bad"},"nested":{"bad":"bad","keep":"yes","other":7},"z":1}';
    const source = 'CAST(' + quote(document) + ' AS ' + type + ')';
    const select = 'SELECT toJSONString(j) AS json,JSONAllPaths(j) AS paths FROM (SELECT ' + source + ' AS j)';
    await assert.rejects(engine.execute(select));
    const expected = {
      json: '{"a":0,"b":null,"c":[],"d":{"x":0,"y":""},"e":{},' +
        '"nested":{"bad":0,"keep":"yes","other":7},"z":1}',
      paths: ['a', 'b', 'c', 'd', 'e', 'nested.bad', 'nested.keep', 'nested.other', 'z'],
    };
    const settings = ' SETTINGS type_json_skip_invalid_typed_paths=1';
    assert.deepEqual((await engine.execute(select + settings)).rows[0], expected);
    await engine.execute('CREATE TABLE skipped (j ' + type + ') ENGINE=Memory');
    await engine.execute('INSERT INTO skipped' + settings + ' FORMAT JSONEachRow', {
      inputData: '{"j":' + document + '}',
    });
    assert.deepEqual((await engine.execute('SELECT toJSONString(j) AS json,JSONAllPaths(j) AS paths FROM skipped')).rows[0],
      expected);
    if (binary) {
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', select + settings + ' FORMAT JSONEachRow'],
        { input: '', encoding: 'utf8', timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual(JSON.parse(reference.stdout), expected);
    }
  });
});

test('typed JSON scalars follow ClickHouse input conversions', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['UInt8', '"2.5"', 2],
      ['Int64', '"-2.5"', -2],
      ['UInt128', '"2.5"', 2],
      ['Bool', '"2.5"', true],
      ['String', '-0.0', '-0'],
      ['String', '{"z":1,"b":[2.0,true,"x/y"]}', '{"z":1,"b":[2,true,"x\\/y"]}'],
      ['FixedString(4)', '1', '1\0\0\0'],
      ['Date', '"2024-01-02"', '2024-01-02'],
    ];
    for (const [type, input, expected] of cases) {
      const expression = 'CAST(' + quote('{"a":' + input + '}') + ' AS JSON(a ' + type + '))';
      const sql = 'SELECT toJSONString(' + expression + ') AS v';
      const value = (await engine.execute(sql)).rows[0].v;
      assert.equal(JSON.parse(value).a, expected, type + ' ' + input);
      if (binary) {
        const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow'],
          { input: '', encoding: 'utf8', timeout: 30_000 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr);
        assert.equal(value, JSON.parse(reference.stdout).v, type + ' ' + input);
      }
    }
    for (const [type, input] of [
      ['UInt8', '{}'], ['Bool', '"true"'], ['Decimal64(2)', '{}'],
      ['Date', '1'], ['IPv4', '1'], ['Map(String,UInt8)', '[]'],
    ]) {
      await assert.rejects(engine.execute(
        'SELECT CAST(' + quote('{"a":' + input + '}') + ' AS JSON(a ' + type + '))',
      ));
    }
  });
});

test('typed JSON tuples accept named fields, defaults, and nested containers', async () => {
  await withEngine(async (engine) => {
    const type = 'JSON(a Tuple(x UInt8,y String),b Array(Tuple(x UInt8,y Nullable(String))),' +
      'c Map(String,Tuple(x UInt8,y String)),d Tuple(UInt8,String))';
    const document = '{"a":{"y":"v","x":"2","unused":5},"b":[{"x":1},{"y":null},null,[3,"w",9]],' +
      '"c":{"a.b":{"x":4,"y":5}},"d":{"z":7,"a":"q"}}';
    const expression = 'CAST(' + quote(document) + ' AS ' + type + ')';
    const select = 'SELECT toJSONString(' + expression + ') AS json,JSONAllPaths(' + expression + ') AS paths';
    const expected = {
      json: '{"a":{"x":2,"y":"v"},"b":[{"x":1,"y":null},{"x":0,"y":null},{"x":0,"y":null},{"x":3,"y":"w"}],' +
        '"c":{"a.b":{"x":4,"y":"5"}},"d":[7,"q"]}',
      paths: ['a', 'b', 'c', 'd'],
    };
    assert.deepEqual((await engine.execute(select)).rows[0], expected);
    const result = await engine.execute('SELECT ' + expression + ' AS j');
    const rows = (await decodeNativeBlocks(encodeNativeBlock(result), 0))[0].rows;
    await engine.execute('CREATE TABLE tuples (j ' + result.columnTypes[0] + ') ENGINE=Memory');
    await engine.executeNativeInsert('INSERT INTO tuples FORMAT Native', rows);
    assert.deepEqual((await engine.execute(
      'SELECT toJSONString(j) AS json,JSONAllPaths(j) AS paths FROM tuples',
    )).rows[0], expected);
    for (const invalid of ['{"a":{}}', '{"a":{"unknown":1}}', '{"a":[]}', '{"a":{"x":300}}']) {
      await assert.rejects(engine.execute('SELECT CAST(' + quote(invalid) + ' AS ' + type + ')'));
    }
    if (binary) {
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', select + ' FORMAT JSONEachRow'],
        { input: '', encoding: 'utf8', timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual(JSON.parse(reference.stdout), expected);
    }
  });
});

test('typed JSON containers and nested inference limits retain their types', async () => {
  await withEngine(async (engine) => {
    const container = "CAST('{\"a\":[1,\"x\"],\"b\":{\"x\":1},\"c\":[1,2.5,null]}' AS " +
      'JSON(a Tuple(UInt8,String),b Map(String,UInt8),c Array(Nullable(Float64))))';
    assert.deepEqual((await engine.execute('SELECT toJSONString(' + container + ') AS json,JSONAllPaths(' +
      container + ') AS paths')).rows[0], {
      json: '{"a":[1,"x"],"b":{"x":1},"c":[1,2.5,null]}', paths: ['a', 'b', 'c'],
    });
    const containerResult = await engine.execute('SELECT ' + container + ' AS j');
    const containerBytes = encodeNativeBlock(containerResult);
    const containerRows = (await decodeNativeBlocks(containerBytes, 0))[0].rows;
    await engine.execute('CREATE TABLE containers (j ' + containerResult.columnTypes[0] + ') ENGINE=Memory');
    await engine.executeNativeInsert('INSERT INTO containers FORMAT Native', containerRows);
    const containerExpected = { json: '{"a":[1,"x"],"b":{"x":1},"c":[1,2.5,null]}', paths: ['a', 'b', 'c'] };
    assert.deepEqual((await engine.execute('SELECT toJSONString(j) AS json,JSONAllPaths(j) AS paths FROM containers')).rows[0],
      containerExpected);
    if (binary) {
      const reference = spawnSync(binary, [
        'local', '--max_threads', '2', '--structure', 'j ' + containerResult.columnTypes[0],
        '--input-format', 'Native', '--file', '-', '--query',
        'SELECT toJSONString(j) AS json,JSONAllPaths(j) AS paths FROM table FORMAT JSONEachRow',
      ], { input: containerBytes, encoding: 'utf8', timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual(JSON.parse(reference.stdout), containerExpected);
    }
    for (const [index, [options, expected]] of [
      ['max_dynamic_types=0,max_dynamic_paths=0', 'Array(JSON(max_dynamic_types=0, max_dynamic_paths=0))'],
      ['max_dynamic_types=4,max_dynamic_paths=10', 'Array(JSON(max_dynamic_types=2, max_dynamic_paths=2))'],
      ['max_dynamic_types=64,max_dynamic_paths=4096', 'Array(JSON)'],
    ].entries()) {
      const source = "CAST('{\"a\":[{\"x\":1}]}' AS JSON(" + options + '))';
      const sql = 'SELECT dynamicType(j.a) AS type FROM (SELECT ' + source + ' AS j)';
      assert.equal((await engine.execute(sql)).rows[0].type, expected);
      const result = await engine.execute('SELECT ' + source + ' AS j');
      const decoded = (await decodeNativeBlocks(encodeNativeBlock(result), 0))[0].rows;
      const table = 'restored_' + index;
      await engine.execute('CREATE TABLE ' + table + ' (j ' + result.columnTypes[0] + ') ENGINE=Memory');
      await engine.executeNativeInsert('INSERT INTO ' + table + ' FORMAT Native', decoded);
      assert.equal((await engine.execute('SELECT dynamicType(j.a) AS type FROM ' + table)).rows[0].type, expected);
      if (binary) {
        const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow'],
          { encoding: 'utf8', timeout: 30_000 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr);
        assert.equal(JSON.parse(reference.stdout).type, expected);
      }
    }
  });
});

test('Native JSON preserves the first dynamic paths in document order', async () => {
  await withEngine(async (engine) => {
    const type = 'JSON(max_dynamic_paths=1)';
    const select = 'SELECT JSONDynamicPaths(j) AS dynamic,JSONSharedDataPaths(j) AS shared FROM ';
    for (const [index, [document, expected]] of [
      ['{"z":1,"y":2,"a":3}', { dynamic: ['z'], shared: ['a', 'y'] }],
      ['{"3":1,"2":2,"1":3}', { dynamic: ['3'], shared: ['1', '2'] }],
    ].entries()) {
      const source = 'SELECT CAST(' + quote(document) + ' AS ' + type + ') AS j';
      const result = await engine.execute(source);
      const bytes = encodeNativeBlock(result);
      const rows = (await decodeNativeBlocks(bytes, 0))[0].rows;
      const table = 'restored_' + index;
      await engine.execute('CREATE TABLE ' + table + ' (j ' + type + ') ENGINE=Memory');
      await engine.executeNativeInsert('INSERT INTO ' + table + ' FORMAT Native', rows);
      assert.deepEqual((await engine.execute(select + table)).rows[0], expected);
      if (binary) {
        const reference = spawnSync(binary, [
          'local', '--max_threads', '2', '--structure', 'j ' + type, '--input-format', 'Native',
          '--file', '-', '--query', select + 'table FORMAT JSONEachRow',
        ], { input: bytes, encoding: 'utf8', timeout: 30_000 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr);
        assert.deepEqual(JSON.parse(reference.stdout), expected);
      }
    }
  });
});

test('native JSON inference settings are retained after inserts, merges, and reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-json-inference-'));
  const document = '{"d":"2024/1/2","s":"123","a":["123","456"],"dates":["2024/1/2","2024-01-03"]}';
  const inserts = [
    'INSERT INTO events SETTINGS input_format_try_infer_dates=0,input_format_try_infer_datetimes=0 VALUES (1,',
    'INSERT INTO events VALUES (2,',
    'INSERT INTO events SETTINGS input_format_json_try_infer_numbers_from_strings=1 VALUES (3,',
    'INSERT INTO events SETTINGS input_format_try_infer_dates=0,input_format_try_infer_datetimes=0,' +
      'input_format_json_try_infer_numbers_from_strings=1 VALUES (4,',
  ].map((prefix) => prefix + quote(document) + ')');
  const select = 'SELECT id,dynamicType(j.d) AS d,dynamicType(j.s) AS s,dynamicType(j.a) AS a,' +
    'dynamicType(j.dates) AS dates,toJSONString(j) AS json,JSONExtractString(j,\'d\') AS extracted ' +
    'FROM events ORDER BY id SETTINGS input_format_try_infer_dates=0,input_format_try_infer_datetimes=0,' +
    'input_format_json_try_infer_numbers_from_strings=1';
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE events (id UInt8,j JSON) ENGINE=MergeTree ORDER BY id');
    for (const insert of inserts) await engine.execute(insert);
    await engine.execute('OPTIMIZE TABLE events FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const rows = (await new ClickHouseEngine(reopened).execute(select)).rows;
    assert.deepEqual(rows.map(({ id, d, s, a, dates, extracted }) => [id, d, s, a, dates, extracted]), [
      [1, 'String', 'String', 'Array(Nullable(String))', 'Array(Nullable(String))', '2024/1/2'],
      [2, 'Date', 'String', 'Array(Nullable(String))', 'Array(Nullable(Date))', '2024-01-02'],
      [3, 'Date', 'Int64', 'Array(Nullable(Int64))', 'Array(Nullable(Date))', '2024-01-02'],
      [4, 'String', 'String', 'Array(Nullable(Int64))', 'Array(Nullable(String))', '2024/1/2'],
    ]);
    assert.deepEqual(rows.map((row) => JSON.parse(row.json)), [
      { a: ['123', '456'], d: '2024/1/2', dates: ['2024/1/2', '2024-01-03'], s: '123' },
      { a: ['123', '456'], d: '2024-01-02', dates: ['2024-01-02', '2024-01-03'], s: '123' },
      { a: [123, 456], d: '2024-01-02', dates: ['2024-01-02', '2024-01-03'], s: 123 },
      { a: [123, 456], d: '2024/1/2', dates: ['2024/1/2', '2024-01-03'], s: '123' },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('native JSON numeric fields agree with the ClickHouse reference', { skip: !binary }, async () => {
  const documents = [
    '{"i":1,"f":1.0,"e":1e0,"z":-0.0,"a":[1,2.0],"n":{"x":2.0}}',
    '{"x":[1,true],"y":[1,"x"],"empty":[],"o":[{"x":1}]}',
    '{"u":18446744073709551615,"overflow":18446744073709551616,"d":"2024-01-02"}',
  ];
  await withEngine(async (engine) => {
    for (const document of documents) {
      for (const setting of ['', 'output_format_json_quote_64bit_integers=1', 'output_format_json_quote_64bit_floats=1']) {
        const sql = 'SELECT toTypeName(j.x) AS t,dynamicType(j.x) AS d,toJSONString(j) AS json,toString(j) AS text ' +
          'FROM (SELECT CAST(' + quote(document) + ' AS JSON) AS j)' + (setting ? ' SETTINGS ' + setting : '');
        const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow'], {
          encoding: 'utf8', timeout: 30_000,
        });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr);
        assert.deepEqual((await engine.execute(sql)).rows[0], JSON.parse(reference.stdout), sql);
      }
    }
  });
});

test('native JSON fields exchange numeric types with ClickHouse over binary formats', { skip: !binary }, async () => {
  const document = '{"i":1,"f":1.0,"a":[1,2.0],"n":{"x":-0.0},"d":"2024-01-02","o":[{"x":1}]}';
  const source = 'SELECT CAST(' + quote(document) + ' AS JSON) AS j';
  const select = "SELECT dynamicType(j.i) AS i,dynamicType(j.f) AS f,dynamicType(j.a) AS a," +
    "dynamicType(j.n.x) AS n,dynamicType(j.d) AS d,dynamicType(j.o) AS o,toJSONString(j) AS json FROM ";
  const settings = ' SETTINGS output_format_json_quote_64bit_integers=1';
  const reference = (sql, input) => {
    const result = spawnSync(binary, ['local', '--max_threads', '2', ...input?.args ?? [], '--query', sql], {
      input: input?.bytes, timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.toString());
    return result.stdout;
  };
  await withEngine(async (engine) => {
    const result = await engine.execute(source);
    const expected = JSON.parse(reference(select + '(' + source + ')' + settings + ' FORMAT JSONEachRow'));
    for (const format of ['RowBinary', 'Native']) {
      const bytes = format === 'Native' ? encodeNativeBlock(result) : encodeRowBinary(result, format);
      const output = reference(select + 'table' + settings + ' FORMAT JSONEachRow', {
        args: ['--structure', 'j JSON', '--input-format', format], bytes,
      });
      assert.deepEqual(JSON.parse(output), expected, format);
      for (const flattened of format === 'Native' ? [false, true] : [false]) {
        const options = flattened ? ' SETTINGS output_format_native_use_flattened_dynamic_and_json_serialization=1' : '';
        const data = reference(source + options + ' FORMAT ' + format);
        const rows = format === 'Native' ? (await decodeNativeBlocks(data, 0))[0].rows : decodeRowBinary(data, format, result);
        const table = 'imported_' + format + Number(flattened);
        await engine.execute('CREATE TABLE ' + table + ' (j JSON) ENGINE=Memory');
        await engine.executeNativeInsert('INSERT INTO ' + table + ' FORMAT Native', rows);
        assert.deepEqual((await engine.execute(select + table + settings)).rows[0], expected, format + ' ' + flattened);
      }
    }
  });
});

test('HTTP JSON formats apply settings and preserve or validate byte strings', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE bytes (s String) ENGINE=Memory');
    await engine.executeNativeInsert('INSERT INTO bytes FORMAT Native', [{ s: Buffer.from([255, 0, 195]) }]);
    const server = createHttpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const request = async (sql) => {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/', { method: 'POST', body: sql });
        const body = Buffer.from(await response.arrayBuffer());
        assert.equal(response.status, 200, body.toString());
        return body;
      };
      assert.equal((await request('SELECT s FROM bytes FORMAT JSONEachRow')).toString('hex'),
        '7b2273223a22ff5c7530303030c3227d0a');
      assert.equal((await request(
        'SELECT s FROM bytes SETTINGS output_format_json_validate_utf8=1 FORMAT JSONEachRow',
      )).toString('hex'), '7b2273223a22efbfbd5c7530303030efbfbd227d0a');
      assert.equal((await request(
        "SELECT toUInt64(42) AS u,'a/b' AS s,CAST(NULL AS Nullable(String)) AS n " +
        'SETTINGS output_format_json_quote_64bit_integers=1,output_format_json_escape_forward_slashes=0 ' +
        'FORMAT JSONStringsEachRow',
      )).toString(), '{"u":"42","s":"a/b","n":"ᴺᵁᴸᴸ"}\n');
      assert.equal((await request('SELECT 1 AS a,2 AS b FORMAT JSONCompactEachRow')).toString(), '[1, 2]\n');
    } finally {
      await closeHttpServer(server);
    }
  });
});

test('HTTP JSON row formats agree with the ClickHouse reference', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const server = createHttpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const query = "SELECT toUInt64(42) AS u,toFloat64('nan') AS f,toDecimal64('1.2',4) AS d," +
        "CAST(NULL AS Nullable(String)) AS n,CAST((1,NULL,'a/b') AS Tuple(a UInt64,b Nullable(String),c String)) AS t," +
        "map(toUInt64(42),toDecimal64('1.2',4)) AS m,CAST('{\"z\":2,\"a\":1,\"n\":null}' AS JSON) AS j";
      const settings = [
        '',
        'output_format_json_quote_64bit_integers=1,output_format_json_quote_denormals=1,' +
          'output_format_json_quote_decimals=1,output_format_decimal_trailing_zeros=1,' +
          'output_format_json_skip_null_value_in_named_tuples=1,output_format_json_map_as_array_of_tuples=1',
      ];
      for (const setting of settings) {
        for (const format of ['JSONEachRow', 'JSONStringsEachRow', 'JSONCompactEachRow', 'JSONCompactStringsEachRow']) {
          const sql = query + (setting ? ' SETTINGS ' + setting : '') + ' FORMAT ' + format;
          const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql], { timeout: 30_000 });
          assert.ifError(reference.error);
          assert.equal(reference.status, 0, reference.stderr.toString());
          const response = await fetch('http://127.0.0.1:' + server.address().port + '/', { method: 'POST', body: sql });
          assert.equal(response.status, 200);
          assert.deepEqual(Buffer.from(await response.arrayBuffer()), reference.stdout, sql);
        }
      }
    } finally {
      await closeHttpServer(server);
    }
  });
});

test('JSON serialization and inference match the ClickHouse reference', { skip: !binary }, async () => {
  const expressions = [
    'NULL', "toFixedString('a/b',5)", "toUInt128('18446744073709551615')", "toFloat64('nan')",
    "toFloat32('inf')", "toDecimal64('1.2000',4)", "toDate('2024-01-02')",
    "toDateTime64('2024-01-02 12:34:56.123456789',9,'UTC')",
    "toUUID('12345678-1234-1234-1234-123456789abc')", "toIPv6('::1')",
    "CAST('abc' AS Enum8('abc'=1,'def'=2))", "CAST(NULL AS Nullable(Int64))",
    "CAST((1,NULL,'a/b') AS Tuple(a UInt64,b Nullable(String),c String))",
    "map(toUInt64(42),toDecimal64('1.2000',4))",
    "CAST('{\"z\":2,\"a\":1,\"n\":null,\"arr\":[null,{},1,1.5]}' AS JSON)",
    "JSONExtract('\"2024-01-02 12:34:56.123\"','Dynamic')",
    "JSONExtract('[[1],[2.5]]','Dynamic')", "JSONExtract('null','Dynamic')",
  ];
  const settings = [
    '',
    'output_format_json_quote_64bit_integers=1,output_format_json_quote_64bit_floats=1,' +
      'output_format_json_quote_decimals=1,output_format_json_quote_denormals=1,' +
      'output_format_decimal_trailing_zeros=1,output_format_json_skip_null_value_in_named_tuples=1,' +
      'output_format_json_map_as_array_of_tuples=1,output_format_json_escape_forward_slashes=0',
    'output_format_json_named_tuples_as_objects=0,output_format_json_map_as_array_of_tuples=1',
  ];
  await withEngine(async (engine) => {
    for (const setting of settings) {
      for (let start = 0; start < expressions.length; start += 8) {
        const chunk = expressions.slice(start, start + 8);
        const sql = 'SELECT ' + chunk.flatMap((expression, index) => [
          'toTypeName(toJSONString(' + expression + ')) AS t' + index,
          'toJSONString(' + expression + ') AS v' + index,
        ]).join(',') + (setting ? ' SETTINGS ' + setting : '');
        const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow'], {
          encoding: 'utf8', timeout: 30_000,
        });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr);
        const expected = JSON.parse(reference.stdout);
        const actual = (await engine.execute(sql)).rows[0];
        for (let index = 0; index < chunk.length; index++) {
          assert.deepEqual([actual['t' + index], actual['v' + index]],
            [expected['t' + index], expected['v' + index]], chunk[index]);
        }
      }
    }
  });
});
