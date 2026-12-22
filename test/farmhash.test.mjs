import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { farmFingerprint64, farmHash64 } from '../dist/storage/farmhash.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const vectors = [
  [0, '11160318154034397263', '11160318154034397263'],
  [1, '14713115283850501882', '14713115283850501882'],
  [8, '12666899004172607387', '12666899004172607387'],
  [16, '10877153536785633052', '10877153536785633052'],
  [17, '7513074742548619635', '7513074742548619635'],
  [32, '6155165845110748233', '6155165845110748233'],
  [33, '11019406018503722265', '16227285644246871625'],
  [64, '6815799472089973805', '6286897037629895820'],
  [65, '7886058201066118611', '13990288458490117625'],
  [96, '2139699981032207630', '15534959822342308504'],
  [97, '929554452698679415', '929554452698679415'],
  [256, '4133684338392860273', '4133684338392860273'],
  [257, '6950672321769653439', '3234279958846337320'],
  [511, '5415156484800837983', '17580977986639302462'],
  [512, '17992751330795669136', '15392492302317236934'],
  [513, '9787693047935931801', '9381148597770083712'],
  [1024, '3512055084989023669', '1315743105756252880'],
  [2049, '1506349066088618079', '346858944166687403'],
];

function input(length) {
  return Buffer.from(Array.from({ length }, (_, i) => (i * 73 + 19) & 255));
}

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-farmhash-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('FarmHash and fingerprints match ClickHouse byte vectors', () => {
  for (const [length, hash, fingerprint] of vectors) {
    const bytes = input(length);
    assert.equal(farmHash64(bytes).toString(), hash, 'hash length ' + length);
    assert.equal(farmFingerprint64(bytes).toString(), fingerprint, 'fingerprint length ' + length);
  }
});

const expressions = [
  'farmHash64()', 'farmFingerprint64()', "farmHash64('abc')", "farmFingerprint64('abc')",
  'farmHash64(toInt8(-1))', 'farmFingerprint64(toBFloat16(1.1))',
  "farmHash64('abc','def')", "farmFingerprint64('abc','def')",
  'farmHash64([1,2])', 'farmFingerprint64([1,2])',
  "farmHash64(tuple('abc',toUInt16(2)))", "farmFingerprint64(tuple('abc',toUInt16(2)))",
];
const query = 'SELECT ' + expressions.map((expression, i) => 'toString(' + expression + ') AS h' + i).join(',');

test('FarmHash SQL handles scalar and compound values', async () => {
  await withEngine(async (engine) => {
    const [row] = (await engine.execute(query)).rows;
    assert.deepEqual(Object.values(row), [
      '16324913028386710556', '16324913028386710556', '2640714258260161385', '2640714258260161385',
      '8055013221972926055', '14754683508365539446', '16417465252417732333', '14395637255003363374',
      '5171949009262398126', '15913024493517370460', '4430996622234064376', '12908643549718254757',
    ]);
    const types = await engine.execute(
      'SELECT toTypeName(farmHash64(NULL)) AS n,' +
      "toTypeName(farmFingerprint64(toLowCardinality('abc'))) AS l",
    );
    assert.deepEqual(types.rows, [{ n: 'Nullable(Nothing)', l: 'LowCardinality(UInt64)' }]);
    const catalog = await engine.execute(
      "SELECT name FROM system.functions WHERE name IN ('farmHash64','farmFingerprint64') ORDER BY name",
    );
    assert.deepEqual(catalog.rows, [{ name: 'farmFingerprint64' }, { name: 'farmHash64' }]);
  });
});

test('FarmHash SQL matches ClickHouse for nested and binary inputs', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const inputs = ["unhex('00ff80')", '[NULL,1]', "[[1,2],[3]]", "map('a',1,'b',2)",
      "CAST('hello' AS Dynamic)", "CAST('hello' AS Variant(String,UInt8))",
      'toBFloat16(1.1)', 'toFloat32(1.1)', "unhex('" + input(513).toString('hex') + "')"];
    const sql = 'SELECT ' + inputs.flatMap((value, i) => [
      'toString(farmHash64(' + value + ')) AS h' + i,
      'toString(farmFingerprint64(' + value + ')) AS f' + i,
    ]).join(',');
    const reference = spawnSync(binary, ['local', '--max_threads', '1', '--query', sql + ' FORMAT JSONEachRow'], {
      encoding: 'utf8', timeout: 60_000,
    });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual((await engine.execute(sql)).rows[0], JSON.parse(reference.stdout));
  });
});
