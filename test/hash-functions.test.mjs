import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-hash-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('hash functions match ClickHouse vectors for scalar and compound values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toString(intHash32(toInt8(-1))) AS int32,toString(intHash64(toInt8(-1))) AS int64," +
      "toString(sipHash64('abc')) AS sip64,hex(sipHash128('abc')) AS sip128," +
      "hex(sipHash128Reference('abc')) AS reference128," +
      "toString(sipHash64Keyed((toUInt64(1),toUInt64(2)),'abc')) AS keyed64," +
      "hex(sipHash128Keyed((toUInt64(1),toUInt64(2)),'abc')) AS keyed128," +
      "hex(sipHash128ReferenceKeyed((toUInt64(1),toUInt64(2)),'abc')) AS keyedref," +
      "toString(sipHash64([1,2])) AS arr64,hex(sipHash128([1,2])) AS arr128," +
      "toString(sipHash64([NULL,1])) AS nullarr,toString(cityHash64(tuple('abc',toUInt16(2)))) AS citytuple," +
      "toString(cityHash64(toInt8(-1))) AS citysigned,toString(sipHash64(tuple())) AS emptytuple," +
      "toString(sipHash64()) AS noargs",
    );
    assert.deepEqual(result.rows[0], {
      int32: '3545659993', int64: '14600443904207254319', sip64: '4596069200710135518',
      sip128: 'B6B415A2DA966B6C685A65E54C12A353', reference128: '6C95DEC302962FA8CA5E69C1D5D15478',
      keyed64: '15085598991770005917', keyed128: 'FCE9F37AABA9E4FF61D88252F079BE2E',
      keyedref: '3FAC967426DE99EAF972E9418E79716D', arr64: '16941636534932280572',
      arr128: '5F87902616D6EB6A7DCA125088A59E80', nullarr: '12195763575678021960',
      citytuple: '17257862058037502267', citysigned: '8055013221972926055',
      emptytuple: '16324913028386710556', noargs: '16324913028386710556',
    });
  });
});

test('hash functions preserve nullable and dictionary types and validate keys', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toTypeName(sipHash64(NULL)) AS nil," +
      "toTypeName(sipHash128(CAST(NULL AS Nullable(UInt8)))) AS nullable," +
      "toTypeName(intHash32(toLowCardinality(toUInt8(1)))) AS low," +
      "toTypeName(sipHash128(toLowCardinality('x'),1)) AS wide," +
      "toTypeName(sipHash64(tuple(1,CAST(NULL AS Nullable(UInt8))))) AS nested," +
      "sipHash64(1,NULL) AS nullvalue",
    );
    assert.deepEqual(result.rows[0], {
      nil: 'Nullable(Nothing)', nullable: 'Nullable(FixedString(16))', low: 'LowCardinality(UInt32)',
      wide: 'LowCardinality(FixedString(16))', nested: 'UInt64', nullvalue: null,
    });
    for (const query of ["SELECT intHash32('abc')", 'SELECT intHash64(toUInt128(1))',
      "SELECT sipHash64Keyed((1,2),'abc')", "SELECT sipHash128Keyed('key','abc')", 'SELECT intHash32(1,2)']) {
      await assert.rejects(engine.execute(query));
    }
  });
});

test('hash functions handle Dynamic, Variant and JSON values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toString(sipHash64(CAST('hello' AS Dynamic))) AS dynamic," +
      "toTypeName(sipHash64(CAST('hello' AS Dynamic))) AS dtype," +
      "sipHash64(CAST(NULL AS Dynamic)) AS null_dynamic," +
      "toString(sipHash64(CAST(7 AS Variant(String,UInt8)))) AS variant," +
      "toString(sipHash64(CAST(NULL AS Variant(String,UInt8)))) AS null_variant," +
      "toString(sipHash64(tuple(CAST('x' AS Dynamic)))) AS nested," +
      "toString(sipHash64(CAST('{\"a\":1,\"b\":\"x\"}' AS JSON))) AS json," +
      "toString(sipHash64(CAST('{\"a\":{\"b\":1}}' AS JSON(a Dynamic)))) AS json_object," +
      "toString(sipHash64(CAST('{\"a\":1.0}' AS JSON(a Dynamic)))) AS json_float",
    );
    assert.deepEqual(result.rows[0], {
      dynamic: '10142490492830962361', dtype: 'Nullable(UInt64)', null_dynamic: null,
      variant: '12117658536362037284', null_variant: '2368135510806073586',
      nested: '9293745943504603393', json: '1539005938394075918',
      json_object: '9521254441178101203', json_float: '14253540870457124338',
    });
  });
});

test('hash functions agree with ClickHouse across physical types', { skip: !binary }, async () => {
  const sources = ["unhex('00FF80')", "toFixedString('abc',5)", 'toInt8(-1)', 'toUInt128(1)',
    'toFloat32(1.5)', "toDecimal32('1.25',2)", "toDecimal128('1.25',2)",
    "toDate32('1969-12-31')", "toDateTime64('1970-01-01 00:00:01.25',2,'UTC')",
    "toIPv4('1.2.3.4')", "toIPv6('::1')", "toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0')",
    "CAST(1 AS Enum8('one'=1))", '[[1,2],[3]]', '[NULL,1]', "map('a',1,'b',2)",
    'tuple(1,tuple(2,3))', '[tuple(1,2),tuple(3,4)]',
    "CAST('hello' AS Dynamic)", 'CAST(NULL AS Dynamic)', "CAST([1,2] AS Dynamic)",
    "CAST('hello' AS Variant(String,UInt8))", 'CAST(NULL AS Variant(String,UInt8))',
    "tuple(CAST('x' AS Dynamic))", "tuple(CAST(NULL AS Dynamic))",
    "CAST('{\"a\":1,\"b\":-2,\"c\":1.5,\"d\":\"x\"}' AS JSON)",
    "CAST('{\"a\":{\"b\":1},\"x\":[1,2]}' AS JSON)", "CAST('{\"a\":1,\"b\":\"x\"}' AS JSON(a UInt64))",
    "CAST('{\"a\":{\"b\":1}}' AS JSON(a Dynamic))", "CAST('{\"a\":1.0}' AS JSON(a Dynamic))",
    "CAST('{\"a\":[1,2.0]}' AS JSON(a Dynamic))", "CAST('{\"a\":[{\"b\":1}]}' AS JSON(a Dynamic))"];
  await withEngine(async (engine) => {
    for (const source of sources) {
      const functions = ['sipHash64', 'sipHash128', 'sipHash128Reference', 'cityHash64',
        'sipHash64Keyed', 'sipHash128Keyed', 'sipHash128ReferenceKeyed'];
      const query = 'SELECT ' + functions.map((name, index) => {
        const key = name.endsWith('Keyed') ? '(toUInt64(1),toUInt64(2)),' : '';
        const expression = `${name}(${key}${source})`;
        return `${name.includes('128') ? 'hex' : 'toString'}(${expression}) AS h${index}`;
      }).join(',');
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', query + ' FORMAT JSONEachRow'], {
        encoding: 'utf8', timeout: 60_000,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual((await engine.execute(query)).rows[0], JSON.parse(reference.stdout), source);
    }
  });
});
