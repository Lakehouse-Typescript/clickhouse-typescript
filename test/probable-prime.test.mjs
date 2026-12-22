import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-prime-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

test('isProbablePrime handles wide integers, rounds and native wrappers', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['isProbablePrime(0)', 'UInt8', '00'],
      ['isProbablePrime(1)', 'UInt8', '00'],
      ['isProbablePrime(2)', 'UInt8', '01'],
      ['isProbablePrime(17,1)', 'UInt8', '01'],
      ['isProbablePrime(18,256)', 'UInt8', '00'],
      ["isProbablePrime(toUInt128('170141183460469231731687303715884105727'))", 'UInt8', '01'],
      ["isProbablePrime(toUInt256('57896044618658097711785492504343953926634992332820282019728792003956564819949'),5)", 'UInt8', '01'],
      ["isProbablePrime(toUInt128('18946430107241212369'),1)", 'UInt8', '01'],
      ["isProbablePrime(toUInt256('18946430107241212369'),1)", 'UInt8', '00'],
      ["isProbablePrime(toUInt256('19183353945064688809'),1)", 'UInt8', '01'],
      ['isProbablePrime(toNullable(toUInt128(7)))', 'Nullable(UInt8)', '0001'],
      ['isProbablePrime(toLowCardinality(toUInt8(7)))', 'LowCardinality(UInt8)', '01'],
      ['isProbablePrime(CAST(toUInt128(7) AS Dynamic))', 'Dynamic', '0101'],
      ['isProbablePrime(CAST(NULL AS Dynamic))', 'Dynamic', '00'],
      ['isProbablePrime(CAST(toUInt128(7) AS Variant(UInt128,String)))', 'Nullable(UInt8)', '0001'],
      ['isProbablePrime(3,toNullable(toUInt8(1)))', 'Nullable(UInt8)', '0001'],
      ['isProbablePrime(3,toLowCardinality(toUInt8(1)))', 'LowCardinality(UInt8)', '01'],
      ['isProbablePrime(3,CAST(NULL AS Nullable(UInt8)))', 'Nullable(UInt8)', '01'],
      ['isProbablePrime(NULL)', 'Nullable(Nothing)', '01'],
    ];
    for (const [expression, type, bytes] of cases) {
      const result = await engine.execute('SELECT ' + expression + ' AS v', { nativeOutput: true });
      assert.deepEqual(result.columnTypes, [type], expression);
      assert.equal(encodeRowBinary(result, 'RowBinary').toString('hex').toUpperCase(), bytes, expression);
    }
    for (const expression of [
      'isprobableprime(3)', 'isProbablePrime(-7)', 'isProbablePrime(toInt128(7))', 'isProbablePrime(1.5)',
      'isProbablePrime(3,0)', 'isProbablePrime(3,257)', 'isProbablePrime(3,-1)', 'isProbablePrime(3,1.0)',
      'isProbablePrime(3,toUInt128(1))', 'isProbablePrime(3,materialize(toUInt8(1)))',
      'isProbablePrime()', 'isProbablePrime(1,1,2)', 'isProbablePrime(1)(2)',
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('wide primality witnesses and metadata match ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const values = [
      '18946430107241212369', '19183353945064688809', '19313499275721146161', '19619061403529809729',
      '3435285915174213773285736375635729567211721',
      '1788362114028479406416040502277284114852801',
      '2289875757954053131891527373212545893582957741280735051050912864312898424409',
      '2289866237465668675960025777123162407402438309883048753683754034214068338329',
    ];
    const expressions = [];
    for (const value of values) {
      for (const width of value.length > 39 ? [256] : [128, 256]) {
        for (const rounds of [1, 2, 5]) {
          expressions.push(`isProbablePrime(toUInt${width}('${value}'),${rounds}) AS p${expressions.length}`);
        }
      }
    }
    const sql = 'SELECT ' + expressions.join(',');
    const result = await engine.execute(sql, { nativeOutput: true });
    const reference = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '-q', sql + ' FORMAT RowBinary'], { timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference.stdout);
    const catalog = "SELECT name,syntax,description,arguments,returned_value FROM system.functions WHERE name = 'isProbablePrime'";
    const metadata = spawnSync(binary, ['local', '--max_threads', '1', '-q', catalog + ' FORMAT JSONEachRow'],
      { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(metadata.error);
    assert.equal(metadata.status, 0, metadata.stderr);
    assert.deepEqual((await engine.execute(catalog)).rows, [JSON.parse(metadata.stdout.trim())]);
  });
});
