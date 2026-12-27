import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
const document = '{"user":{"name":"User01","id":42},"items":[1,"2",null,{"x":3}],"empty":null}';
const json = quote(document);
const expressions = [
  "isValidJSON('bad')", "isValidJSON('[1,2]')", "isValidJSON('{\"a\":1,}')",
  'JSONHas(' + json + ",'empty')", 'JSONHas(' + json + ",'missing')",
  'JSONExtractString(' + json + ",'user','name')", 'JSONExtractInt(' + json + ",'items',-3)",
  'JSONExtractUInt(' + json + ",'user','id')", 'JSONExtractBool(\'{"x":2}\',\'x\')',
  'JSONExtractRaw(' + json + ",'items',-1)", 'JSONExtractArrayRaw(' + json + ",'items')",
  'JSONExtractKeys(' + json + ",'user')", 'JSONKey(' + json + ",'user',2)",
  'JSONLength(' + json + ",'items')", 'toString(JSONType(' + json + ",'items',1))",
  "JSONExtractStringCaseInsensitive('{\"Name\":\"User01\",\"NAME\":\"User14\"}','name')",
  "JSONExtract('{\"a\":[1,\"bad\",3]}','a','Array(Int64)')",
  "JSONExtract('{\"a\":[1,\"bad\",null]}','a','Array(Nullable(Int64))')",
  "JSONExtract('{\"x\":1,\"y\":\"bad\"}','Tuple(x Int64,y String)')",
  "JSONExtract('{\"x\":1,\"y\":\"bad\"}','Map(String,Int64)')",
  "JSONExtractKeysAndValues('{\"a\":1,\"b\":\"bad\",\"c\":\"2\"}','Int64')",
  "JSONExtractKeysAndValuesRaw('{\"a\": 1.50,\"a\":2}')",
  "JSONExtractRaw('{\"a\":1,\"a\":2}','a')",
  "JSONExtractInt('18446744073709551615')",
  "JSONExtractUInt('18446744073709551615')",
  "JSONExtractRaw('{\"x\":1.0,\"y\":1e-7,\"z\":-0.0}')",
  "JSONExtract('\"123\"','UInt8')", "JSONExtract('256','UInt8')",
  "JSONExtract('1.25','Decimal(9,2)')", "JSONExtract('null','Nullable(Int64)')",
  "simpleJSONExtractInt('{\"x\":\"12abc\"}','x')", "simpleJSONExtractInt('{\"x\": 12}','x')",
  "simpleJSONExtractString('{\"a\":{\"x\":\"first\"},\"x\":\"second\"}','x')",
  "simpleJSONExtractRaw('{\"x\": [1,2] }','x')", "visitParamExtractBool('{\"x\":true}','x')",
  "JSONArrayLength('[1,2]')", "JSON_ARRAY_LENGTH('{}')",
  "JSONMergePatch('{\"a\":1,\"b\":{\"c\":2}}','{\"a\":null,\"b\":{\"x\":3}}')",
  'JSON_VALUE(' + json + ",'$.user.name')", 'JSON_VALUE(' + json + ",'$.items[*]')",
  'JSON_QUERY(' + json + ",'$.items[0 to 3, 1]')",
  'JSON_EXISTS(' + json + ",'$.items[3].x')", 'JSON_EXISTS(' + json + ",'$.items[9]')",
  'JSON_VALUE(' + json + ",['$.user.name','$.missing'])",
  'JSON_QUERY(' + json + ",tuple('$.user','$.items[0]'))",
];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-json-functions-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('JSON extraction handles types, paths, defaults, and malformed documents', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT JSONExtractString(' + json + ",'user','name') AS name," +
      'JSONExtractInt(' + json + ",'items',-3) AS number," +
      'JSONHas(' + json + ",'empty') AS has_null," +
      'JSONExtractRaw(' + json + ",'items',-1) AS raw," +
      "JSONExtract('[1,\"bad\",3]','Array(Int64)') AS items," +
      "JSONExtractKeysAndValues('{\"a\":1,\"b\":\"bad\",\"c\":\"2\"}','Int64') AS pairs," +
      "isValidJSON('{\"x\":1,}') AS invalid",
    );
    assert.deepEqual(result.rows, [{
      name: 'User01', number: 2n, has_null: 1, raw: '{"x":3}',
      items: [1n, 0n, 3n], pairs: [['a', 1n], ['c', 2n]], invalid: 0,
    }]);
    assert.deepEqual((await engine.execute(
      "SELECT dynamicType(JSONExtract('1','Dynamic')) AS d," +
      "variantType(JSONExtract('1','Variant(Int64,String)')) AS v," +
      "JSONExtract('{\"a\":1}','JSON') AS j",
    )).rows[0], { d: 'Int64', v: 'Int64', j: Object.assign(Object.create(null), { a: 1n }) });
    await assert.rejects(engine.execute("SELECT JSONExtract('{}','NotAType')"));
    await assert.rejects(engine.execute("SELECT JSONExtractInt(1,'x')"));
  });
});

test('JSON extraction works on stored strings and JSON columns', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE events (id UInt8, body String, payload JSON) ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO events VALUES (1,'{\"x\":42,\"n\":null}','{\"x\":42,\"n\":null}')," +
      "(2,'{\"x\":\"7\"}','{\"x\":\"7\"}')");
    assert.deepEqual((await engine.execute(
      "SELECT id,JSONExtractInt(body,'x') AS a,JSONExtractInt(payload,'x') AS b," +
      "JSONHas(payload,'n') AS n FROM events ORDER BY id",
    )).rows, [{ id: 1, a: 42n, b: 42n, n: 0 }, { id: 2, a: 7n, b: 7n, n: 0 }]);
    assert.deepEqual((await engine.execute(
      "SELECT JSONExtractInt(concat('{\"x\":',toString(number),'}'),'x') AS x FROM numbers(3)",
    )).rows, [{ x: 0n }, { x: 1n }, { x: 2n }]);
  });
});

test('JSONPath supports ranges, multiple paths, and JSON_VALUE settings', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT JSON_VALUE(' + json + ",'$.user.name') AS name," +
      'JSON_QUERY(' + json + ",'$.items[0 to 3, 1]') AS items," +
      'JSON_EXISTS(' + json + ",'$.items[3].x') AS found," +
      'JSON_VALUE(' + json + ",['$.user.name','$.missing']) AS paths",
    );
    assert.deepEqual(result.rows[0], { name: 'User01', items: '[1, "2", null, "2"]', found: 1, paths: ['User01', ''] });
    const nullable = await engine.execute(
      'SELECT JSON_VALUE(' + json + ",'$.missing') AS missing,JSON_VALUE(" + json +
      ",'$.user') AS complex SETTINGS function_json_value_return_type_allow_nullable=1," +
      'function_json_value_return_type_allow_complex=1',
    );
    assert.deepEqual(nullable.rows[0], { missing: null, complex: '{"name":"User01","id":42}' });
    assert.equal(nullable.columnTypes[0], 'Nullable(String)');
    await assert.rejects(engine.execute("SELECT JSON_VALUE('bad','$..x')"), /JSONPath/);
    await assert.rejects(engine.execute("SELECT JSON_VALUE('{}','$.a[2 to 2]')"), /range/);
    await assert.rejects(engine.execute("SELECT JSON_VALUE('{}',toString(number)) FROM numbers(2)"));
  });
});

test('JSON functions agree with the ClickHouse reference', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    for (let start = 0; start < expressions.length; start += 12) {
      const chunk = expressions.slice(start, start + 12);
      const sql = 'SELECT ' + chunk.flatMap((expression, index) => [
        'toTypeName(' + expression + ') AS t' + index,
        'toString(' + expression + ') AS v' + index,
      ]).join(',');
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
  });
});

test('JSONPath wildcards handle large arrays and preserve the order of nested matches', async () => {
  const { evaluateSqlJsonPath } = await import('../dist/sql/json-path.js');
  const data = '[{},[0],42,' + '1,'.repeat(150_000) + '2]';
  assert.deepEqual(evaluateSqlJsonPath('json_value', data, ['$[*]', '$[150003]'], false, false), ['42', '2']);
  assert.equal(evaluateSqlJsonPath('json_exists', data, '$[*]', false, false), 1);
  assert.equal(evaluateSqlJsonPath('json_query', '[[1,2],[3,4]]', '$[*][1,0]', false, false), '[2, 1, 4, 3]');
});
