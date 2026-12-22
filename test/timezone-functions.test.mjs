import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, closeHttpServer, createHttpServer } from '../dist/index.js';
import { systemTimeZone } from '../dist/storage/types.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-timezone-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const query = `SELECT timezone() AS session_zone,serverTimezone() AS server_zone,
  timezoneOf(now()) AS default_zone,timezoneOf(toDateTime(0,'US/Eastern')) AS alias,
  timezoneOf(CAST(NULL AS Nullable(DateTime('UTC')))) AS nullable_zone,
  timezoneOffset(CAST(NULL AS Nullable(DateTime('UTC')))) AS nullable_offset,
  timezoneOffset(toDateTime('2024-01-15 12:00:00','America/New_York')) AS winter,
  timezoneOffset(toDateTime64('2024-07-15 12:00:00.123456',6,'America/New_York')) AS summer,
  timezoneOffset(toDateTime(0,'Fixed/UTC+05:30:00')) AS fixed,
  toTypeName(toTimezone(toDateTime64(0,6,'UTC'),'Asia/Tokyo')) AS target_type,
  toTypeName(toTimezone(CAST(NULL AS Nullable(DateTime('UTC'))),'')) AS nullable_type,
  toTypeName(timezoneOffset(toLowCardinality(CAST(NULL AS Nullable(DateTime('UTC')))))) AS low_offset_type,
  toTypeName(toTimezone(toLowCardinality(toDateTime(0,'UTC')),'Asia/Tokyo')) AS low_target_type,
  toString(toTimezone(toDateTime('2024-01-15 12:00:00','UTC'),'Asia/Tokyo')) AS converted
  SETTINGS session_timezone='America/New_York'`;

test('timezone functions use the timestamp type and session zone', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(query)).rows, [{
      session_zone: 'America/New_York', server_zone: systemTimeZone() ?? 'UTC',
      default_zone: 'America/New_York', alias: 'US/Eastern', nullable_zone: 'UTC', nullable_offset: null,
      winter: -18000, summer: -14400, fixed: 19800,
      target_type: "DateTime64(6, 'Asia/Tokyo')", nullable_type: 'Nullable(DateTime)',
      low_offset_type: 'LowCardinality(Nullable(Int32))', low_target_type: "LowCardinality(DateTime('Asia/Tokyo'))",
      converted: '2024-01-15 21:00:00',
    }]);
    for (const sql of [
      'SELECT timezone(1)', 'SELECT serverTimezone(1)', 'SELECT timezoneOf(toDate(0))',
      'SELECT timezoneOffset(1)', "SELECT toTimezone(toDate(0),'UTC')",
      "SELECT timezoneOf(toLowCardinality(toDateTime(0,'UTC')))",
      "SELECT toTimezone(now(),'Not/AZone')", "SELECT toTimezone(now(),if(number=0,'UTC','Asia/Tokyo')) FROM numbers(2)",
      "SELECT toDateTime(0,'asia/tokyo')", "SELECT toDateTime64(0,3,'Fixed/UTC+05:10:00')",
      "SELECT toYear(toDateTime(0,'UTC'),'')", "SELECT toUnixTimestamp('2024-01-15 12:00:00','')",
      "SELECT timezone() SETTINGS session_timezone='Not/AZone'",
      "SELECT timezone() SETTINGS session_timezone='Fixed/UTC+05:10:00'",
    ]) await assert.rejects(engine.execute(sql), sql);
    assert.deepEqual((await engine.execute(
      "SELECT count() AS n FROM system.time_zones WHERE time_zone IN ('UTC','US/Eastern','Asia/Tokyo')",
    )).rows, [{ n: 3n }]);
    assert.deepEqual((await engine.execute(
      "SELECT name FROM system.functions WHERE name IN ('timezone','serverTimezone','timezoneOf','timezoneOffset','toTimezone') ORDER BY name",
    )).rows.map((row) => row.name), ['serverTimezone', 'timezone', 'timezoneOf', 'timezoneOffset', 'toTimezone']);
  });
});

test('empty timezone arguments use the session zone where supported', async () => {
  const sql = `SELECT toTypeName(toDateTime(0,'')) AS dt,
    toTypeName(toDateTime64(0,3,'')) AS dt64,
    toUnixTimestamp(toDateTime('2024-01-15 12:00:00','')) AS seconds,
    toTypeName(toDateTimeOrNull('2024-01-15 12:00:00','')) AS nullable,
    toTypeName(fromUnixTimestamp64Milli(0,'')) AS from_unix,
    toTypeName(parseDateTime('2024-01-15','%F','')) AS parsed,
    toUnixTimestamp(toDateTime(0,'UTC'),'Not/AZone') AS ignored
    SETTINGS session_timezone='America/New_York'`;
  const expected = { dt: 'DateTime', dt64: 'DateTime64(3)', seconds: 1705338000,
    nullable: 'Nullable(DateTime)', from_unix: 'DateTime64(3)', parsed: "DateTime('America/New_York')", ignored: 0 };
  await withEngine(async (engine) => assert.deepEqual((await engine.execute(sql)).rows[0], expected));
  if (process.env.CLICKHOUSE_REFERENCE_BINARY) {
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '1', '--query', sql + ' FORMAT JSONEachRow',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual(JSON.parse(reference.stdout), expected);
  }
});

test('constant and nullable timezone arguments retain ClickHouse result types', async () => {
  const sql = `SELECT
    toTypeName(toDateTime(0,concat('Asia','/Tokyo'))) AS dt,
    toString(toDateTime(0,concat('Asia','/Tokyo'))) AS formatted,
    toTypeName(toDateTime64(0,1+2,concat('Asia','/Tokyo'))) AS dt64,
    toTypeName(toDateTime(0,CAST(NULL AS Nullable(String)))) AS nullable_dt,
    toTypeName(toDateTime(0,toLowCardinality('UTC'))) AS low_dt,
    toTypeName(toTimezone(toDateTime(0),CAST('UTC' AS Nullable(String)))) AS nullable_zone,
    toTypeName(toTimezone(toDateTime(0),toLowCardinality('UTC'))) AS low_zone,
    toTypeName(timezoneOffset(NULL)) AS null_offset,
    toTimezone(toDateTime(0),CAST(NULL AS Nullable(String))) AS null_zone,
    toTypeName(toTimezone(1,NULL)) AS null_result`;
  const expected = { dt: "DateTime('Asia/Tokyo')", formatted: '1970-01-01 09:00:00',
    dt64: "DateTime64(3, 'Asia/Tokyo')", nullable_dt: 'Nullable(DateTime)',
    low_dt: "LowCardinality(DateTime('UTC'))", nullable_zone: "Nullable(DateTime('UTC'))",
    low_zone: "LowCardinality(DateTime('UTC'))", null_offset: 'Nullable(Nothing)', null_zone: null,
    null_result: 'Nullable(Nothing)' };
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(sql)).rows[0], expected);
    await assert.rejects(engine.execute("SELECT toDateTime(0,if(number=0,'UTC','Asia/Tokyo')) FROM numbers(2)"));
    await assert.rejects(engine.execute('SELECT toDateTime64(0,toInt8(3))'));
  });
  if (process.env.CLICKHOUSE_REFERENCE_BINARY) {
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '1', '--query', sql + ' FORMAT JSONEachRow',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual(JSON.parse(reference.stdout), expected);
  }
});

test('session timezones apply to parsing and stay isolated across queries', async () => {
  await withEngine(async (engine) => {
    const sql = "SELECT timezone() AS z,toUnixTimestamp(toDateTime('2024-01-15 12:00:00')) AS t," +
      "toString(toDateTime(0)) AS s";
    const zones = ['UTC', 'Asia/Tokyo', 'America/New_York'];
    const expected = [
      { z: 'UTC', t: 1705320000, s: '1970-01-01 00:00:00' },
      { z: 'Asia/Tokyo', t: 1705287600, s: '1970-01-01 09:00:00' },
      { z: 'America/New_York', t: 1705338000, s: '1969-12-31 19:00:00' },
    ];
    const results = await Promise.all(zones.map((zone) => engine.execute(sql, {
      querySettings: [{ name: 'session_timezone', value: zone, important: true }],
    })));
    assert.deepEqual(results.map((result) => result.rows[0]), expected);
    const sessionSettings = new Map();
    await engine.execute("SET session_timezone='Asia/Tokyo'", { sessionSettings });
    assert.deepEqual((await engine.execute(sql, { sessionSettings })).rows[0], expected[1]);
    assert.deepEqual((await engine.execute(sql + " SETTINGS session_timezone='UTC'", { sessionSettings })).rows[0], expected[0]);
    await engine.execute("SET session_timezone=''", { sessionSettings });
    assert.equal((await engine.execute('SELECT timezone() AS z', { sessionSettings })).rows[0].z, systemTimeZone() ?? 'UTC');
    assert.deepEqual((await engine.execute(
      "SELECT value,type FROM system.settings WHERE name='session_timezone' SETTINGS session_timezone='UTC'",
    )).rows, [{ value: 'UTC', type: 'Timezone' }]);
  });
});

test('inserts and reads use their own session timezones', async () => {
  const statements = [
    "CREATE TABLE t (id UInt8, d DateTime, d64 DateTime64(3), utc DateTime('UTC')) ENGINE=Memory",
    "INSERT INTO t SETTINGS session_timezone='America/New_York' VALUES (1,'2024-01-15 12:00:00','2024-01-15 12:00:00.123','2024-01-15 12:00:00')",
    "INSERT INTO t SETTINGS session_timezone='Asia/Tokyo' VALUES (2,'2024-07-15 12:00:00','2024-07-15 12:00:00.456','2024-07-15 12:00:00')",
    "SELECT id,toUnixTimestamp(d) AS ts,toString(toUnixTimestamp64Milli(d64)) AS ms,toUnixTimestamp(utc) AS u," +
      "toString(d) AS s,toString(d64) AS s64,toString(utc) AS su,timezoneOf(d) AS z FROM t ORDER BY id SETTINGS session_timezone='Europe/Berlin'",
  ];
  const expected = [
    { id: 1, ts: 1705338000, ms: '1705338000123', u: 1705320000, s: '2024-01-15 18:00:00',
      s64: '2024-01-15 18:00:00.123', su: '2024-01-15 12:00:00', z: 'Europe/Berlin' },
    { id: 2, ts: 1721012400, ms: '1721012400456', u: 1721044800, s: '2024-07-15 05:00:00',
      s64: '2024-07-15 05:00:00.456', su: '2024-07-15 12:00:00', z: 'Europe/Berlin' },
  ];
  await withEngine(async (engine) => {
    for (const statement of statements.slice(0, -1)) await engine.execute(statement);
    assert.deepEqual((await engine.execute(statements.at(-1))).rows, expected);
  });
  if (process.env.CLICKHOUSE_REFERENCE_BINARY) {
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '1', '--multiquery', '--query', statements.join(';') + ' FORMAT JSONEachRow',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual(reference.stdout.trim().split('\n').map((line) => JSON.parse(line)), expected);
  }
});

test('historical timezone offsets follow the ClickHouse calendar table', async () => {
  const cases = [
    ['Africa/Accra', '1940-01-01T01:40:00.000Z', 300],
    ['Asia/Kuala_Lumpur', '1901-01-01T00:00:00.000Z', 24406],
    ['Asia/Kuching', '1940-09-13T16:00:00.000Z', 29700],
    ['Europe/Amsterdam', '1940-05-15T23:40:00.000Z', 6600],
    ['Pacific/Kiritimati', '1901-01-01T10:29:19.999Z', -37760],
    ['Pacific/Kiritimati', '1901-01-01T10:29:20.000Z', -37760],
    ['Pacific/Kiritimati', '1901-01-01T10:40:00.000Z', -38400],
    ['Pacific/Norfolk', '1901-01-01T00:00:00.000Z', 40312],
  ];
  const sql = 'SELECT ' + cases.map(([zone, instant], index) =>
    `timezoneOffset(toTimezone(fromUnixTimestamp64Milli(${Date.parse(instant)},'UTC'),'${zone}')) AS c${index}`,
  ).join(',');
  const expected = Object.fromEntries(cases.map(([, , offset], index) => ['c' + index, offset]));
  await withEngine(async (engine) => assert.deepEqual((await engine.execute(sql)).rows[0], expected));
  if (process.env.CLICKHOUSE_REFERENCE_BINARY) {
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '1', '--query', sql + ' FORMAT JSONEachRow',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual(JSON.parse(reference.stdout), expected);
  }
});

test('HTTP renders timestamps in the query session timezone', async () => {
  await withEngine(async (engine) => {
    const server = createHttpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = 'http://127.0.0.1:' + server.address().port + '/';
      const responses = await Promise.all(['UTC', 'Asia/Tokyo'].map((zone) => fetch(url, {
        method: 'POST', body: "SELECT toDateTime(0) AS d SETTINGS session_timezone='" + zone + "' FORMAT JSONEachRow",
      })));
      assert.deepEqual(await Promise.all(responses.map(async (response) => {
        const body = await response.text();
        assert.equal(response.status, 200, body);
        return JSON.parse(body);
      })), [{ d: '1970-01-01 00:00:00' }, { d: '1970-01-01 09:00:00' }]);
    } finally {
      await closeHttpServer(server);
    }
  });
});

test('timezone functions agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withEngine(async (engine) => {
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '1', '--query', query + ' FORMAT JSONEachRow',
    ], { encoding: 'utf8', env: { ...process.env, TZ: systemTimeZone() ?? 'UTC' }, timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual((await engine.execute(query)).rows[0], JSON.parse(reference.stdout));
  });
});
