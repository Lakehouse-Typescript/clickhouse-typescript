import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { parseBestEffortDateTime } from '../dist/sql/best-effort-date-time.js';

test('yearless timestamps use the most recent matching day across New Year', (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2027, 0, 1, 12));
  const parse = (input) => parseBestEffortDateTime(input, undefined, false, 'UTC');
  assert.equal(parse('Dec 31 23:59:59'), Date.UTC(2026, 11, 31, 23, 59, 59) / 1000);
  assert.equal(parse('Jan 1 00:00:00'), Date.UTC(2027, 0, 1) / 1000);
});

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-best-effort-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const expressions = [
  "parseDateTimeBestEffort('2024-02-29T12:34:56.123+05:30','UTC')",
  "parseDateTime32BestEffort('Mon, 02 Jan 2006 15:04:05 GMT','UTC')",
  "parseDateTimeBestEffortUS('02/03/2024 3:04:05 PM','UTC')",
  "parseDateTimeBestEffort('02/03/2024 3:04:05 PM','UTC')",
  "parseDateTime64BestEffort('1969-12-31 23:59:59.123456789',9,'UTC')",
  "parseDateTime64BestEffort('1700000000123456789',6,'UTC')",
  "parseDateTime64BestEffortUS('02/03/2024 1:02:03.4567',2,'UTC')",
  "parseDateTime64BestEffort('20240229123456')",
  "parseDateTime64BestEffort('2024-03-31 02:30:00.123',3,'Europe/Berlin')",
  "parseDateTime64BestEffort('2024-10-27 02:30:00',0,'Europe/Berlin')",
  "parseDateTimeBestEffort(toFixedString('2024-01-02',16),'UTC')",
  "parseDateTime64BestEffortOrNull('2024-02-30',9,'UTC')",
  "parseDateTimeBestEffortUSOrZero('not a date','UTC')",
  "parseDateTime64BestEffortUSOrZero('9999-01-01',9,'UTC')",
  "parseDateTime64BestEffortOrNull('1677-09-21 00:12:43.999999999',9,'UTC')",
  "parseDateTime64BestEffort('2262-04-11 23:47:16.854775807',9,'UTC')",
];

test('best-effort parsing handles common formats, precision, zones and error modes', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT ' + expressions.map((value, index) => value + ' AS v' + index).join(','));
    assert.deepEqual(Object.values(result.rows[0]), [
      '2024-02-29 07:04:56', '2006-01-02 15:04:05', '2024-02-03 15:04:05', '2024-03-02 15:04:05',
      '1969-12-31 23:59:59.123456789', '2023-11-14 22:13:20.123456', '2024-02-03 01:02:03.45',
      '2024-02-29 12:34:56.000', '2024-03-31 01:30:00.123', '2024-10-27 02:30:00',
      '2024-01-02 00:00:00', null, '1970-01-01 00:00:00', '1970-01-01 00:00:00.000000000',
      null, '2262-04-11 23:47:16.854775807',
    ]);
    assert.equal(result.columnTypes[0], "DateTime('UTC')");
    assert.equal(result.columnTypes[4], "DateTime64(9, 'UTC')");
    assert.equal(result.columnTypes[7], 'DateTime64(3)');
    assert.equal(result.columnTypes[11], "Nullable(DateTime64(9, 'UTC'))");
    await assert.rejects(engine.execute("SELECT parseDateTimeBestEffort('2024-02-30')"));
    await assert.rejects(engine.execute("SELECT parseDateTime64BestEffort('9999-01-01',9,'UTC')"));
    await assert.rejects(engine.execute("SELECT parseDateTime64BestEffort('2024-01-01',10)"));
    await assert.rejects(engine.execute("SELECT parseDateTime64BestEffort('2024-01-01',toUInt16(3))"));
    await assert.rejects(engine.execute("SELECT parseDateTimeBestEffortOrNull('bad','Invalid/Zone')"));
    await assert.rejects(engine.execute("SELECT parseDateTime64BestEffort('2024-01-01',number) FROM numbers(1)"));
  });
});

test('all best-effort variants preserve result types and nullability', async () => {
  await withEngine(async (engine) => {
    const names = [
      'parseDateTimeBestEffort', 'parseDateTimeBestEffortUS', 'parseDateTime32BestEffort',
      'parseDateTime64BestEffort', 'parseDateTime64BestEffortUS',
    ];
    const calls = names.flatMap((name) => ['', 'OrNull', 'OrZero'].map((suffix) =>
      name + suffix + (name.includes('64') ? "(toNullable('2024-01-02'),toUInt8(6),concat('UT','C'))" :
        "(toNullable('2024-01-02'),concat('UT','C'))")));
    const result = await engine.execute('SELECT ' + calls.map((value, index) => value + ' AS v' + index).join(','));
    assert.deepEqual(result.columnTypes, calls.map((_call, index) =>
      index < 9 ? "Nullable(DateTime('UTC'))" : "Nullable(DateTime64(6, 'UTC'))"));
    assert.equal(Object.values(result.rows[0]).filter((value) => value === '2024-01-02 00:00:00.000000').length, 6);
    const nullable = await engine.execute("SELECT parseDateTimeBestEffort(NULL) AS a, parseDateTime64BestEffortOrNull(NULL,3,'UTC') AS b");
    assert.deepEqual(nullable.rows, [{ a: null, b: null }]);
    const options = await engine.execute(
      "SELECT parseDateTime64BestEffort('2024-01-01',CAST(NULL AS Nullable(UInt8)),'UTC') AS a, " +
      "parseDateTimeBestEffort('2024-01-01',CAST(NULL AS Nullable(String))) AS b, " +
      "parseDateTime64BestEffort('2024-01-01',3,CAST(NULL AS Nullable(String))) AS c",
    );
    assert.deepEqual(options.columnTypes, [
      "Nullable(DateTime64(0, 'UTC'))", 'Nullable(DateTime)', 'Nullable(DateTime64(3))',
    ]);
    assert.deepEqual(options.rows, [{ a: null, b: null, c: null }]);
  });
});

test('best-effort dates retain ticks beyond the formatted calendar', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT parseDateTime64BestEffort('9999-12-31 99:99:99.999',3,'UTC') AS v, " +
      "toUnixTimestamp64Milli(parseDateTime64BestEffort('9999-12-31 99:99:99.999',3,'UTC')) AS ticks",
    );
    assert.deepEqual(result.rows, [{ v: '9999-12-31 23:59:59.999', ticks: 253402576839999n }]);
  });
});

test('best-effort parsing matches ClickHouse on a range of inputs', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, () => {
  const dates = [
    '2024-01-02', '2024/1/2', '2024.01.02', '20240102', '202401', '2024', '02/03/2024',
    '13/02/2024', '31.12.99', '2-Jan-2024', 'January 2, 2024', 'Mon, 02 Jan 2006',
    '1969-12-31', '1900-01-01', '2262-04-11', '9999-12-31', '2024-02-30', '0000-01-01',
    '1700000000', '1700000000123', '1700000000123456', '1700000000123456789', '', 'bad',
  ];
  const tails = ['', ' 12:34:56', 'T12:34:56.123456789Z', ' 1:2:3 PM', ' 99:99:99', '+05:30', ' GMT', '!'];
  const inputs = [...new Set(dates.flatMap((date) => tails.map((tail) => date + tail))),
    '1677-09-21 00:12:43.999999999', '2262-04-11 23:47:16.854775807', '2262-04-11 23:47:16.854775808'];
  for (const zone of ['UTC', 'Europe/Berlin', 'America/New_York']) {
    for (const precision of [0, 3, 9]) {
      for (let start = 0; start < inputs.length; start += 150) {
        const batch = inputs.slice(start, start + 150);
        const literals = batch.map((input) => "unhex('" + Buffer.from(input).toString('hex') + "')").join(',');
        const sql = "SELECT s, reinterpretAsUInt32(parseDateTimeBestEffortOrNull(s,'" + zone + "')) AS a, " +
          "reinterpretAsUInt32(parseDateTimeBestEffortUSOrNull(s,'" + zone + "')) AS b, " +
          "reinterpretAsInt64(parseDateTime64BestEffortOrNull(s," + precision + ",'" + zone + "')) AS c, " +
          "reinterpretAsInt64(parseDateTime64BestEffortUSOrNull(s," + precision + ",'" + zone + "')) AS d " +
          'FROM (SELECT arrayJoin([' + literals + ']) AS s) FORMAT JSONEachRow';
        const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
          'local', '--max_threads', '2', '--output_format_json_quote_64bit_integers', '1', '--query', sql,
        ], { encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr);
        for (const line of reference.stdout.trim().split('\n')) {
          const row = JSON.parse(line);
          for (const [key, us, scale] of [['a', false, undefined], ['b', true, undefined],
            ['c', false, precision], ['d', true, precision]]) {
            let actual = null;
            try {
              const value = parseBestEffortDateTime(row.s, scale, us, zone);
              actual = typeof value === 'bigint' ? value.toString() : value;
            } catch { /* The reference returns null for invalid input. */ }
            assert.equal(actual, row[key], JSON.stringify({ input: row.s, zone, scale, us }));
          }
        }
      }
    }
  }
});
