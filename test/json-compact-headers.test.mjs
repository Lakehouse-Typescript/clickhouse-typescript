import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, createHttpServer, closeHttpServer } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const formats = [
  'JSONCompactEachRowWithNames', 'JSONCompactEachRowWithNamesAndTypes',
  'JSONCompactStringsEachRowWithNames', 'JSONCompactStringsEachRowWithNamesAndTypes',
];

async function withServer(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-compact-json-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const server = createHttpServer(engine);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = async (sql) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/', { method: 'POST', body: sql });
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, body.toString());
    return body;
  };
  try {
    await run(engine, request);
  } finally {
    await closeHttpServer(server);
    await rm(root, { recursive: true, force: true });
  }
}

test('compact JSON headers describe columns even when there are no rows', async () => {
  await withServer(async (_engine, request) => {
    assert.equal((await request('SELECT toUInt64(2) AS n,\'a/b\' AS s WHERE 0 FORMAT ' + formats[1])).toString(),
      '["n", "s"]\n["UInt64", "String"]\n');
    assert.equal((await request('SELECT 1 AS n,CAST(NULL AS Nullable(String)) AS s FORMAT ' + formats[3])).toString(),
      '["n", "s"]\n["UInt8", "Nullable(String)"]\n["1", "ᴺᵁᴸᴸ"]\n');
  });
});

test('compact JSON input maps names, checks types, and reads string values', async () => {
  await withServer(async (engine, request) => {
    await engine.execute('CREATE TABLE t (n UInt64,s String,a Array(UInt8),p Tuple(UInt8,String),z Nullable(UInt8)) ENGINE=Memory');
    await engine.execute('INSERT INTO t FORMAT JSONCompactStringsEachRowWithNamesAndTypes', { inputData:
      '["s", "z", "n", "a", "p", "extra"]\n' +
      '["String", "Nullable(UInt8)", "UInt64", "Array(UInt8)", "Tuple(UInt8, String)", "String"]\n' +
      '["hello", "ᴺᵁᴸᴸ", "42", "[1,2]", "(3,\'x\')", "ignored"]\n',
    });
    assert.equal((await request('SELECT * FROM t FORMAT JSONCompactEachRow')).toString(),
      '[42, "hello", [1,2], [3,"x"], null]\n');
    await assert.rejects(engine.execute('INSERT INTO t FORMAT JSONCompactEachRowWithNamesAndTypes', {
      inputData: '["n"]\n["UInt8"]\n[1]\n',
    }), /Type of 'n' must be UInt64, not UInt8/);
    await assert.rejects(engine.execute('INSERT INTO t SETTINGS input_format_skip_unknown_fields=0 FORMAT JSONCompactEachRowWithNames', {
      inputData: '["extra"]\n[1]\n',
    }), /Unknown field found in format header: 'extra' at position 0/);
    await assert.rejects(engine.execute('INSERT INTO t FORMAT JSONCompactEachRowWithNames', {
      inputData: '["n", "n"]\n[1,2]\n',
    }), /Duplicate field found while parsing format header: n/);
    await engine.execute('CREATE TABLE u (a String,b String) ENGINE=Memory');
    await engine.execute('INSERT INTO u SETTINGS input_format_with_names_use_header=0,input_format_with_types_use_header=0 FORMAT JSONCompactEachRowWithNamesAndTypes', {
      inputData: '["b", "a"]\n["UInt8", "UInt8"]\n["first", "second"]\n',
    });
    assert.equal((await request('SELECT * FROM u FORMAT JSONCompactEachRow')).toString(), '["first", "second"]\n');
    await request('INSERT INTO u FORMAT JSONCompactEachRowWithNames\n["b", "a"]\n["fourth", "third"]\n');
    assert.equal((await request('SELECT * FROM u FORMAT JSONCompactEachRow')).toString(),
      '["first", "second"]\n["third", "fourth"]\n');
    await engine.execute('INSERT INTO u SETTINGS input_format_with_types_use_header=0 FORMAT JSONCompactEachRowWithNamesAndTypes', {
      inputData: '["a", "b"]\n["String"]\n["fifth", "sixth"]\n',
    });
    assert.equal((await request('SELECT * FROM u FORMAT JSONCompactEachRow')).toString(),
      '["first", "second"]\n["third", "fourth"]\n["fifth", "sixth"]\n');
  });
});

test('compact JSON input handles scalar conversions and preserves raw string fields', async () => {
  await withServer(async (engine, request) => {
    await engine.execute('CREATE TABLE t (n UInt8,i Int32,b Bool,z Nullable(UInt8),d UInt8,s String,a String,o String) ENGINE=Memory');
    const input = '["42",true,true,null,null,1.2500,[ 1, 2 ],{ "a" : 1 }]\n';
    await engine.execute('INSERT INTO t FORMAT JSONCompactEachRow', { inputData: input });
    assert.equal((await request('SELECT * FROM t FORMAT JSONCompactEachRow')).toString(),
      '[42, 1, true, null, 0, "1.2500", "[ 1, 2 ]", "{ \\"a\\" : 1 }"]\n');
    await assert.rejects(engine.execute('INSERT INTO t SETTINGS input_format_json_read_arrays_as_strings=0 FORMAT JSONCompactEachRow', {
      inputData: '[1,2,true,null,0,"x",[1],"x"]\n',
    }), /Cannot parse JSON String value here: \[1\]/);
    await assert.rejects(engine.execute('INSERT INTO t SETTINGS input_format_null_as_default=0 FORMAT JSONCompactEachRow', {
      inputData: '[null,2,true,null,0,"x","x","x"]\n',
    }));
    await assert.rejects(engine.execute('INSERT INTO t FORMAT JSONCompactEachRow', {
      inputData: '[1,2,"true",null,0,"x","x","x"]\n',
    }), /Invalid boolean value/);
  });
});

test('compact JSON header formats agree with ClickHouse output', { skip: !binary }, async () => {
  await withServer(async (_engine, request) => {
    const queries = [
      "SELECT toUInt64(42) AS n, 'a/b' AS s, CAST(NULL AS Nullable(String)) AS z, [1,2] AS a",
      'SELECT 1 AS `a/b`,2 AS `x\\ny` WHERE 0',
      'SELECT number%2 AS k,count() AS c FROM numbers(4) GROUP BY k WITH TOTALS ORDER BY k SETTINGS extremes=1',
    ];
    for (const query of queries) for (const format of formats) {
      const sql = query + ' FORMAT ' + format;
      const reference = spawnSync(binary, ['local', '--max_threads', '1', '--query', sql], { timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(await request(sql), reference.stdout, sql);
    }
  });
});

test('compact JSON header inputs agree with ClickHouse', { skip: !binary }, async () => {
  await withServer(async (engine, request) => {
    const structure = 'n UInt64,s String,a Array(UInt8),p Tuple(UInt8,String),z Nullable(UInt8)';
    await engine.execute('CREATE TABLE t (' + structure + ') ENGINE=Memory');
    const cases = [
      [formats[0], '["s", "n", "a", "p", "z", "extra"]\n["hello",42,[1,2],[3,"x"],null,"ignored"]\n'],
      [formats[1], '["s", "n", "a", "p", "z"]\n["String", "UInt64", "Array(UInt8)", "Tuple(UInt8, String)", "Nullable(UInt8)"]\n["hello",42,[1,2],[3,"x"],null]\n'],
      [formats[2], '["n", "s", "a", "p", "z"]\n["42", "hello", "[1,2]", "(3,\'x\')", "ᴺᵁᴸᴸ"]\n'],
      [formats[3], '["n", "s", "a", "p", "z"]\n["UInt64", "String", "Array(UInt8)", "Tuple(UInt8, String)", "Nullable(UInt8)"]\n["42", "hello", "[1,2]", "(3,\'x\')", "ᴺᵁᴸᴸ"]\n'],
    ];
    for (const [format, input] of cases) {
      await engine.execute('TRUNCATE TABLE t');
      await engine.execute('INSERT INTO t FORMAT ' + format, { inputData: input });
      const reference = spawnSync(binary, [
        'local', '--max_threads', '1', '--structure', structure, '--input-format', format,
        '--query', 'SELECT * FROM table FORMAT JSONCompactEachRow',
      ], { input, timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(await request('SELECT * FROM t FORMAT JSONCompactEachRow'), reference.stdout, format);
    }
  });
});

test('compact JSON scalar input agrees with ClickHouse', { skip: !binary }, async () => {
  await withServer(async (engine, request) => {
    const structure = 'n UInt8,i Int32,b Bool,z Nullable(UInt8),d UInt8,s String,a String,o String';
    const input = '["42",true,true,null,null,1.2500,[ 1, 2 ],{ "a" : 1 }]\n';
    await engine.execute('CREATE TABLE t (' + structure + ') ENGINE=Memory');
    await engine.execute('INSERT INTO t FORMAT JSONCompactEachRow', { inputData: input });
    const reference = spawnSync(binary, [
      'local', '--max_threads', '1', '--structure', structure, '--input-format', 'JSONCompactEachRow',
      '--query', 'SELECT * FROM table FORMAT JSONCompactEachRow',
    ], { input, timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(await request('SELECT * FROM t FORMAT JSONCompactEachRow'), reference.stdout);
  });
});
