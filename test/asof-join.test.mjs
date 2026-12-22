import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const run = promisify(execFile);
const left = '(SELECT number AS id,number%2 AS k,number*2 AS t FROM numbers(5)) l';
const right = '(SELECT number+10 AS id,number%2 AS k,number*3 AS t FROM numbers(5)) r';

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-asof-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await action(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function query(direction, condition, nulls = 1) {
  return 'SELECT l.id AS lid,r.id AS rid,l.t AS lt,r.t AS rt FROM ' + left + ' ' + direction +
    ' JOIN ' + right + ' ' + condition + ' ORDER BY lid SETTINGS join_use_nulls=' + nulls;
}

function normalize(value) {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

test('ASOF joins support USING, direction variants and computed keys', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(query('LEFT ASOF', 'USING(k,t)'));
    assert.deepEqual(normalize(result.rows), [
      { lid: 0, rid: 10, lt: 0, rt: 0 },
      { lid: 1, rid: null, lt: 2, rt: null },
      { lid: 2, rid: 10, lt: 4, rt: 0 },
      { lid: 3, rid: 11, lt: 6, rt: 3 },
      { lid: 4, rid: 12, lt: 8, rt: 6 },
    ]);
    assert.deepEqual(result.columnTypes, ['UInt64', 'Nullable(UInt64)', 'UInt64', 'Nullable(UInt64)']);
    const computed = await engine.execute(query('ASOF LEFT', 'ON l.k+1=r.k+1 AND l.t+1>=r.t'));
    assert.deepEqual(normalize(computed.rows), [
      { lid: 0, rid: 10, lt: 0, rt: 0 },
      { lid: 1, rid: 11, lt: 2, rt: 3 },
      { lid: 2, rid: 10, lt: 4, rt: 0 },
      { lid: 3, rid: 11, lt: 6, rt: 3 },
      { lid: 4, rid: 12, lt: 8, rt: 6 },
    ]);
    const forward = await engine.execute(query('INNER ASOF', 'ON r.k=l.k AND r.t>l.t'));
    assert.deepEqual(normalize(forward.rows), [
      { lid: 0, rid: 12, lt: 0, rt: 6 },
      { lid: 1, rid: 11, lt: 2, rt: 3 },
      { lid: 2, rid: 12, lt: 4, rt: 6 },
      { lid: 3, rid: 13, lt: 6, rt: 9 },
      { lid: 4, rid: 14, lt: 8, rt: 12 },
    ]);
    await assert.rejects(engine.execute(query('ASOF', 'USING(t)')));
    await assert.rejects(engine.execute(query('ASOF', 'ON l.k=r.k')));
  });
});

test('ASOF joins find the nearest eligible row in large key groups', async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT count() AS n,sum(r.id) AS total FROM ' +
      '(SELECT 0 AS k,number*3 AS t FROM numbers(3000)) l ASOF JOIN ' +
      '(SELECT toUInt64(0) AS k,number*2 AS t,number AS id FROM numbers(5000)) r ' +
      'ON l.k=r.k AND l.t>=r.t AND r.id%2=0';
    const result = await engine.execute(sql);
    const total = Array.from({ length: 3000 }, (_value, index) => Math.floor(3 * index / 4) * 2)
      .reduce((sum, value) => sum + value, 0);
    assert.deepEqual(normalize(result.rows), [{ n: 3000, total }]);
  });
});

test('mixed IPv4 and integer keys use the join index', async () => {
  await withEngine(async (engine) => {
    const sources = '(SELECT toIPv4(toUInt32(number)) AS k,number AS t FROM numbers(3000)) l ';
    const right = '(SELECT number AS k,number AS t FROM numbers(5000)) r ';
    for (const join of ['INNER ALL JOIN ', 'ASOF JOIN ']) {
      const condition = join.startsWith('ASOF') ? 'ON l.k=r.k AND l.t>=r.t' : 'ON l.k=r.k';
      const result = await engine.execute('SELECT count() AS n FROM ' + sources + join + right + condition);
      assert.equal(Number(result.rows[0].n), 3000);
    }
  });
});

test('ASOF using keys distinguish equality and ordered integer types', async () => {
  await withEngine(async (engine) => {
    const equality = 'SELECT toTypeName(k) AS t,count() AS n FROM ' +
      '(SELECT number AS k,number AS ts FROM numbers(300)) l ASOF JOIN ' +
      '(SELECT toInt8(number) AS k,number AS ts FROM numbers(300)) r USING(k,ts) GROUP BY t';
    const ordered = 'SELECT count() FROM ' +
      '(SELECT toUInt8(1) AS k,number AS ts FROM numbers(300)) l ASOF JOIN ' +
      '(SELECT toUInt8(1) AS k,toInt8(number) AS ts FROM numbers(300)) r USING(k,ts)';
    assert.deepEqual(normalize((await engine.execute(equality)).rows), [{ t: 'Int8', n: 128 }]);
    await assert.rejects(engine.execute(ordered), /no common type/);
    if (binary) {
      const { stdout } = await run(binary, ['local', '--max_threads', '1', '--format', 'JSON',
        '--output_format_json_quote_64bit_integers', '0', '--query', equality], { timeout: 30_000 });
      assert.deepEqual(normalize((await engine.execute(equality)).rows), JSON.parse(stdout).data);
    }
  });
});

test('ASOF joins agree with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const queries = [];
    for (const direction of ['ASOF', 'ASOF LEFT', 'LEFT ASOF', 'INNER ASOF']) {
      for (const condition of [
        'USING(k,t)', 'ON l.k=r.k AND l.t>=r.t', 'ON r.k=l.k AND r.t<l.t',
        'ON l.k=r.k AND l.t<=r.t', 'ON l.k+1=r.k+1 AND l.t+1>=r.t',
        'ON l.k=r.k AND l.t>=toUInt32(r.t)',
      ]) {
        for (const nulls of [0, 1]) queries.push(query(direction, condition, nulls));
      }
    }
    for (const condition of ['ON l.k=r.k AND l.t>=r.t', 'USING(k,t)']) {
      queries.push('SELECT l.id AS lid,r.id AS rid FROM ' +
        '(SELECT number AS id,toUInt8(number%2) AS k,toUInt32(number*2) AS t FROM numbers(5)) l ' +
        'ASOF LEFT JOIN ' +
        '(SELECT number+10 AS id,toUInt64(number%2) AS k,toUInt64(number*3) AS t FROM numbers(5)) r ' +
        condition + ' ORDER BY lid SETTINGS join_use_nulls=1');
    }
    for (const operator of ['>=', '>', '<=', '<']) {
      queries.push('SELECT l.id AS lid,r.id AS rid FROM ' +
        '(SELECT number AS id,0 AS k,number AS t FROM numbers(7)) l ASOF LEFT JOIN ' +
        '(SELECT number AS id,0 AS k,(number*7)%5 AS t FROM numbers(20)) r ' +
        'ON l.k=r.k AND l.t' + operator + 'r.t ORDER BY lid SETTINGS join_use_nulls=1');
    }
    let next = 0;
    async function check() {
      while (next < queries.length) {
        const sql = queries[next++];
        const { stdout } = await run(binary, ['local', '--max_threads', '1', '--format', 'JSON',
          '--output_format_json_quote_64bit_integers', '0', '--query', sql], { timeout: 30_000 });
        const reference = JSON.parse(stdout);
        const actual = await engine.execute(sql);
        assert.deepEqual(normalize(actual.rows), reference.data, sql);
        assert.deepEqual(actual.columnTypes, reference.meta.map((column) => column.type), sql);
      }
    }
    await Promise.all([check(), check(), check()]);
  });
});
