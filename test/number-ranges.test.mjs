import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-number-ranges-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await action(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('numeric bounds finish unbounded sources and preserve stepped and wrapped ranges', async () => {
  await withEngine(async (engine) => {
    const rows = async (sql) => (await engine.execute(sql)).rows;
    assert.deepEqual(await rows('SELECT number FROM numbers() WHERE number < 5'), [
      { number: 0n }, { number: 1n }, { number: 2n }, { number: 3n }, { number: 4n },
    ]);
    assert.deepEqual(await rows('SELECT number FROM numbers() WHERE number IN (4,1,4,7)'), [
      { number: 1n }, { number: 4n }, { number: 7n },
    ]);
    assert.deepEqual(await rows('SELECT number FROM numbers(10,10,3) WHERE number BETWEEN 14 AND 18'), [
      { number: 16n },
    ]);
    assert.deepEqual(await rows('SELECT generate_series FROM generate_series(10,0,-2) WHERE generate_series < 5'), [
      { generate_series: 4n }, { generate_series: 2n }, { generate_series: 0n },
    ]);
    assert.deepEqual(await rows('SELECT toString(number) AS n FROM numbers(18446744073709551613,6,2) ' +
      'WHERE number < 3 OR number >= 18446744073709551613'), [
      { n: '18446744073709551613' }, { n: '18446744073709551615' }, { n: '1' },
    ]);
    assert.deepEqual(await rows('SELECT zero FROM zeros() WHERE zero = 1'), []);
    await assert.rejects(engine.execute('SELECT zero FROM zeros() WHERE zero = 0'), /Unbounded/);
    await assert.rejects(engine.execute('SELECT number FROM numbers() WHERE number >= 0'), /Unbounded/);
  });
});

test('range extraction agrees with full scans for compound predicates', async () => {
  await withEngine(async (engine) => {
    const predicates = [
      'number = 4', 'number != 3', 'number < 8', '12 >= number', 'number > -1',
      'number BETWEEN 4 AND 16', 'number NOT BETWEEN 7 AND 11', 'number IN (1,4,9)',
      'number NOT IN (0,2,7)', 'number % 3 = 1', 'NOT (number < 5)',
    ];
    const combined = predicates.flatMap((left, index) => [
      left, `(${left}) AND (${predicates[(index + 3) % predicates.length]})`,
      `(${left}) OR (${predicates[(index + 5) % predicates.length]})`,
    ]);
    for (const predicate of combined) {
      const query = (filter) => `SELECT number FROM numbers(3,35,2) WHERE ${filter}`;
      const actual = (await engine.execute(query(predicate))).rows;
      const fullScan = (await engine.execute(query(predicate.replace(/\bnumber\b/g, '(number+0)')))).rows;
      assert.deepEqual(actual, fullScan, predicate);
    }
  });
});

test('large numeric offsets are reached without scanning preceding rows', () => {
  const script = `
    import {mkdtemp,rm} from 'node:fs/promises';
    import {tmpdir} from 'node:os';
    import {join} from 'node:path';
    import {ClickHouseEngine,MergeTreeStore} from './dist/index.js';
    const root=await mkdtemp(join(tmpdir(),'clickhouse-range-offset-'));
    try {
      const store=new MergeTreeStore(root); await store.open();
      const engine=new ClickHouseEngine(store);
      const queries=[
        'SELECT number FROM numbers() WHERE number >= 1000000000000 LIMIT 3',
        'SELECT number FROM numbers() WHERE number BETWEEN 1000000000000 AND 1000000000002',
        'SELECT number FROM numbers() WHERE number IN (1,1000000000000)',
        'SELECT generate_series FROM generate_series(1000000000000,0,-3) WHERE generate_series < 5',
      ];
      for (const query of queries) {
        const result=await engine.execute(query);
        console.log(result.rows.map(row=>String(Object.values(row)[0])).join(','));
      }
    } finally { await rm(root,{recursive:true,force:true}); }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.deepEqual(result.stdout.trim().split('\n'), [
    '1000000000000,1000000000001,1000000000002',
    '1000000000000,1000000000001,1000000000002',
    '1,1000000000000',
    '4,1',
  ]);
});

test('counts over generated ranges agree with row-by-row aggregation', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['numbers(0)', 'number', ''],
      ['numbers(37)', 'number', ''],
      ['numbers(10,37,3)', 'number', 'WHERE number BETWEEN 14 AND 30'],
      ['numbers(10,37,3)', 'number', 'WHERE number IN (10,13,13,22,35)'],
      ['numbers(18446744073709551613,10,2)', 'number', 'WHERE number < 5 OR number >= 18446744073709551613'],
      ['numbers()', 'number', 'WHERE number < 19 AND number NOT IN (2,4,9)'],
      ['numbers_mt(30)', 'number', 'WHERE number % 3 = 1'],
      ['zeros(27)', 'zero', ''],
      ['zeros_mt(27)', 'zero', 'WHERE zero != 0'],
      ['zeros()', 'zero', 'WHERE zero = 1'],
      ['generate_series(20,0,-3)', 'generate_series', 'WHERE generate_series BETWEEN 3 AND 13'],
      ['generate_series(1,20,3)', 'generate_series', 'WHERE generate_series != 7'],
      ['generate_series(3,10,-2)', 'generate_series', ''],
    ];
    for (const [source, column, filter] of cases) {
      const actual = await engine.execute(`SELECT count() AS n, count(*) AS s, count(${column}) AS c FROM ${source} ${filter}`);
      const scanned = await engine.execute(`SELECT count(${column}+toUInt8(0)) AS n FROM ${source} ${filter}`);
      assert.deepEqual(actual.rows, [{ n: scanned.rows[0].n, s: scanned.rows[0].n, c: scanned.rows[0].n }],
        `${source} ${filter}`);
    }
    assert.deepEqual((await engine.execute('SELECT count() AS n FROM numbers(10) WHERE number % 2 = 0 HAVING n > 2')).rows,
      [{ n: 5n }]);
    assert.deepEqual((await engine.execute('SELECT count() AS n FROM numbers(10) LIMIT 1 OFFSET 1')).rows, []);
    assert.deepEqual((await engine.execute('SELECT count(NULL) AS n FROM numbers(10)')).rows, [{ n: 0n }]);
    await assert.rejects(engine.execute('SELECT count() FROM numbers()'), /Unbounded/);
    await assert.rejects(engine.execute('SELECT count() FROM zeros(0) WHERE zero = 0'), /Unbounded/);
  });
});

test('sums and extrema over generated ranges agree with row-by-row aggregation', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['numbers(0)', 'number', ''],
      ['numbers(30)', 'number', ''],
      ['numbers(10,37,3)', 'number', 'WHERE number BETWEEN 14 AND 30'],
      ['numbers(10,37,3)', 'number', 'WHERE number IN (10,13,13,22,35)'],
      ['numbers(18446744073709551613,10,2)', 'number', ''],
      ['numbers(18446744073709551613,10,2)', 'number', 'WHERE number < 5 OR number >= 18446744073709551613'],
      ['numbers()', 'number', 'WHERE number < 19 AND number NOT IN (2,4,9)'],
      ['numbers_mt(30)', 'number', 'WHERE number % 3 = 1'],
      ['zeros(27)', 'zero', ''],
      ['zeros_mt(27)', 'zero', 'WHERE zero != 0'],
      ['zeros()', 'zero', 'WHERE zero = 1'],
      ['generate_series(20,0,-3)', 'generate_series', 'WHERE generate_series BETWEEN 3 AND 13'],
      ['generate_series(1,20,3)', 'generate_series', 'WHERE generate_series != 7'],
      ['generate_series(3,10,-2)', 'generate_series', ''],
    ];
    for (const [source, column, filter] of cases) {
      const actual = await engine.execute(`SELECT count() AS n,sum(${column}) AS s,min(${column}) AS lo,max(${column}) AS hi ` +
        `FROM ${source} ${filter}`);
      const value = `${column}+toUInt8(0)`;
      const scanned = await engine.execute(`SELECT count(${value}) AS n,sum(${value}) AS s,min(${value}) AS lo,max(${value}) AS hi ` +
        `FROM ${source} ${filter}`);
      assert.deepEqual(actual.rows, scanned.rows, `${source} ${filter}`);
    }
  });
});

test('large generated counts do not materialize rows', () => {
  const script = `
    import {mkdtemp,rm} from 'node:fs/promises';
    import {tmpdir} from 'node:os';
    import {join} from 'node:path';
    import {ClickHouseEngine,MergeTreeStore} from './dist/index.js';
    const root=await mkdtemp(join(tmpdir(),'clickhouse-range-count-'));
    try {
      const store=new MergeTreeStore(root); await store.open();
      const engine=new ClickHouseEngine(store);
      const queries=[
        'SELECT count() AS n FROM numbers(18446744073709551615)',
        'SELECT count() AS n FROM numbers(0,18446744073709551615,3)',
        'SELECT count() AS n FROM numbers() WHERE number < 1000000000000',
        'SELECT count() AS n FROM numbers(1000000000000) WHERE number BETWEEN 10 AND 100000000000',
        'SELECT count() AS n FROM generate_series(1000000000000,0,-3)',
        'SELECT count() AS n FROM generate_series(1000000000000,0,-3) WHERE generate_series < 5',
        'SELECT count() AS n FROM zeros(1000000000000)',
        'SELECT count() AS n FROM zeros() WHERE zero != 0',
      ];
      for (const query of queries) console.log(String((await engine.execute(query)).rows[0].n));
    } finally { await rm(root,{recursive:true,force:true}); }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.deepEqual(result.stdout.trim().split('\n'), [
    '18446744073709551615', '6148914691236517205', '1000000000000', '99999999991',
    '333333333334', '2', '1000000000000', '0',
  ]);
});

test('large generated aggregates do not materialize rows', () => {
  const script = `
    import {mkdtemp,rm} from 'node:fs/promises';
    import {tmpdir} from 'node:os';
    import {join} from 'node:path';
    import {ClickHouseEngine,MergeTreeStore} from './dist/index.js';
    const root=await mkdtemp(join(tmpdir(),'clickhouse-range-aggregates-'));
    try {
      const store=new MergeTreeStore(root); await store.open();
      const engine=new ClickHouseEngine(store);
      const queries=[
        'SELECT count() AS n,sum(number) AS s,min(number) AS lo,max(number) AS hi FROM numbers(1000000000000)',
        'SELECT count() AS n,sum(number) AS s,min(number) AS lo,max(number) AS hi FROM numbers(18446744073709551613,10,2)',
        'SELECT count() AS n,sum(generate_series) AS s,min(generate_series) AS lo,max(generate_series) AS hi ' +
          'FROM generate_series(1000000000000,0,-3) WHERE generate_series < 5',
      ];
      for (const query of queries) console.log(Object.values((await engine.execute(query)).rows[0]).map(String).join(','));
    } finally { await rm(root,{recursive:true,force:true}); }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const size = 1_000_000_000_000n;
  const sum = BigInt.asUintN(64, size * (size - 1n) / 2n);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    `${size},${sum},0,${size - 1n}`,
    '5,5,1,18446744073709551615',
    '2,5,1,4',
  ]);
});

test('generated counts match ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const queries = [
    'SELECT count() AS n, count(*) AS s, count(number) AS c FROM numbers(0)',
    'SELECT count() AS n, count(*) AS s, count(number) AS c FROM numbers(37)',
    'SELECT count() AS n FROM numbers(10,37,3) WHERE number BETWEEN 14 AND 30',
    'SELECT count() AS n FROM numbers(10,37,3) WHERE number IN (10,13,13,22,35)',
    'SELECT count() AS n FROM numbers(18446744073709551613,10,2) WHERE number < 5',
    'SELECT count() AS n FROM zeros(27) WHERE zero = 0',
    'SELECT count() AS n FROM zeros_mt(27) WHERE zero != 0',
    'SELECT count() AS n FROM generate_series(20,0,-3) WHERE generate_series BETWEEN 3 AND 13',
    'SELECT count() AS n FROM generate_series(3,10,-2)',
    'SELECT count() AS n,sum(number) AS s,min(number) AS lo,max(number) AS hi FROM numbers(0)',
    'SELECT count() AS n,sum(number) AS s,min(number) AS lo,max(number) AS hi FROM numbers(18446744073709551613,10,2)',
    'SELECT count() AS n,sum(number) AS s,min(number) AS lo,max(number) AS hi FROM numbers(10,37,3) ' +
      'WHERE number BETWEEN 14 AND 30',
    'SELECT sum(zero) AS s,min(zero) AS lo,max(zero) AS hi FROM zeros(27)',
    'SELECT sum(generate_series) AS s,min(generate_series) AS lo,max(generate_series) AS hi ' +
      'FROM generate_series(20,0,-3) WHERE generate_series BETWEEN 3 AND 13',
  ];
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--multiquery', '--format', 'JSONEachRow',
    '--output_format_json_quote_64bit_integers', '0',
    '--query', queries.map((query, index) => `SELECT ${index} AS id,* FROM (${query})`).join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map(JSON.parse);
  await withEngine(async (engine) => {
    const actual = [];
    for (const [index, query] of queries.entries()) {
      const result = await engine.execute(`SELECT ${index} AS id,* FROM (${query})`);
      for (const row of result.rows) actual.push(Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, typeof value === 'bigint' ? Number(value) : value]),
      ));
    }
    assert.deepEqual(actual, expected);
  });
});

test('bounded numeric filters match ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const queries = [
    'SELECT number FROM numbers() WHERE number < 5',
    'SELECT number FROM numbers() WHERE number = 1000000000000',
    'SELECT number FROM numbers() WHERE number >= 1000000000000 LIMIT 3',
    'SELECT number FROM numbers() WHERE number IN (1,4,1000000000000)',
    'SELECT number FROM numbers() WHERE number < 10 AND number%3=1',
    'SELECT number FROM numbers() WHERE number < 3 OR number = 1000000000000',
    'SELECT number FROM numbers(10,10,3) WHERE number >= 14 AND number < 19',
    'SELECT generate_series FROM generate_series(10,0,-2) WHERE generate_series < 5',
    'SELECT number FROM numbers() WHERE 5 > number ORDER BY number DESC',
  ];
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--multiquery', '--format', 'JSONEachRow',
    '--output_format_json_quote_64bit_integers', '0',
    '--query', queries.map((query, index) => `SELECT ${index} AS id,* FROM (${query})`).join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map(JSON.parse);
  await withEngine(async (engine) => {
    const actual = [];
    for (const [index, query] of queries.entries()) {
      const result = await engine.execute(`SELECT ${index} AS id,* FROM (${query})`);
      for (const row of result.rows) actual.push(Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, typeof value === 'bigint' ? Number(value) : value]),
      ));
    }
    assert.deepEqual(actual, expected);
  });
});
