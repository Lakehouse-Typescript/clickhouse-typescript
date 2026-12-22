import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, createHttpServer, closeHttpServer } from '../dist/index.js';
import { quoteClickHouseString } from '../dist/storage/text-escaping.js';

const expressions = [
  "toString(toDecimal64('1.200',3))", "toString(toDecimal64('0.000',3))",
  "toString(toDecimal64('-0.010',3))",
  "toString([toDecimal64('1.2',1),toDecimal64('1.2',2)])",
  'toString([toBool(1),toBool(0)])', "toString(tuple(1,'x',NULL))", "toString(map('x',1,'y',2))",
  "toString([toDate('2020-01-01'),toDate('2020-02-03')])",
  "toString(tuple(toDateTime64('2020-01-01 01:02:03.123',3),toIPv4('127.0.0.1')))",
  "toString([toFloat32('0.1'),toFloat32('nan'),toFloat32('inf'),toFloat32('-0')])",
  "toString(tuple(toDecimal64('1.200',3),toDecimal64('-0.010',3)))",
  "toString([['a','b'],['c']])", "toString(map('x',toDecimal64('1.200',3)))",
  "toString(CAST('abc' AS FixedString(5)))", "toString([CAST('abc' AS FixedString(5))])",
  "toString([toIPv4('127.0.0.1')])", "toString([CAST('red' AS Enum8('red'=1,'blue'=2))])",
  'toString([])', 'toString(map())', 'toString(toBool(1))', 'toString([NULL,1])',
  "toString(CAST([toDecimal64('1.2',1)] AS Array(Decimal(18,3))))",
  "toString(map('a',toDecimal64('1.2',1),'b',toDecimal64('1.2',2)))",
];
const sql = 'SELECT ' + expressions.map((expression, index) => expression + ' AS c' + index).join(',');
const expected = [
  '1.2', '0', '-0.01', '[1.2,1.2]', '[true,false]', "(1,'x',NULL)", "{'x':1,'y':2}",
  "['2020-01-01','2020-02-03']", "('2020-01-01 01:02:03.123','127.0.0.1')",
  '[0.1,nan,inf,-0]', '(1.2,-0.01)', "[['a','b'],['c']]", "{'x':1.2}", 'abc',
  "['abc\\0\\0']", "['127.0.0.1']", "['red']", '[]', '{}', 'true', '[NULL,1]',
  '[1.2]', "{'a':1.2,'b':1.2}",
];
const outputSql = "SELECT toDecimal64('1.200',3) AS a,toDecimal64('-0.010',3) AS b," +
  "toDecimal64('0',3) AS c,toBool(1) AS d,[toBool(1),toBool(0)] AS e," +
  "tuple('x',NULL) AS f,[toDecimal64('1.200',3)] AS g";
async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-text-serialization-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('toString preserves nested types and decimal scales', async () => {
  await withEngine(async (engine) => {
    const [row] = (await engine.execute(sql)).rows;
    assert.deepEqual(expressions.map((_expression, index) => row['c' + index]), expected);
    assert.deepEqual((await engine.execute(
      "SELECT toString(toDecimal64('1.2',3)) AS a,toString([toDecimal64('1.2',3)]) AS b " +
      'SETTINGS output_format_decimal_trailing_zeros=1',
    )).rows, [{ a: '1.2', b: '[1.200]' }]);
  });
});

test('quoted text preserves ClickHouse byte escapes', () => {
  const input = Buffer.from([0, 1, 8, 9, 10, 11, 12, 13, 39, 92, 255]);
  const expectedBytes = Buffer.concat([
    Buffer.from("'\\0"), Buffer.from([1]), Buffer.from('\\b\\t\\n'),
    Buffer.from([11]), Buffer.from("\\f\\r\\'\\\\\x27", 'binary'),
  ]);
  assert.deepEqual(quoteClickHouseString(input), Buffer.concat([expectedBytes.subarray(0, -1), Buffer.from([255, 39])]));
});

test('text formats render decimals, tuples, booleans and nested strings', async () => {
  await withEngine(async (engine) => {
    const server = createHttpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const request = async (query) => {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/', { method: 'POST', body: query });
        const body = await response.text();
        assert.equal(response.status, 200, body);
        return body;
      };
      assert.equal(await request(outputSql + ' FORMAT TSV'), "1.2\t-0.01\t0\ttrue\t[true,false]\t('x',NULL)\t[1.2]\n");
      assert.equal(await request(outputSql + ' FORMAT CSV'), '1.2,-0.01,0,true,"[true,false]","x",\\N,"[1.2]"\n');
      assert.equal(await request(outputSql + ' FORMAT JSONEachRow'),
        '{"a":1.2,"b":-0.01,"c":0,"d":true,"e":[true,false],"f":["x",null],"g":[1.2]}\n');
      assert.equal(await request(outputSql + ' FORMAT JSONStringsEachRow'),
        '{"a":"1.2","b":"-0.01","c":"0","d":"true","e":"[true,false]","f":"(\'x\',NULL)","g":"[1.2]"}\n');
      const settings = ' SETTINGS output_format_decimal_trailing_zeros=1';
      assert.equal(await request(outputSql + settings + ' FORMAT TSV'), "1.200\t-0.010\t0.000\ttrue\t[true,false]\t('x',NULL)\t[1.200]\n");
      assert.equal(await request(outputSql + settings + ' FORMAT JSONEachRow'),
        '{"a":1.200,"b":-0.010,"c":0.000,"d":true,"e":[true,false],"f":["x",null],"g":[1.200]}\n');
      assert.equal(await request("SELECT tuple(1,'x') AS t SETTINGS output_format_csv_serialize_tuple_into_separate_columns=0 FORMAT CSVWithNamesAndTypes"),
        '"t"\n"Tuple(UInt8, String)"\n"(1,\'x\')"\n');
      assert.equal(await request("SELECT CAST(tuple('a',2) AS Tuple(s String,n UInt8)) AS t,tuple(1) AS x FORMAT CSVWithNamesAndTypes"),
        '"t.s","t.n","x.1"\n"String","UInt8","UInt8"\n"a",2,1\n');
    } finally { await closeHttpServer(server); }
  });
});

test('text serialization agrees with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withEngine(async (engine) => {
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow',
    ], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual((await engine.execute(sql)).rows, [JSON.parse(reference.stdout)]);
    const settingQuery = "SELECT toString(toDecimal64('1.2',3)) AS a," +
      "toString([toDecimal64('1.2',3)]) AS b SETTINGS output_format_decimal_trailing_zeros=1";
    const settingReference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '2', '--query', settingQuery + ' FORMAT JSONEachRow',
    ], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(settingReference.error);
    assert.equal(settingReference.status, 0, settingReference.stderr);
    assert.deepEqual((await engine.execute(settingQuery)).rows, [JSON.parse(settingReference.stdout)]);
  });
});
