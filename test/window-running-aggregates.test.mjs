import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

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

test('running aggregate values agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT toString(number) AS n,' +
      'toString(count(x) OVER (PARTITION BY p ORDER BY k)) AS c,' +
      'toString(sum(x) OVER (PARTITION BY p ORDER BY k)) AS total,' +
      'toString(avg(x) OVER (PARTITION BY p ORDER BY k)) AS a,' +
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
