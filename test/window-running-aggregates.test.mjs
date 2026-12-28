import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { createFrameAggregate } from '../dist/sql/window-aggregates.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-running-window-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const source = '(SELECT number,number%2 AS p,intDiv(number,2) AS k,' +
  'if(number%3=0,CAST(NULL AS Nullable(Int64)),toInt64(number)-4) AS x,' +
  "if(number%4=0,CAST(NULL AS Nullable(Float64)),if(number=1,toFloat64('-0'),toFloat64(number)/10)) AS f," +
  'if(number%3=0,CAST(NULL AS Nullable(Decimal(9,2))),toDecimal32(number,2)) AS d,' +
  'if(number%3=0,CAST(NULL AS Nullable(String)),toString(number%3)) AS s FROM numbers(9))';

test('running aggregate prefixes agree with bounded frames over the same rows', async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'count()', 'count(x)', 'sum(x)', 'avg(x)', 'min(x)', 'max(x)',
      'sum(f)', 'avg(f)', 'min(f)', 'max(f)', 'sum(d)', 'avg(d)', 'min(s)', 'max(s)', 'count([x])', 'min([x])',
    ];
    const frames = [
      ['PARTITION BY p ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW',
        'PARTITION BY p ORDER BY number ROWS BETWEEN 2147483646 PRECEDING AND CURRENT ROW'],
      ['ORDER BY number DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING',
        'ORDER BY number DESC ROWS BETWEEN 2147483646 PRECEDING AND 1 PRECEDING'],
      ['PARTITION BY p ORDER BY k DESC GROUPS BETWEEN UNBOUNDED PRECEDING AND 1 FOLLOWING',
        'PARTITION BY p ORDER BY k DESC GROUPS BETWEEN 2147483646 PRECEDING AND 1 FOLLOWING'],
      ['ORDER BY k RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW',
        'ORDER BY k RANGE BETWEEN 2147483646 PRECEDING AND CURRENT ROW'],
      ['ORDER BY k DESC RANGE BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING',
        'ORDER BY k DESC RANGE BETWEEN 2147483646 PRECEDING AND 1 PRECEDING'],
    ];
    for (const [fast, bounded] of frames) {
      const columns = expressions.flatMap((expression, index) => [
        expression + ' OVER (' + fast + ') AS a' + index,
        expression + ' OVER (' + bounded + ') AS b' + index,
      ]);
      const rows = (await engine.execute('SELECT number,' + columns.join(',') + ' FROM ' + source + ' ORDER BY number')).rows;
      for (const row of rows) {
        expressions.forEach((expression, index) => assert.deepEqual(row['a' + index], row['b' + index],
          expression + ' with ' + fast + ' at row ' + row.number));
      }
    }
  });
});

test('running aggregates handle a large partition', async () => {
  await withEngine(async (engine) => {
    const rows = (await engine.execute(
      'SELECT number,count() OVER (ORDER BY number ROWS UNBOUNDED PRECEDING) AS c,' +
      'sum(number) OVER (ORDER BY number ROWS UNBOUNDED PRECEDING) AS s,' +
      'avg(number) OVER (ORDER BY number ROWS UNBOUNDED PRECEDING) AS a FROM numbers(10000)',
    )).rows;
    assert.equal(rows.length, 10000);
    assert.deepEqual(rows[0], { number: 0n, c: 1n, s: 0n, a: 0 });
    assert.deepEqual(rows.at(-1), { number: 9999n, c: 10000n, s: 49995000n, a: 4999.5 });
  });
});

test('conditional windows read each argument once per partition', () => {
  const value = { kind: 'identifier', name: 'x' };
  const mask = { kind: 'identifier', name: 'c' };
  const context = { typeOf: (expr) => expr === mask ? 'Nullable(UInt8)' : 'Nullable(Int64)' };
  for (const [name, args, expected] of [
    ['countif', [mask], [3n, 2n, 0n]],
    ['countif', [value, mask], [2n, 1n, 0n]],
    ['sumif', [value, mask], [8n, 8n, null]],
    ['avgif', [value, mask], [4, 8, null]],
  ]) {
    const read = [];
    const frame = createFrameAggregate({ kind: 'windowFunction', name, arguments: args }, context, (expr) => {
      read.push(expr);
      return expr === mask ? [1, 2, null, 1, 0] : [0n, null, 7n, 8n, 9n];
    });
    assert.deepEqual([frame(0, 4), frame(1, 3), frame(4, 4)], expected, name);
    assert.deepEqual(read, args);
  }
  const call = { kind: 'windowFunction', name: 'sumif', arguments: [value, mask] };
  assert.equal(createFrameAggregate(call, { typeOf: (expr) => expr === mask ? 'UInt8' : 'Float64' }, assert.fail), undefined);
});

test('conditional windows keep masked positions and distinguish empty and nullable frames', async () => {
  await withEngine(async (engine) => {
    const rows = (await engine.execute(
      'SELECT number,countIf(c) OVER w AS seen,countIf(x,c) OVER w AS present,' +
      'sumIf(x,c) OVER w AS s,avgIf(x,c) OVER w AS a,sumIf(number,c) OVER w AS n,avgIf(number,c) OVER w AS mean ' +
      'FROM (SELECT number,if(number%4=0,NULL,toUInt8(number%3)) AS c,if(number%2=0,NULL,number) AS x FROM numbers(9)) ' +
      'WINDOW w AS (PARTITION BY number%2 ORDER BY number ROWS BETWEEN 2 PRECEDING AND 1 PRECEDING) ORDER BY number',
    )).rows;
    const empty = { seen: 0n, present: 0n, s: null, a: null, n: 0n, mean: NaN };
    assert.deepEqual(rows, [
      { number: 0n, ...empty }, { number: 1n, ...empty }, { number: 2n, ...empty },
      { number: 3n, seen: 1n, present: 1n, s: 1n, a: 1, n: 1n, mean: 1 },
      { number: 4n, seen: 1n, present: 0n, s: null, a: null, n: 2n, mean: 2 },
      { number: 5n, seen: 1n, present: 1n, s: 1n, a: 1, n: 1n, mean: 1 },
      { number: 6n, seen: 1n, present: 0n, s: null, a: null, n: 2n, mean: 2 },
      { number: 7n, seen: 1n, present: 1n, s: 5n, a: 5, n: 5n, mean: 5 },
      { number: 8n, ...empty },
    ]);
  });
});

test('conditional windows wrap integer totals and preserve decimal scale as the frame slides', async () => {
  await withEngine(async (engine) => {
    const max = (1n << 127n) - 1n;
    const rows = (await engine.execute(
      'SELECT sumIf(x,c) OVER w AS s,avgIf(x,c) OVER w AS a,sumIf(d,c) OVER w AS ds,avgIf(d,c) OVER w AS da ' +
      `FROM (SELECT number,toBool(number!=1) AS c,toInt128('${max}') AS x,toDecimal64(number+1,2) AS d FROM numbers(5)) ` +
      'WINDOW w AS (ORDER BY number ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) ORDER BY number',
    )).rows;
    assert.deepEqual(rows, [
      { s: max, a: Number(max), ds: 100n, da: 1 },
      { s: max, a: Number(max), ds: 100n, da: 1 },
      { s: -2n, a: -1, ds: 400n, da: 2 },
      { s: -2n, a: -1, ds: 700n, da: 3.5 },
      { s: max - 2n, a: Number(max - 2n) / 3, ds: 1200n, da: 4 },
    ]);
  });
});

test('conditional windows check argument types and evaluate inputs even on rejected rows', async () => {
  await withEngine(async (engine) => {
    const query = (expression) => engine.execute('SELECT ' + expression + ' OVER (ORDER BY number) FROM numbers(3)');
    await assert.rejects(query('sumIf(number,number)'), /UInt8/);
    await assert.rejects(query('countIf(number,number,number<3)'), /argument count/);
    for (const name of ['countIf', 'sumIf', 'avgIf']) {
      await assert.rejects(query(name + '(intDiv(10,number),number>0)'), /Division by zero/);
    }
  });
});

test('running aggregate values agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT toString(number) AS n,' +
      'toString(count(x) OVER (PARTITION BY p ORDER BY k)) AS c,' +
      'toString(sum(x) OVER (PARTITION BY p ORDER BY k)) AS total,' +
      'toString(avg(x) OVER (PARTITION BY p ORDER BY k)) AS a,' +
      'toString(countIf(x,number%3!=1) OVER (ORDER BY k)) AS selected,' +
      'toString(sumIf(x,number%3!=1) OVER (ORDER BY k)) AS subtotal,' +
      'toString(avgIf(d,number%3!=1) OVER (ORDER BY k)) AS mean,' +
      'toString(min(s) OVER (PARTITION BY p ORDER BY k)) AS lo,' +
      'toString(max(s) OVER (PARTITION BY p ORDER BY k)) AS hi FROM ' + source + ' ORDER BY number';
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow',
    ], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual((await engine.execute(sql)).rows, expected);
  });
});
