import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-grouping-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const source = 'FROM (SELECT number%2 AS a,number%3 AS b,number AS v FROM numbers(3))';
const rollup = 'SELECT a,b,grouping(a,b) AS g,count() AS n ' + source +
  ' GROUP BY ROLLUP(a,b) ORDER BY g,a,b';

test('grouping sets make omitted keys nullable when requested', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(rollup + ' SETTINGS group_by_use_nulls=1');
    assert.deepEqual(result.columnTypes, ['Nullable(UInt8)', 'Nullable(UInt8)', 'UInt64', 'UInt64']);
    assert.deepEqual(result.rows, [
      { a: 0, b: 0, g: 0n, n: 1n },
      { a: 0, b: 2, g: 0n, n: 1n },
      { a: 1, b: 1, g: 0n, n: 1n },
      { a: 0, b: null, g: 1n, n: 2n },
      { a: 1, b: null, g: 1n, n: 1n },
      { a: null, b: null, g: 3n, n: 3n },
    ]);
    const types = await engine.execute('SELECT toTypeName(a) AS t,a,grouping(a) AS g ' +
      'FROM (SELECT number%2 AS a FROM numbers(3)) GROUP BY ROLLUP(a) ORDER BY g,a SETTINGS group_by_use_nulls=1');
    assert.deepEqual(types.rows, [
      { t: 'Nullable(UInt8)', a: 0, g: 0n },
      { t: 'Nullable(UInt8)', a: 1, g: 0n },
      { t: 'Nullable(UInt8)', a: null, g: 1n },
    ]);
    const expressionTypes = await engine.execute('SELECT a+1 AS v,toTypeName(a+1) AS t,grouping(a) AS g ' +
      'FROM (SELECT number%2 AS a FROM numbers(3)) GROUP BY ROLLUP(a) ORDER BY g,v SETTINGS group_by_use_nulls=1');
    assert.deepEqual(expressionTypes.rows, [
      { v: 1, t: 'Nullable(UInt16)', g: 0n },
      { v: 2, t: 'Nullable(UInt16)', g: 0n },
      { v: null, t: 'Nullable(UInt16)', g: 1n },
    ]);
    const regular = await engine.execute('SELECT a,count() AS n ' + source +
      ' GROUP BY a ORDER BY a SETTINGS group_by_use_nulls=1');
    assert.deepEqual(regular.columnTypes, ['UInt8', 'UInt64']);
    const aggregate = await engine.execute('SELECT a,sum(v) AS s ' + source +
      ' GROUP BY ROLLUP(a) ORDER BY a SETTINGS group_by_use_nulls=1');
    assert.deepEqual(aggregate.columnTypes, ['Nullable(UInt8)', 'UInt64']);
    assert.deepEqual(aggregate.rows, [{ a: 0, s: 2n }, { a: 1, s: 1n }, { a: null, s: 3n }]);
    const tuples = await engine.execute('SELECT a,grouping(a) AS g ' +
      'FROM (SELECT tuple(number%2,number%3) AS a FROM numbers(3)) ' +
      'GROUP BY ROLLUP(a) ORDER BY g,a SETTINGS group_by_use_nulls=1');
    assert.deepEqual(tuples.columnTypes, ['Nullable(Tuple(UInt8, UInt8))', 'UInt64']);
    assert.deepEqual(tuples.rows.at(-1), { a: null, g: 1n });
    const arrays = await engine.execute('SELECT a,grouping(a) AS g ' +
      'FROM (SELECT [number%2] AS a FROM numbers(3)) ' +
      'GROUP BY ROLLUP(a) ORDER BY g,a SETTINGS group_by_use_nulls=1');
    assert.deepEqual(arrays.columnTypes, ['Array(UInt8)', 'UInt64']);
    assert.deepEqual(arrays.rows.at(-1), { a: [], g: 1n });
  });
});

test('empty input follows the grouping form', async () => {
  await withEngine(async (engine) => {
    for (const form of ['ROLLUP(number)', 'CUBE(number)']) {
      assert.deepEqual((await engine.execute('SELECT count() AS n FROM numbers(0) GROUP BY ' + form)).rows, []);
    }
    assert.deepEqual((await engine.execute('SELECT count() AS n FROM numbers(0) GROUP BY GROUPING SETS ((),(number))')).rows,
      [{ n: 0n }]);
    assert.deepEqual((await engine.execute('SELECT count() AS n FROM numbers(0)')).rows, [{ n: 0n }]);
  });
});

test('grouping forms match ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = [
    rollup,
    ...['ROLLUP(a,b)', 'CUBE(a,b)', 'GROUPING SETS ((a,b),(a),(b),())'].flatMap((form) => [
      'SELECT a,b,grouping(b,a) AS g,sum(v) AS s ' + source + ' GROUP BY ' + form + ' ORDER BY g,a,b',
      'SELECT a,b,grouping(a,b) AS g,count() AS n ' + source + ' GROUP BY ' + form +
        ' ORDER BY g,a,b SETTINGS group_by_use_nulls=1',
    ]),
    'SELECT count() AS n FROM numbers(0) GROUP BY ROLLUP(number)',
    'SELECT count() AS n FROM numbers(0) GROUP BY GROUPING SETS ((),(number))',
    'SELECT a,toTypeName(a) AS t,grouping(a) AS g FROM ' +
      '(SELECT tuple(number%2,number%3) AS a FROM numbers(3)) GROUP BY ROLLUP(a) ORDER BY g,a SETTINGS group_by_use_nulls=1',
    'SELECT a,toTypeName(a) AS t,grouping(a) AS g FROM ' +
      '(SELECT [number%2] AS a FROM numbers(3)) GROUP BY ROLLUP(a) ORDER BY g,a SETTINGS group_by_use_nulls=1',
  ];
  await withEngine(async (engine) => {
    for (const sql of queries) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
        ['local', '--max_threads', '1', '--output_format_json_quote_64bit_integers', '1',
          '--format', 'JSONEachRow', '--query', sql],
        { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr);
      const expected = reference.stdout.trim() === '' ? [] : reference.stdout.trim().split('\n').map(JSON.parse);
      const actual = JSON.parse(JSON.stringify((await engine.execute(sql)).rows,
        (_key, value) => typeof value === 'bigint' ? value.toString() : value));
      assert.deepEqual(actual, expected, sql);
    }
  });
});
