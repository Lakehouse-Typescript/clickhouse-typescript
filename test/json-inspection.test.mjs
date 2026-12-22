import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-json-inspection-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('JSON inspection returns sorted paths, types, and text values', async () => {
  await withEngine(async (engine) => {
    const source = '(SELECT CAST(' + quote('{"z":null,"a":2,"a.b":1,"c":[1,2],"d":"hello"}') +
      ' AS JSON(n Nullable(String),x UInt32)) AS j)';
    const query = 'SELECT JSONAllPaths(j) AS paths,toJSONString(JSONAllPathsWithTypes(j)) AS types,' +
      'JSONAllValues(j) AS values,toTypeName(JSONAllPathsWithTypes(j)) AS map_type FROM ' + source;
    assert.deepEqual((await engine.execute(query)).rows[0], {
      paths: ['a', 'a.b', 'c', 'd', 'n', 'x'],
      types: '{"a":"Int64","a.b":"Int64","c":"Array(Nullable(Int64))","d":"String",' +
        '"n":"Nullable(String)","x":"UInt32"}',
      values: ['2', '1', '[1,2]', 'hello', 'ᴺᵁᴸᴸ', '0'], map_type: 'Map(String, String)',
    });
    assert.deepEqual((await engine.execute(query + ' SETTINGS type_json_skip_null_typed_paths=1')).rows[0].paths,
      ['a', 'a.b', 'c', 'd', 'x']);
    const typed = "SELECT toJSONString(CAST('{}' AS JSON(a Nullable(String),b UInt32))) AS json";
    assert.equal((await engine.execute(typed)).rows[0].json, '{"a":null,"b":0}');
    assert.equal((await engine.execute(typed + ' SETTINGS type_json_skip_null_typed_paths=1')).rows[0].json, '{"b":0}');
    await assert.rejects(engine.execute("SELECT JSONAllPaths('{\"a\":1}')"));
    await assert.rejects(engine.execute('SELECT JSONAllValues(1,2)'));
  });
});

test('JSON inspection agrees with the ClickHouse reference', { skip: !binary }, async () => {
  const cases = [
    ['{"a":1.0,"b":-0.0,"c":1e20,"d":true,"e":false,"f":"a/b","g":[1,2.0],"h":["a","b"],"i":[{"x":1}]}', 'JSON'],
    ['{}', 'JSON(a UInt32,b Nullable(String),c Array(UInt8),d Date,e String)'],
    ['{"x":null,"a":1,"b":"hello"}', 'JSON(x Nullable(UInt32),z Nullable(String),b String)'],
    ['{"a":2,"a.b":1,"a.c":3}', 'JSON'],
    ['{"z":[true,false],"a":[null,1],"x":[1,"q"],"o":{"k":"2024-01-02"}}', 'JSON'],
    ['{"a":1,"b":"x","c":3}', 'JSON(a UInt32,max_dynamic_paths=0)'],
    ['{"x":{"a":1},"y":[{"b":2}]}', 'JSON(x JSON(a UInt8))'],
    ['{}', 'JSON(x JSON)'],
  ];
  await withEngine(async (engine) => {
    for (const [document, type] of cases) {
      for (const settings of ['', 'type_json_skip_null_typed_paths=1', 'json_type_escape_dots_in_keys=1']) {
        const sql = 'SELECT JSONAllPaths(j) AS paths,toJSONString(JSONAllPathsWithTypes(j)) AS types,' +
          'JSONAllValues(j) AS values,toJSONString(j) AS json FROM (SELECT CAST(' + quote(document) + ' AS ' + type +
          ') AS j)' + (settings ? ' SETTINGS ' + settings : '');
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

test('typed nested JSON paths retain their types through storage and binary formats', async () => {
  await withEngine(async (engine) => {
    const type = 'JSON(x JSON(a UInt8))';
    const document = '{"x":{"a":7,"b":"hello"},"z":1}';
    const select = 'SELECT toTypeName(j.x) AS x_type,toTypeName(j.x.a) AS a_type,j.x.a AS a,' +
      'dynamicType(j.x.b) AS b_type,JSONAllPaths(j) AS paths,JSONAllValues(j) AS values,toJSONString(j) AS json FROM ';
    const source = 'SELECT CAST(' + quote(document) + ' AS ' + type + ') AS j';
    const expected = {
      x_type: 'JSON(a UInt8)', a_type: 'UInt8', a: 7, b_type: 'String', paths: ['x', 'z'],
      values: ['{"a":7,"b":"hello"}', '1'], json: '{"x":{"a":7,"b":"hello"},"z":1}',
    };
    assert.deepEqual((await engine.execute(select + '(' + source + ')')).rows[0], expected);
    const result = await engine.execute(source);
    const native = (await decodeNativeBlocks(encodeNativeBlock(result), 0))[0].rows;
    const rowBinary = decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result);
    await engine.execute('CREATE TABLE nested (j ' + type + ') ENGINE=MergeTree ORDER BY tuple()');
    for (const rows of [native, rowBinary]) await engine.executeNativeInsert('INSERT INTO nested FORMAT Native', rows);
    await engine.execute('OPTIMIZE TABLE nested FINAL');
    assert.deepEqual((await engine.execute(select + 'nested')).rows, [expected, expected]);
  });
});

test('typed nested JSON exchanges with ClickHouse over binary formats', { skip: !binary }, async () => {
  const type = 'JSON(x JSON(a UInt8))';
  const source = 'SELECT CAST(' + quote('{"x":{"a":7,"b":"hello"},"z":1}') + ' AS ' + type + ') AS j';
  const select = 'SELECT toTypeName(j.x.a) AS a_type,j.x.a AS a,dynamicType(j.x.b) AS b_type,' +
    'JSONAllPaths(j) AS paths,JSONAllValues(j) AS values,toJSONString(j) AS json FROM ';
  const reference = (sql, args = [], input) => {
    const result = spawnSync(binary, ['local', '--max_threads', '2', ...args, '--query', sql], {
      input, timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.toString());
    return result.stdout;
  };
  await withEngine(async (engine) => {
    const result = await engine.execute(source);
    const expected = JSON.parse(reference(select + '(' + source + ') FORMAT JSONEachRow'));
    for (const format of ['RowBinary', 'Native']) {
      const bytes = format === 'Native' ? encodeNativeBlock(result) : encodeRowBinary(result, format);
      assert.deepEqual(JSON.parse(reference(select + 'table FORMAT JSONEachRow',
        ['--structure', 'j ' + type, '--input-format', format], bytes)), expected, format);
      for (const flattened of format === 'Native' ? [false, true] : [false]) {
        const settings = flattened ? ' SETTINGS output_format_native_use_flattened_dynamic_and_json_serialization=1' : '';
        const data = reference(source + settings + ' FORMAT ' + format);
        const rows = format === 'Native' ? (await decodeNativeBlocks(data, 0))[0].rows : decodeRowBinary(data, format, result);
        const table = 'nested_' + format + Number(flattened);
        await engine.execute('CREATE TABLE ' + table + ' (j ' + type + ') ENGINE=Memory');
        await engine.executeNativeInsert('INSERT INTO ' + table + ' FORMAT Native', rows);
        assert.deepEqual((await engine.execute(select + table)).rows[0], expected, format + ' ' + flattened);
      }
    }
  });
});
