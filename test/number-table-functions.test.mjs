import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-number-functions-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await action(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('number table functions evaluate constant expressions and aliases', async () => {
  await withEngine(async (engine) => {
    const rows = async (sql, options) => (await engine.execute(sql, options)).rows;
    assert.deepEqual(await rows('SELECT number FROM numbers(1+2)'), [
      { number: 0n }, { number: 1n }, { number: 2n },
    ]);
    assert.deepEqual(await rows('WITH 3 AS n SELECT number FROM numbers(n)'), [
      { number: 0n }, { number: 1n }, { number: 2n },
    ]);
    assert.deepEqual(await rows('SELECT 2 AS n,number FROM numbers(n)'), [
      { n: 2, number: 0n }, { n: 2, number: 1n },
    ]);
    assert.deepEqual(await rows('SELECT number FROM numbers({n:UInt64})', { queryParameters: { n: '2' } }), [
      { number: 0n }, { number: 1n },
    ]);
    assert.deepEqual(await rows('SELECT number FROM numbers(toFloat64(3))'), [
      { number: 0n }, { number: 1n }, { number: 2n },
    ]);
    assert.deepEqual(await rows('SELECT zero FROM zeros(1+2)'), [{ zero: 0 }, { zero: 0 }, { zero: 0 }]);
    assert.deepEqual(await rows('SELECT zero FROM zeros(0) LIMIT 2'), [{ zero: 0 }, { zero: 0 }]);
    assert.deepEqual(await rows('SELECT zero FROM zeros_mt(toNullable(2))'), [{ zero: 0 }, { zero: 0 }]);
    assert.deepEqual(await rows('SELECT zero FROM zeros(CAST(2 AS Bool))'), [{ zero: 0 }]);
    assert.deepEqual(await rows('WITH 2 AS n SELECT a.number AS a,b.number AS b ' +
      'FROM numbers(n) a CROSS JOIN numbers(n) b ORDER BY a,b'), [
      { a: 0n, b: 0n }, { a: 0n, b: 1n }, { a: 1n, b: 0n }, { a: 1n, b: 1n },
    ]);
    assert.deepEqual(await rows('SELECT toString(number) AS n FROM numbers(18446744073709551615,3,2)'), [
      { n: '18446744073709551615' }, { n: '1' },
    ]);
  });
});

test('generate_series includes endpoints and supports either step direction', async () => {
  await withEngine(async (engine) => {
    for (const [arguments_, expected] of [
      ['1,5', [1n, 2n, 3n, 4n, 5n]],
      ['1,5,3', [1n, 4n]],
      ['5,0,-2', [5n, 3n, 1n]],
      ['4,4,-1', [4n]],
      ['5,1,2', []],
      ['1,5,-1', []],
    ]) {
      const result = await engine.execute(`SELECT * FROM generate_series(${arguments_})`);
      assert.deepEqual(result.columnTypes, ['UInt64']);
      assert.deepEqual(result.rows, expected.map((generate_series) => ({ generate_series })));
    }
    assert.deepEqual((await engine.execute('SELECT * FROM generateSeries(2,4)')).rows, [
      { generate_series: 2n }, { generate_series: 3n }, { generate_series: 4n },
    ]);
  });
});

test('number table functions validate types, constancy and ranges', async () => {
  await withEngine(async (engine) => {
    for (const source of [
      'numbers(-1)', 'numbers(3.5)', "numbers('3')", 'numbers(NULL)', 'numbers(toNullable(3))',
      'numbers(toUInt128(3))', 'numbers(rand())', 'numbers(number)', 'numbers(1,2,0)',
      'numbers(1,2,-1)', 'numbers(1,2,3,4)', 'zeros(1,2)', 'generate_series(1)',
      'zeros(1.0)', 'zeros(true)', 'zeros(toInt8(2))', 'zeros(toFloat64(2))',
      'generate_series(1,2,0)', 'generate_series(0,18446744073709551615)',
      'generate_series(-1,2)', 'generate_series(1,2,0.5)',
    ]) {
      await assert.rejects(engine.execute(`SELECT * FROM ${source}`), undefined, source);
    }
    assert.deepEqual((await engine.execute('SELECT number FROM numbers(randConstant()%1)')).rows, []);
    assert.deepEqual((await engine.execute('SELECT number FROM numbers() LIMIT 2')).rows, [
      { number: 0n }, { number: 1n },
    ]);
  });
});

test('number table functions match ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const cases = [
    ['numbers(1+2)', 'number'],
    ['numbers(toFloat64(3))', 'number'],
    ['numbers(2,5,2)', 'number'],
    ['numbers_mt(2,5,2)', 'number'],
    ['numbers(18446744073709551615,3,2)', 'number'],
    ['zeros(1+2)', 'zero'],
    ['zeros_mt(2)', 'zero'],
    ['zeros(toNullable(2))', 'zero'],
    ['zeros(CAST(2 AS Bool))', 'zero'],
    ['generate_series(1,5,3)', 'generate_series'],
    ['generateSeries(5,0,-2)', 'generate_series'],
    ['generate_series(1,5,-1)', 'generate_series'],
    ['generate_series(4,4,-1)', 'generate_series'],
  ];
  const queries = cases.map(([source, column], index) =>
    `SELECT ${index} AS id,groupArray(toString(${column})) AS vals FROM ${source}`);
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--multiquery', '--format', 'JSONEachRow', '--query', queries.join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map(JSON.parse);
  await withEngine(async (engine) => {
    const actual = [];
    for (const query of queries) actual.push((await engine.execute(query)).rows[0]);
    assert.deepEqual(actual, expected);
  });
});
