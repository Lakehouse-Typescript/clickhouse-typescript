import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-time-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const bucketExpressions = [
  "toStartOfInterval(toDate('2024-05-15'),INTERVAL 3 WEEK)",
  "toStartOfInterval(toDate('2024-05-15'),INTERVAL 2 DAY)",
  "toStartOfInterval(toDateTime('2024-05-15 14:37:42','Europe/Berlin'),INTERVAL 2 HOUR)",
  "toStartOfInterval(toDateTime('2024-06-15 14:37:42','Asia/Kathmandu'),INTERVAL 7 SECOND)",
  "toStartOfInterval(toDateTime64('2024-10-06 02:45:42.123',3,'Australia/Lord_Howe'),INTERVAL 1 HOUR)",
  "toStartOfInterval(toDateTime64('2024-05-15 14:37:42.123456789',9,'Europe/Berlin'),INTERVAL 2 DAY," +
    "toDateTime64('2024-01-31 12:34:56.987654321',9,'Europe/Berlin'))",
  "toStartOfInterval(toDateTime64('2024-05-15 14:37:42.123456789',9,'Europe/Berlin'),INTERVAL 2 MONTH," +
    "toDateTime64('2024-01-31 12:34:56.987654321',9,'Europe/Berlin'))",
  ...['MILLISECOND', 'MICROSECOND', 'NANOSECOND'].map((unit) =>
    "toStartOfInterval(toDateTime64('2024-01-01 00:00:00.123456789',9,'UTC'),INTERVAL 5 " + unit + ')'),
  "toStartOfInterval(toDateTime64('2024-01-01 00:00:00.123456789',9,'UTC'),INTERVAL 2 SECOND,'Europe/Berlin')",
  "date_bin(toDateTime('2024-01-01 14:45:00','UTC'),INTERVAL 1 MINUTE,toDateTime('2024-01-01 14:35:30','UTC'))",
];

const timestampExpressions = [
  "toUnixTimestamp(toDate('2024-01-01'),'Asia/Tokyo')",
  "toUnixTimestamp(toDate32('1969-12-31'))",
  "toUnixTimestamp(toDateTime64('1969-12-31 23:59:59.999',3,'UTC'))",
  "toUnixTimestamp('2024-01-01 00:00:00','Asia/Tokyo')",
  ...['Second', 'Milli', 'Micro', 'Nano'].map((unit) =>
    "toUnixTimestamp64" + unit + "(toDateTime64('1969-12-31 23:59:59.999999999',9,'UTC'))"),
  ...['Second', 'Milli', 'Micro', 'Nano'].map((unit) =>
    'fromUnixTimestamp64' + unit + "(toInt64(-1),'UTC')"),
  ...['Millisecond', 'Microsecond', 'Nanosecond'].map((unit) =>
    "to" + unit + "(toDateTime64('1969-12-31 23:59:59.999999999',9,'UTC'))"),
  ...['Millisecond', 'Microsecond', 'Nanosecond'].map((unit) =>
    "toStartOf" + unit + "(toDateTime64('1969-12-31 23:59:59.999999999',9,'UTC'))"),
  "toStartOfMillisecond(toDateTime64('2024-01-01 00:00:00.12',2,'UTC'),'Europe/Berlin')",
];

const weekExpressions = [
  ...Array.from({ length: 10 }, (_, mode) => "toWeek(toDate32('2016-01-01')," + mode + ')'),
  ...Array.from({ length: 10 }, (_, mode) => "toYearWeek(toDate32('2016-01-01')," + mode + ')'),
  "toISOWeek(toDate32('2021-01-01'))",
  "toISOYear(toDate32('2021-01-01'))",
  "toStartOfISOYear(toDate32('2021-01-01'))",
  "toISOWeek(toDateTime('2019-12-30 00:30:00','UTC'),'America/New_York')",
  "toISOYear(toDateTime('2019-12-30 00:30:00','UTC'),'America/New_York')",
  "toStartOfISOYear(toDateTime('2019-12-30 00:30:00','UTC'),'America/New_York')",
  "toWeek('2024-01-01T00:30:00Z',3,'America/New_York')",
  "yearweek('2024-01-01',3)", "week('2024-01-01')",
  "WEEK_OF_YEAR(toDate('2021-01-01'))", "YEAR_OF_WEEK(toDate('2021-01-01'))",
  "toISOYear(toDate32('0000-01-01'))", "toYearWeek(toDate32('0000-01-01'),3)",
  "toStartOfISOYear(toDate32('2299-12-31'))",
];

const periodExpressions = [
  "toLastDayOfMonth(toDate('2024-02-29'))",
  "toLastDayOfWeek(toDate('2024-03-03'))",
  "toLastDayOfWeek(toDate('2024-03-03'),1)",
  "toLastDayOfMonth(toDate32('1900-01-01'))",
  "toLastDayOfWeek(toDate32('1969-12-31'))",
  "toLastDayOfMonth(toDateTime('2024-03-01 00:30:00','UTC'),'America/New_York')",
  ...['Year', 'Quarter', 'Month', 'Week', 'Day', 'Hour', 'Minute', 'Second'].map((unit) =>
    'toRelative' + unit + "Num(toDate('2024-03-03'),'UTC')"),
  "toRelativeMinuteNum(toDate('1970-01-01'),'Europe/Berlin')",
  "toRelativeSecondNum(toDate('1970-01-01'),'Europe/Berlin')",
  "toRelativeMinuteNum(toDate32('1970-01-01'),'Europe/Berlin')",
  "toRelativeSecondNum(toDate32('1970-01-01'),'Europe/Berlin')",
  "toRelativeHourNum(toDateTime64('1969-12-31 23:59:59.999',3,'UTC'),'UTC')",
  "toRelativeMonthNum(toDate32('9999-12-31'))",
  "toRelativeDayNum(toDate32('2299-12-31'))",
  "toRelativeDayNum(toDateTime64('9999-12-31 12:34:56',3,'UTC'),'Pacific/Apia')",
  "toHour(toDateTime64('9999-12-31 12:34:56',3,'UTC'),'Pacific/Apia')",
];

const formatExpressions = [
  "formatDateTime(toDateTime('2018-01-02 22:33:44','UTC')," +
    "'%a|%b|%c|%C|%d|%D|%e|%f|%F|%g|%G|%h|%H|%i|%I|%j|%k|%l|%m|%M|%n|%p|%Q|%r|%R|%s|%S|%t|%T|%u|%V|%w|%W|%y|%Y|%z|%%','UTC')",
  "formatDateTime(toDate('2024-01-02'),concat('%F',' %T'),'America/New_York')",
  "DATE_FORMAT(toDate32('0000-01-01'),'%Y %G %V %j %a')",
  "formatDateTime(toDateTime64('1969-12-31 23:59:59.999999999',9,'UTC'),'%F %T.%f %z','Asia/Kathmandu')",
  "formatDateTime(toDateTime64('2024-10-27 00:30:00.123456789',9,'UTC'),'%F %T.%f %z','Europe/Berlin')",
  "formatDateTime(toDateTime64('2024-10-27 01:30:00.123456789',9,'UTC'),'%F %T.%f %z','Europe/Berlin')",
  "formatDateTime(toDateTime64('9999-12-31 12:34:56.789',3,'UTC'),'%F %T.%f %z','Pacific/Apia')",
  "formatDateTime(toDateTime64('1900-01-01 12:00:00',3,'UTC'),'%F %T %z','Africa/Monrovia')",
  "formatDateTime(toNullable(toDate('2024-01-02')),'%F')",
  "formatDateTime(toDateTime('2024-01-02 00:00:00','UTC'),'',concat('UT','C'))",
  "formatDateTime(toDate32('2299-12-31'),'%F %j')",
  "toString(toDayOfYear(toDate32('2299-12-31')))",
];

const parseExpressions = [
  "parseDateTime('2024-01-02 03:04:05','%F %T','UTC')",
  "parseDateTime64('2024-01-02 03:04:05.123','%F %T.%f','UTC')",
  "parseDateTime64('2024-01-02T03:04:05.1+0530','%FT%T.%f%z','UTC')",
  "parseDateTime64('2020-W53-7','%G-W%V-%u','UTC')",
  "parseDateTime64('2024-060','%Y-%j','UTC')",
  "parseDateTime64('January 02 2024 11:05 PM','%M %d %Y %r','UTC')",
  "parseDateTime64('01/02/70','%D','UTC')",
  "parseDateTime64('1969-12-31 23:59:59.999999','%F %T.%f','UTC')",
  "parseDateTimeOrNull('2024-02-30','%F','UTC')",
  "parseDateTime64OrNull('2024-01-02 extra','%F','UTC')",
  "parseDateTimeOrZero('bad','%F','UTC')",
  "parseDateTime64OrZero('bad','%F','UTC')",
  "TO_UNIXTIME('2024-01-02','%F','UTC')",
  "str_to_date('bad','%F','UTC')",
  "parseDateTime('2024-01-02 03:04:05',concat('%F',' %T'),'UTC')",
  "parseDateTime64('2024-01-02 03:04:05.123')",
  "parseDateTime('2024-01-02 03:04:05')",
];

const parseZoneExpressions = [
  "parseDateTime64('2024-03-31 02:30:00','%F %T','Europe/Berlin')",
  "parseDateTime64('2024-10-27 02:30:00','%F %T','Europe/Berlin')",
  "parseDateTime64('2024-03-10 02:30:00','%F %T','America/New_York')",
  "parseDateTime64('2024-10-06 02:15:00','%F %T','Australia/Lord_Howe')",
  "parseDateTime64('0000-01-01','%F','Europe/Berlin')",
  "parseDateTime64('9999-12-31 23:59:59.999999','%F %T.%f','America/New_York')",
  "parseDateTime64('1972-01-07 01:30:00','%F %T','Africa/Monrovia')",
];

// text, zone, formatted parser, embedded Joda zone, ordinary conversion
const transitions = [
  ['2024-03-10 02:30:00', 'America/New_York', 1710055800, 1710052200, 1710052200],
  ['2024-03-10 03:30:00', 'America/New_York', 1710059400, 1710055800, 1710055800],
  ['2024-03-31 02:30:00', 'Europe/Berlin', 1711845000, 1711848600, 1711845000],
  ['2024-10-27 02:30:00', 'Europe/Berlin', 1729992600, 1729992600, 1729989000],
];
const transitionQueries = transitions.map(([text, zone]) => `SELECT
  toUnixTimestamp(parseDateTime('${text}', '%F %T', '${zone}')) AS formatted,
  toUnixTimestamp(parseDateTimeInJodaSyntax('${text}', 'yyyy-MM-dd HH:mm:ss', '${zone}')) AS joda,
  toUnixTimestamp(parseDateTimeInJodaSyntax('${text} ${zone}', 'yyyy-MM-dd HH:mm:ss z', 'UTC')) AS embedded,
  toUnixTimestamp(toDateTime('${text}', '${zone}')) AS direct`);
const explicitOffsets = `SELECT
  toUnixTimestamp(parseDateTime('2024-10-27 02:30:00 +0200', '%F %T %z', 'Europe/Berlin')) AS a,
  toUnixTimestamp(parseDateTimeInJodaSyntax('2024-10-27 02:30:00 +0200', 'yyyy-MM-dd HH:mm:ss Z', 'Europe/Berlin')) AS b,
  parseDateTimeInJodaSyntax('2024-09-10 03:30:00 PM America/New_York', 'yyyy-MM-dd hh:mm:ss a z', 'UTC') AS pm,
  parseDateTimeInJodaSyntaxOrNull('1970-01-01 00:00:00 Europe/Berlin', 'yyyy-MM-dd HH:mm:ss z', 'UTC') AS early`;

const historicalFormatExpression =
  "formatDateTime(toDateTime64('1972-01-07 01:30:00',6,'UTC'),'%F %T %z','Africa/Monrovia')";

const timezoneDataExpressions = [
  "formatDateTime(toDateTime64('1900-01-03 01:30:00',6,'UTC'),'%F %T %z','Africa/Accra')",
  "formatDateTime(toDateTime64('1918-03-31 12:30:00',6,'UTC'),'%F %T %z','Europe/Amsterdam')",
  "formatDateTime(toDateTime64('2050-07-01 12:30:00',6,'UTC'),'%F %T %z','Africa/Casablanca')",
  "formatDateTime(toDateTime64('3000-07-01 12:30:00',6,'UTC'),'%F %T %z','America/New_York')",
  "formatDateTime(toDateTime64('9999-07-01 12:30:00',6,'UTC'),'%F %T %z','Europe/Berlin')",
  "toUnixTimestamp64Micro(parseDateTime64('1900-01-03 01:30:00','%F %T','Africa/Accra'))",
  "toUnixTimestamp64Micro(parseDateTime64('1918-03-31 12:30:00','%F %T','Europe/Amsterdam'))",
];

const dateTimeConversionExpressions = [
  ...[
    ['2024-03-31 02:30:00', 'Europe/Berlin'],
    ['2024-10-06 02:15:00', 'Australia/Lord_Howe'],
    ['2011-12-30 12:00:00', 'Pacific/Apia'],
    ['2018-11-04 00:30:00', 'America/Sao_Paulo'],
    ['2024-03-10 02:30:00', 'America/New_York'],
    ['2024-10-27 02:30:00', 'Europe/Berlin'],
    ['2024-04-07 01:45:00', 'Australia/Lord_Howe'],
  ].map(([date, zone]) => "toUnixTimestamp64Second(toDateTime64('" + date + "',0,'" + zone + "'))"),
  "toDateTime('0000-01-01 12:30:00','UTC')",
  "toDateTime64('0000-12-31 12:30:00',3,'Pacific/Kiritimati')",
  "CAST('0000-01-01' AS DateTime64(3,'UTC'))",
  "toDateTime64('2024-00-00',3,'UTC')",
  "toDateTime64('0000-00-00 12:30:00',3,'UTC')",
  "toDateTime64(toDate32('0000-01-01'),3,'UTC')",
  "parseDateTime64('0000-01-01','%F','UTC')",
];

const calendarLookupExpressions = [
  ['1919-11-24 00:10:00', 'Africa/Accra'],
  ['1919-11-24 12:00:00', 'Africa/Accra'],
  ['1920-01-01 00:03:38', 'Africa/Tripoli'],
  ['1920-05-01 00:08:24', 'America/Argentina/Buenos_Aires'],
  ['2400-10-29 02:30:00', 'Europe/Berlin'],
  ['2300-10-28 02:30:00', 'Europe/Berlin'],
].map(([date, zone]) => "toUnixTimestamp64Second(toDateTime64('" + date + "',0,'" + zone + "'))");

const dateTimeBoundaryExpressions = [
  "toUnixTimestamp(toDateTime('1969-12-31 23:59:59','UTC'))",
  "toUnixTimestamp(toDateTime('2106-02-08 00:00:00','UTC'))",
  "toUnixTimestamp(toDateTime(-1,'UTC'))",
  "toUnixTimestamp(toDateTime(4294967296,'UTC'))",
  "toUnixTimestamp(toDateTime(toDate32('1969-12-31'),'UTC'))",
  "toUnixTimestamp(CAST(toDate32('1969-12-31') AS DateTime('UTC')))",
  "toUnixTimestamp(toDateTime(toDateTime64('1969-12-31 23:59:59.999',3,'UTC'),'UTC'))",
  "toUnixTimestamp(toDateTime(toDate('1970-01-01'),'Asia/Tokyo'))",
  "toUnixTimestamp64Second(toDateTime64(toDate32('1970-01-01'),3,'Asia/Tokyo'))",
  "toUnixTimestamp64Micro(toDateTime64('1700000000123',6,'UTC'))",
  "toUnixTimestamp64Nano(toDateTime64('1700000000123456789',9,'UTC'))",
  "toUnixTimestamp64Milli(CAST('1700000000123' AS DateTime64(3,'UTC')))",
  "toUnixTimestamp(toDateTime('1700000000123','UTC'))",
  "toUnixTimestamp(toDateTime(toDate('2018-11-04'),'America/Sao_Paulo'))",
  "toUnixTimestamp(toDateTime(toDate32('2018-11-04'),'America/Sao_Paulo'))",
  "toUnixTimestamp64Second(toDateTime64(toDate('2018-11-04'),0,'America/Sao_Paulo'))",
  "toUnixTimestamp64Second(toDateTime64(toDate32('2018-11-04'),0,'America/Sao_Paulo'))",
  "toUnixTimestamp64Nano(toDateTime64(toDate32('0000-01-01'),9,'UTC'))",
  "toUnixTimestamp64Nano(toDateTime64(toDate32('9999-12-31'),9,'UTC'))",
  "toUnixTimestamp64Milli(toDateTime64(toDate32('0000-01-01'),3,'Asia/Tokyo'))",
  "toUnixTimestamp64Milli(CAST(toDate32('0000-01-01') AS DateTime64(3,'Asia/Tokyo')))",
  "toUnixTimestamp64Milli(toDateTime64(1700000000,3,'UTC'))",
  "toUnixTimestamp64Milli(toDateTime64(-1,3,'UTC'))",
];

test('DateTime64 interval arithmetic preserves ticks and precision', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toDateTime64('2024-01-01 00:00:00.123456789',9,'UTC') + toIntervalHour(1) AS h, " +
      "toDateTime64('2024-01-01 00:00:00.123',3,'UTC') - toIntervalMinute(1) AS m, " +
      "toDateTime64('1969-12-31 23:59:59.123',3,'UTC') + toIntervalSecond(1) AS s",
    );
    assert.deepEqual(result.columnTypes, ["DateTime64(9, 'UTC')", "DateTime64(3, 'UTC')", "DateTime64(3, 'UTC')"]);
    assert.deepEqual(result.rows, [{
      h: '2024-01-01 01:00:00.123456789',
      m: '2023-12-31 23:59:00.123',
      s: '1970-01-01 00:00:00.123',
    }]);
  });
});

test('DateTime64 hour intervals follow elapsed time across daylight saving changes', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toDateTime64('2024-03-31 01:30:00.456',3,'Europe/Berlin') + toIntervalHour(1) AS v",
    );
    assert.deepEqual(result.rows, [{ v: '2024-03-31 03:30:00.456' }]);
  });
});

test('calendar components and date buckets follow week modes and leap years', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toDayOfWeek(toDate('2024-03-03'),0) AS a, toDayOfWeek(toDate('2024-03-03'),1) AS b, " +
      "toDayOfWeek(toDate('2024-03-03'),2) AS c, toDayOfWeek(toDate('2024-03-03'),3) AS d, " +
      "toDayOfYear(toDate('2024-02-29')) AS ordinal, toDaysInMonth(toDate('2024-02-29')) AS days, " +
      "toYYYYMMDD(toDate('2024-02-29')) AS compact, toQuarter(toDate('2024-04-01')) AS quarter, " +
      "toStartOfWeek(toDate('2024-03-03')) AS sunday, toMonday(toDate('2024-03-03')) AS monday, " +
      "toStartOfMonth(toDate('2024-02-29')) AS month, toStartOfQuarter(toDate('2024-05-15')) AS q, " +
      "toStartOfYear(toDate32('1960-12-31')) AS min_date",
    );
    assert.deepEqual(result.columnTypes, [
      'UInt8', 'UInt8', 'UInt8', 'UInt8', 'UInt16', 'UInt8', 'UInt32', 'UInt8',
      'Date', 'Date', 'Date', 'Date', 'Date',
    ]);
    assert.deepEqual(result.rows, [{
      a: 7, b: 6, c: 0, d: 1, ordinal: 60, days: 29, compact: 20240229, quarter: 2,
      sunday: '2024-03-03', monday: '2024-02-26', month: '2024-02-01', q: '2024-04-01', min_date: '1970-01-01',
    }]);
  });
});

test('time buckets use the requested zone and retain nullable types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toStartOfMonth(toDateTime('2024-03-01 00:30:00','UTC'),'America/New_York') AS month, " +
      "toDayOfWeek(toDateTime('2024-03-04 00:30:00','UTC'),0,'America/New_York') AS weekday, " +
      "toStartOfTenMinutes(toDateTime64('2024-03-31 00:10:00.123',3,'UTC'),'Asia/Kathmandu') AS ten, " +
      "toStartOfHour(toDateTime64('2024-10-27 01:30:00.123',3,'UTC'),'Europe/Berlin') AS hour, " +
      "toStartOfSecond(toNullable(toDateTime64('2024-01-01 00:00:00.123',3,'UTC'))) AS second, " +
      "toDayOfYear(CAST(NULL AS Nullable(Date))) AS missing",
    );
    assert.deepEqual(result.columnTypes, [
      'Date', 'UInt8', "DateTime('Asia/Kathmandu')", "DateTime('Europe/Berlin')",
      "Nullable(DateTime64(3, 'UTC'))", 'Nullable(UInt16)',
    ]);
    assert.deepEqual(result.rows, [{
      month: '2024-02-01', weekday: 7, ten: '2024-03-31 05:55:00', hour: '2024-10-27 02:00:00',
      second: '2024-01-01 00:00:00.000', missing: null,
    }]);
  });
});

test('dateDiff counts boundaries across calendars and daylight saving changes', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT dateDiff('week',toDate('2024-03-03'),toDate('2024-03-04')) AS week, " +
      "dateDiff('month',toDate('2024-01-31'),toDate('2024-02-01')) AS month, " +
      "dateDiff('quarter',toDate('2024-04-01'),toDate('2024-03-31')) AS quarter, " +
      "dateDiff('hour',toDateTime('2024-03-31 01:30:00','Europe/Berlin')," +
      "toDateTime('2024-03-31 03:30:00','Europe/Berlin')) AS hour, " +
      "dateDiff('day',toDateTime('2024-01-01 23:30:00','UTC')," +
      "toDateTime('2024-01-02 00:30:00','UTC'),'America/New_York') AS day, " +
      "dateDiff('millisecond',toDateTime64('1969-12-31 23:59:59.999999999',9,'UTC')," +
      "toDateTime64('1970-01-01 00:00:00.000000001',9,'UTC')) AS ms, " +
      "dateDiff('nanosecond',toDateTime64('1969-12-31 23:59:59.999999999',9,'UTC')," +
      "toDateTime64('1970-01-01 00:00:00.000000001',9,'UTC')) AS ns",
    );
    assert.deepEqual(result.rows, [{ week: 1n, month: 1n, quarter: -1n, hour: 1n, day: 0n, ms: 0n, ns: 2n }]);
    assert.deepEqual(result.columnTypes, Array(7).fill('Int64'));
    await assert.rejects(engine.execute("SELECT dateDiff('fortnight',today(),today())"));
    await assert.rejects(engine.execute("SELECT toStartOfHour(toDate('2024-01-01'))"));
    await assert.rejects(engine.execute("SELECT toDayOfWeek(today(),number) FROM numbers(1)"));
  });
});

test('calendar arithmetic preserves date types, clips months, and accepts column offsets', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT addMonths(toDate('2024-01-31'),1) AS month, " +
      "addYears(toDate32('2024-02-29'),1) AS year, " +
      "subtractDays(toDate('1970-01-01'),1) AS wrapped, " +
      "addHours(toDateTime64('2024-03-31 01:30:00.123456789',9,'Europe/Berlin'),1) AS hour, " +
      "addDays(toDateTime('2024-03-30 02:30:00','Europe/Berlin'),1) AS day, " +
      "addDays(toNullable(toDate('2024-01-01')),CAST(NULL AS Nullable(Int32))) AS missing",
    );
    assert.deepEqual(result.columnTypes, [
      'Date', 'Date32', 'Date', "DateTime64(9, 'Europe/Berlin')", "DateTime('Europe/Berlin')", 'Nullable(Date)',
    ]);
    assert.deepEqual(result.rows, [{
      month: '2024-02-29', year: '2025-02-28', wrapped: '2149-06-06',
      hour: '2024-03-31 03:30:00.123456789', day: '2024-03-31 01:30:00', missing: null,
    }]);
    const dynamic = await engine.execute("SELECT addDays(toDate('2024-01-31'),number) AS d FROM numbers(3)");
    assert.deepEqual(dynamic.rows, [{ d: '2024-01-31' }, { d: '2024-02-01' }, { d: '2024-02-02' }]);
  });
});

test('signed and subsecond interval expressions retain their result types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toDate('2024-01-02') + INTERVAL -1 DAY AS previous, " +
      "toDate('2024-01-31') + toIntervalMonth(1) AS month, " +
      "toDate('2024-01-01') + INTERVAL 1 HOUR AS hour, " +
      "toDateTime64('2024-01-01 00:00:00.123',3,'UTC') + INTERVAL 1 NANOSECOND AS nano, " +
      "toDateTime('2024-01-01 00:00:00','UTC') + toInterval(2,'millisecond') AS milli, " +
      "subtractMicroseconds(toDateTime64('2024-01-01 00:00:00.123',3,'UTC'),1) AS micro",
    );
    assert.deepEqual(result.columnTypes, [
      'Date', 'Date', 'DateTime', "DateTime64(9, 'UTC')", "DateTime64(3, 'UTC')", "DateTime64(6, 'UTC')",
    ]);
    assert.deepEqual(result.rows, [{
      previous: '2024-01-01', month: '2024-02-29', hour: '2024-01-01 01:00:00',
      nano: '2024-01-01 00:00:00.123000001', milli: '2024-01-01 00:00:00.002',
      micro: '2024-01-01 00:00:00.122999',
    }]);
    await assert.rejects(engine.execute("SELECT toDate('2024-01-01') + INTERVAL 1 NANOSECOND"));
  });
});

test('interval buckets support origins, time zones, and subsecond boundaries', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + bucketExpressions.map((expression, index) =>
      expression + ' AS v' + index).join(','));
    assert.deepEqual(Object.values(result.rows[0]), [
      '2024-05-06', '2024-05-15 00:00:00', '2024-05-15 14:00:00', '2024-06-15 14:37:41',
      '2024-10-06 02:30:00', '2024-05-14 12:34:56.987654321', '2024-03-31 12:34:56.987654321',
      '2024-01-01 00:00:00.120', '2024-01-01 00:00:00.123455', '2024-01-01 00:00:00.123456785',
      '2024-01-01 01:00:00', '2024-01-01 14:44:30',
    ]);
    await assert.rejects(engine.execute("SELECT toStartOfInterval(now(),INTERVAL 0 SECOND)"));
    await assert.rejects(engine.execute("SELECT toStartOfInterval(now(),INTERVAL -1 SECOND)"));
    await assert.rejects(engine.execute("SELECT toStartOfInterval(toDate('2024-01-01'),INTERVAL 1 DAY,toDate('2024-01-02'))"));
    await assert.rejects(engine.execute("SELECT toStartOfInterval(now(),toIntervalDay(number)) FROM numbers(1)"));
    await assert.rejects(engine.execute("SELECT toStartOfInterval(toDateTime64('2024-01-01',3),INTERVAL 1 DAY,toDateTime64('2023-01-01',6))"));
  });
});

test('Unix timestamps and subsecond components preserve signed precision', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + timestampExpressions.map((expression, index) =>
      expression + ' AS v' + index).join(','));
    assert.deepEqual(Object.values(result.rows[0]), [
      1704067200, 4294880896, 0, 1704034800, 0n, 0n, 0n, -1n,
      '1969-12-31 23:59:59', '1969-12-31 23:59:59.999', '1969-12-31 23:59:59.999999',
      '1969-12-31 23:59:59.999999999', 999, 999999, 999999999,
      '1969-12-31 23:59:59.999000000', '1969-12-31 23:59:59.999999000',
      '1969-12-31 23:59:59.999999999', '2024-01-01 01:00:00.120',
    ]);
    await assert.rejects(engine.execute("SELECT toUnixTimestamp(toDateTime64('1969-12-31 23:59:58',0,'UTC'))"));
    await assert.rejects(engine.execute("SELECT toUnixTimestamp64Milli(toDateTime('2024-01-01'))"));
    await assert.rejects(engine.execute("SELECT fromUnixTimestamp64Milli(1.5)"));
  });
});

test('week modes and ISO years handle year boundaries and time zones', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + weekExpressions.map((expression, index) =>
      expression + ' AS v' + index).join(','));
    assert.deepEqual(Object.values(result.rows[0]), [
      0, 0, 52, 53, 0, 0, 52, 52, 1, 1,
      201552, 201553, 201552, 201553, 201552, 201552, 201552, 201552, 201601, 201601,
      53, 2020, '2019-12-30', 52, 2019, '2018-12-31', 52,
      202401, 0, 53, 2020, 0, 0, '2148-12-30',
    ]);
    assert.deepEqual(result.columnTypes.slice(0, 20), [...Array(10).fill('UInt8'), ...Array(10).fill('UInt32')]);
    await assert.rejects(engine.execute("SELECT toWeek(today(),256)"));
    await assert.rejects(engine.execute("SELECT toWeek(today(),toUInt16(3))"));
    await assert.rejects(engine.execute("SELECT toWeek(today(),number) FROM numbers(1)"));
    await assert.rejects(engine.execute("SELECT toStartOfISOYear(today(),'UTC')"));
    await assert.rejects(engine.execute("SELECT toISOWeek('2024-01-01')"));
  });
});

test('period ends and relative numbers follow calendar and epoch boundaries', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + periodExpressions.map((expression, index) =>
      expression + ' AS v' + index).join(','));
    assert.deepEqual(Object.values(result.rows[0]), [
      '2024-02-29', '2024-03-09', '2024-03-03', '1970-01-01', '1970-01-03', '2024-02-29',
      2024, 8096, 24291, 2826, 19785, 474840, 28490400, 1709424000,
      4294967236, 82800, 0, 0, 23, 54464, 65535, 65535, 23,
    ]);
    await assert.rejects(engine.execute("SELECT toLastDayOfMonth(today(),'UTC')"));
    await assert.rejects(engine.execute("SELECT toLastDayOfWeek(today(),0,'UTC')"));
  });
});

test('date formatting supports MySQL fields, offsets, and fractional seconds', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + formatExpressions.map((expression, index) =>
      expression + ' AS v' + index).join(','));
    assert.deepEqual(Object.values(result.rows[0]), [
      'Tue|Jan|01|20|02|01/02/18|2|000000|2018-01-02|18|2018|10|22|33|10|002|22|10|01|January|\n|PM|1|10:33 PM|22:33|44|44|\t|22:33:44|2|01|2|Tuesday|18|2018|+0000|%',
      '2024-01-02 00:00:00', '0000 0000 52 001 Sat', '1970-01-01 05:29:59.999999 +0530',
      '2024-10-27 02:30:00.123456 +0200', '2024-10-27 02:30:00.123456 +0100',
      '9999-12-31 23:59:59.789000 +1300', '1900-01-01 11:16:52 -0043', '2024-01-02', '',
      '2299-12-31 364', '364',
    ]);
    assert.equal(result.columnTypes[8], 'Nullable(String)');
    await assert.rejects(engine.execute("SELECT formatDateTime(today(),'%z')"));
    await assert.rejects(engine.execute("SELECT formatDateTime(now(),'invalid %q')"));
    await assert.rejects(engine.execute("SELECT formatDateTime(now(),'trailing %')"));
    await assert.rejects(engine.execute("SELECT formatDateTime(now(),toString(number)) FROM numbers(1)"));
  });
});

test('date parsing supports MySQL fields, offsets, and error modes', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + parseExpressions.map((expression, index) =>
      expression + ' AS v' + index).join(','));
    assert.deepEqual(Object.values(result.rows[0]), [
      '2024-01-02 03:04:05', '2024-01-02 03:04:05.123000', '2024-01-01 21:34:05.100000',
      '2021-01-03 00:00:00.000000', '2024-02-29 00:00:00.000000', '2024-01-02 23:05:00.000000',
      '2070-01-02 00:00:00.000000', '1969-12-31 23:59:59.999999', null, null,
      '1970-01-01 00:00:00', '1970-01-01 00:00:00.000000', '2024-01-02 00:00:00', null,
      '2024-01-02 03:04:05', '2024-01-02 03:04:05.123000', '2024-01-02 03:04:05',
    ]);
    assert.equal(result.columnTypes[0], "DateTime('UTC')");
    assert.equal(result.columnTypes[1], "DateTime64(6, 'UTC')");
    assert.equal(result.columnTypes[8], "Nullable(DateTime('UTC'))");
    assert.equal(result.columnTypes[9], "Nullable(DateTime64(6, 'UTC'))");
    await assert.rejects(engine.execute("SELECT parseDateTime('2024-02-30','%F','UTC')"));
    await assert.rejects(engine.execute("SELECT parseDateTimeOrNull('bad','%Q','UTC')"));
    await assert.rejects(engine.execute("SELECT parseDateTimeOrNull('bad','%q','UTC')"));
    await assert.rejects(engine.execute("SELECT parseDateTime('2024',number) FROM numbers(1)"));
    await assert.rejects(engine.execute("SELECT parseDateTimeOrNull('bad','%F','Invalid/Zone')"));
  });
});

test('date parsing preserves reference timezone offsets at transitions and calendar limits', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + parseZoneExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toUnixTimestamp64Micro(' + expression + ') AS u' + index]).join(','));
    assert.deepEqual(result.rows[0], {
      v0: '2024-03-31 01:30:00.000000', u0: 1711845000000000n,
      v1: '2024-10-27 02:30:00.000000', u1: 1729992600000000n,
      v2: '2024-03-10 03:30:00.000000', u2: 1710055800000000n,
      v3: '2024-10-06 01:45:00.000000', u3: 1728141300000000n,
      v4: '0000-01-01 00:00:00.000000', u4: -62167222408000000n,
      v5: '9999-12-31 23:59:59.999999', u5: 253402318799999999n,
      v6: '1972-01-07 01:30:00.000000', u6: 63596670000000n,
    });
    const formatted = await engine.execute('SELECT ' + historicalFormatExpression + ' AS v');
    assert.deepEqual(formatted.rows, [{ v: '1972-01-07 01:15:30 -0014' }]);
  });
});

test('formatted dates, embedded Joda zones and ordinary conversions resolve clock changes separately', async () => {
  await withEngine(async (engine) => {
    for (const [index, sql] of transitionQueries.entries()) {
      const [, , formatted, embedded, direct] = transitions[index];
      assert.deepEqual((await engine.execute(sql)).rows, [{ formatted, joda: formatted, embedded, direct }], sql);
    }
    const explicit = await engine.execute(explicitOffsets);
    assert.deepEqual(explicit.rows, [{ a: 1729989000, b: 1729989000, pm: '2024-09-11 07:30:00', early: null }]);
  });
});

test('timezone data covers historical offsets and future calendar cycles', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + timezoneDataExpressions.map((expression, index) =>
      expression + ' AS v' + index).join(','));
    assert.deepEqual(Object.values(result.rows[0]), [
      '1900-01-03 01:29:08 -0000', '1918-03-31 12:49:32 +0019',
      '2050-07-01 12:30:00 +0000', '3000-07-01 08:30:00 -0400', '9999-07-01 14:30:00 +0200',
      -2208810548000000n, -1633261772000000n,
    ]);
  });
});

test('date-time conversions resolve skipped times and zero calendar fields', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + dateTimeConversionExpressions.map((expression, index) =>
      expression + ' AS v' + index).join(','));
    const year = new Date().getUTCFullYear();
    assert.deepEqual(Object.values(result.rows[0]).slice(0, 8), [
      1711845000n, 1728141300n, 1325196000n, 1541298600n, 1710052200n, 1729989000n, 1712414700n,
      `${year}-01-01 12:30:00`,
    ]);
    assert.deepEqual(Object.values(result.rows[0]).slice(10), [
      '2024-01-01 00:00:00.000', `${year}-01-01 12:30:00.000`,
      '0000-01-01 00:00:00.000', '0000-01-01 00:00:00.000000',
    ]);
  });
});

test('default timezone conversions use the bundled timezone rules', () => {
  const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { normalizeDateTime64Value } from ${JSON.stringify(moduleUrl)};` +
    "process.stdout.write(String(normalizeDateTime64Value('2024-03-31 02:30:00',0)));"], {
    encoding: 'utf8', env: { ...process.env, TZ: 'Europe/Berlin' },
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '1711845000');
});

test('calendar lookups retain historical offset precision and future overlaps', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + calendarLookupExpressions.map((expression, index) =>
      expression + ' AS v' + index).join(','));
    assert.deepEqual(Object.values(result.rows[0]), [
      -1581206700n, -1581164100n, -1577926146n, -1567453788n, 13595563800n, 10439717400n,
    ]);
  });
});

test('date-time conversions preserve timestamp limits and source types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + dateTimeBoundaryExpressions.map((expression, index) =>
      expression + ' AS v' + index).join(','));
    assert.deepEqual(Object.values(result.rows[0]), [
      0, 4294967295, 0, 4294967295, 4294880896, 4294880896, 4294967295, 54000,
      -32400n, 1700000000123000n, 1700000000123456789n, 1700000000123n, 1700000000,
      1541300400, 1541300400, 1541300400n, 1541300400n,
      -9223372036854775808n, 9223372036854775807n, -62167219200000n, -62167219200000n,
      1700000000000n, -1000n,
    ]);
  });
});

test('calendar functions match ClickHouse values and types', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withEngine(async (engine) => {
    const common = [
      'toDayOfWeek', 'toDayOfYear', 'toQuarter', 'toYYYYMMDD', 'toDaysInMonth',
      'toStartOfYear', 'toStartOfQuarter', 'toStartOfMonth', 'toStartOfWeek', 'toMonday', 'toStartOfDay',
    ];
    const times = ['toHour', 'toMinute', 'toSecond', 'toStartOfHour', 'toStartOfMinute',
      'toStartOfFiveMinutes', 'toStartOfTenMinutes', 'toStartOfFifteenMinutes'];
    const inputs = [
      "toDate('2024-02-29')", "toDate32('1969-12-31')", "toDate32('2150-04-01')",
      "toDateTime('2024-03-31 03:45:59','Europe/Berlin')",
      "toDateTime64('2024-10-27 02:45:59.123',3,'Europe/Berlin')",
      "toDateTime64('1960-01-01 12:34:56.123',3,'UTC')",
      "toNullable(toDateTime64('2024-02-29 13:45:59.123',3,'UTC'))",
    ];
    const queries = inputs.map((input) => {
      const functions = input.startsWith('toDate(') || input.startsWith('toDate32(') ? common : [...common, ...times];
      const expressions = functions.map((fn) => fn + '(' + input + ')');
      if (input.includes('DateTime64')) expressions.push('toStartOfSecond(' + input + ')');
      for (const mode of [0, 1, 2, 3, 4, 255]) {
        expressions.push('toDayOfWeek(' + input + ',' + mode + ')', 'toStartOfWeek(' + input + ',' + mode + ')');
      }
      return 'SELECT ' + expressions.flatMap((expression, index) =>
        [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(',');
    });
    for (const zone of ['UTC', 'Europe/Berlin', 'America/New_York', 'Asia/Kathmandu', 'Australia/Lord_Howe']) {
      const start = "toDateTime64('1969-12-31 23:59:59.999999999',9,'UTC')";
      const end = "toDateTime64('1970-01-01 00:00:00.000000001',9,'UTC')";
      const expression = "dateDiff('millisecond'," + start + ',' + end + ",'" + zone + "')";
      const bucket = "toStartOfTenMinutes(toDateTime64('2024-03-31 00:10:00.000000001',9,'UTC'),'" + zone + "')";
      queries.push('SELECT ' + expression + ' AS d, toTypeName(' + expression + ') AS t, ' + bucket + ' AS bucket');
    }
    for (const input of [
      "toDate('1970-01-01')", "toDate('2024-01-31')", "toDate32('1969-12-31')",
      "toDateTime('2024-03-30 02:30:00','Europe/Berlin')",
      "toDateTime64('2024-10-28 02:30:00.123456789',9,'Europe/Berlin')",
      "'2024-02-29 12:34:56.123456789'",
    ]) {
      const expressions = [];
      for (const unit of ['Seconds', 'Minutes', 'Hours', 'Days', 'Weeks', 'Months', 'Quarters', 'Years']) {
        for (const amount of [-1, 1]) expressions.push('add' + unit + '(' + input + ',' + amount + ')');
      }
      queries.push('SELECT ' + expressions.flatMap((expression, index) =>
        [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    }
    const intervalExpressions = [
      "toDate('2024-01-31') + INTERVAL -1 MONTH",
      "toDate32('1969-12-31') + INTERVAL 1 HOUR",
      "toDateTime('2024-03-30 02:30:00','Europe/Berlin') + toIntervalDay(1)",
      "toDateTime64('2024-01-01 00:00:00.123456789',9,'UTC') - INTERVAL 2 NANOSECOND",
      "toDateTime64('2024-01-01 00:00:00',0,'UTC') + toInterval(1500,'millisecond')",
      "addMicroseconds(toDateTime64('2024-01-01 00:00:00.123',3,'UTC'),1)",
    ];
    queries.push('SELECT ' + intervalExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    queries.push('SELECT ' + bucketExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    queries.push('SELECT ' + timestampExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    queries.push('SELECT ' + weekExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    queries.push('SELECT ' + periodExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    queries.push('SELECT ' + formatExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    queries.push('SELECT ' + parseExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    queries.push('SELECT ' + parseZoneExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toUnixTimestamp64Micro(' + expression + ') AS u' + index]).join(','));
    queries.push(...transitionQueries, explicitOffsets);
    queries.push('SELECT ' + historicalFormatExpression + ' AS v');
    queries.push('SELECT ' + timezoneDataExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    queries.push('SELECT ' + dateTimeConversionExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    queries.push('SELECT ' + calendarLookupExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    queries.push('SELECT ' + dateTimeBoundaryExpressions.flatMap((expression, index) =>
      [expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index]).join(','));
    for (const sql of queries) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '2', '--output_format_json_quote_64bit_integers', '1',
        '--query', sql + ' FORMAT JSONEachRow',
      ], { encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const actual = JSON.parse(JSON.stringify((await engine.execute(sql)).rows[0],
        (_key, value) => typeof value === 'bigint' ? value.toString() : value));
      assert.deepEqual(actual, JSON.parse(reference.stdout), sql);
    }
  });
});
