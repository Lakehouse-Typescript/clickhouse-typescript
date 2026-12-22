import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-current-time-'));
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

test('current time is stable within a query and follows the session timezone', async () => {
  await withEngine(async (engine) => {
    const before = BigInt(Date.now() - 2000) * 1_000_000n;
    const result = await engine.execute(`SELECT number,
      toUnixTimestamp64Nano(now64(9)) AS query_time,
      toUnixTimestamp64Nano(nowInBlock64(9)) AS block_time,
      toUnixTimestamp(now('UTC')) AS seconds,
      toUnixTimestamp64Nano(now64(9,'UTC')) AS utc_time,
      toString(localtime()) AS local_time, toString(now()) AS local_now,
      dateDiff('day',yesterday(),today()) AS days
      FROM numbers(6) SETTINGS max_block_size=2, session_timezone='Asia/Tokyo'`, { nativeOutput: true });
    const after = BigInt(Date.now() + 2000) * 1_000_000n;
    const rows = result.rows;
    assert.equal(rows.length, 6);
    for (const row of rows) {
      assert.ok(row.query_time >= before && row.query_time <= after);
      assert.equal(row.query_time, rows[0].query_time);
      assert.equal(row.utc_time, row.query_time);
      assert.equal(BigInt(row.seconds), row.query_time / 1_000_000_000n);
      assert.equal(row.days, 1n);
    }
    for (const index of [0, 2, 4]) assert.equal(rows[index].block_time, rows[index + 1].block_time);
    const local = await engine.execute("SELECT toString(localtime) AS t,toString(now) AS n SETTINGS session_timezone='Asia/Tokyo'");
    assert.equal(local.rows[0].t, local.rows[0].n.slice(11));
    const aliases = await engine.execute('SELECT toTypeName(now) AS n,toTypeName(CURRENT_TIMESTAMP) AS c,' +
      'toTypeName(localtimestamp) AS l,toTypeName(current_date) AS d,toTypeName(curdate()) AS e,' +
      'toTypeName(UTCTimestamp()) AS u,toTypeName(localtime) AS t');
    assert.deepEqual(aliases.rows[0], {
      n: 'DateTime', c: 'DateTime', l: 'DateTime', d: 'Date', e: 'Date', u: "DateTime('UTC')", t: 'Time',
    });
    assert.equal((await engine.execute('SELECT now AS value FROM (SELECT 42 AS now)')).rows[0].value, 42);
    const grouped = await engine.execute('SELECT now AS n,today AS d,count() AS c FROM numbers(3)');
    assert.equal(grouped.rows[0].c, 3n);
    await assert.rejects(engine.execute('SELECT now,count() FROM (SELECT number AS now FROM numbers(3))'));
  });
});

test('current-time arguments follow ClickHouse types and validation', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT toTypeName(now('UTC')) AS n,
      toTypeName(now64()) AS d, toTypeName(now64(6,'Asia/Tokyo')) AS w,
      toTypeName(nowInBlock()) AS b, toTypeName(nowInBlock64(9,'UTC')) AS c,
      toTypeName(now64(toNullable(3))) AS nullable,
      toTypeName(now64(NULL)) AS missing,
      toTypeName(now(toString(number))) AS dynamic
      FROM numbers(1) SETTINGS allow_nonconst_timezone_arguments=1`);
    assert.deepEqual(result.rows[0], {
      n: "DateTime('UTC')", d: 'DateTime64(3)', w: "DateTime64(6, 'Asia/Tokyo')",
      b: 'DateTime', c: "DateTime64(9, 'UTC')", nullable: 'Nullable(DateTime64(3))',
      missing: 'Nullable(Nothing)', dynamic: 'DateTime',
    });
    for (const sql of [
      'SELECT now(NULL)', 'SELECT now(1)', "SELECT now('Invalid/Zone')", 'SELECT now64(10)',
      'SELECT now64(3.0)', 'SELECT now64(number) FROM numbers(1)',
      'SELECT now(toString(number)) FROM numbers(1)',
      'SELECT nowInBlock64(3,toString(number)) FROM numbers(1) SETTINGS allow_nonconst_timezone_arguments=1',
      'SELECT yesterday(1)', 'SELECT NOWINBLOCK()',
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('current-time function types match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    'now', 'CURRENT_TIMESTAMP', 'localtimestamp', "now('UTC')", "now(toFixedString('UTC',3))",
    'now64()', 'now64(0)', "now64(9,'Asia/Tokyo')", 'now64(toNullable(3))', 'now64(NULL)',
    'nowInBlock()', "nowInBlock('UTC')", 'nowInBlock64()', "nowInBlock64(6,'UTC')",
    'today', 'current_date', 'yesterday()', 'UTCTimestamp()', 'localtime',
  ];
  await withEngine(async (engine) => {
    const sql = 'SELECT ' + expressions.map((expression, index) =>
      'toTypeName(' + expression + ') AS t' + index).join(',') + " SETTINGS session_timezone='Europe/Berlin'";
    const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
      '-q', sql + ' FORMAT JSONEachRow'], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual((await engine.execute(sql)).rows[0], JSON.parse(reference.stdout));
  });
});
