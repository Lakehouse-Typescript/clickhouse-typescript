import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-readable-'));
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

function native(sql, check = true) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--query', sql], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  if (check) assert.equal(result.status, 0, result.stderr.toString());
  return result;
}

test('readable sizes and durations retain their units', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT formatReadableSize(1536) AS size,formatReadableDecimalSize(1500) AS decimal_size," +
      "formatReadableQuantity(1200000,3) AS quantity,parseReadableSize('1.1 KiB') AS bytes," +
      "parseReadableSizeOrNull('unknown') AS missing,parseTimeDelta('1h 2m 3s') AS seconds," +
      "parseISO8601Duration('P2DT3H') AS iso,formatReadableTimeDelta(3661) AS duration",
    );
    assert.deepEqual(result.rows[0], {
      size: '1.50 KiB', decimal_size: '1.50 KB', quantity: '1.200 million', bytes: 1127n,
      missing: null, seconds: 3723, iso: 183600, duration: '1 hour, 1 minute and 1 second',
    });
  });
});

test('readable formatting and parsing agree with ClickHouse', { skip: !binary }, async () => {
  const cases = [
    'formatReadableSize(0)', 'formatReadableSize(1023.999)', 'formatReadableSize(1024)',
    'formatReadableSize(-1048576,4)', 'formatReadableSize(toDecimal32(\'1.25\',2))',
    'formatReadableSize(toFloat64(\'-0\'))', 'formatReadableSize(toFloat64(\'inf\'))',
    'formatReadableSize(toFloat64(\'nan\'))', 'formatReadableSize(toFloat64(\'1e60\'))',
    'formatReadableDecimalSize(999.99,0)', 'formatReadableDecimalSize(1000,4)',
    'formatReadableQuantity(98765432101234,4)', 'formatReadableQuantity(-2.5,0)',
    'formatReadableQuantity(toFloat64(\'1e300\'))', 'formatReadableSize(1,toUInt8(100))',
    'format_bytes(1024)', 'formatReadableSize(toNullable(1024),3)',
    "formatReadableSize(toLowCardinality(1024),3)", 'formatReadableSize(1,CAST(NULL AS Nullable(UInt8)))',
    "parseReadableSize('1.1 KiB')", "parseReadableSize('1e-3KB')", "parseReadableSize('+1B')",
    "parseReadableSize('.5B')", "parseReadableSize('1.E2 B')", "parseReadableSize('1EiB')",
    "parseReadableSizeOrNull('16EiB')", "parseReadableSizeOrNull('1 B ')",
    "parseReadableSizeOrNull(' 1B')", "parseReadableSizeOrZero('not a size')",
    "parseReadableSize(toLowCardinality('1MB'))", "parseReadableSizeOrNull(toNullable('1KB'))",
    "parseTimeDelta('1yr-2mo-4w + 12 days, 3 hours : 1 minute ; 33 seconds')",
    "parseTimeDelta('0m;11.23s.')", "parseTimeDelta('0.00123 seconds')", "parseTimeDelta('1yr2mo')",
    "parseTimeDelta('2μs+3ns')", "parseISO8601Duration('P1W2DT3H4M5.6S')",
    "parseISO8601Duration('PT0.7S')", "parseISO8601Duration('P0.5DT0.25H')",
    'formatReadableTimeDelta(0)', "formatReadableTimeDelta(0,'nanoseconds')",
    "formatReadableTimeDelta(0,'years','nanoseconds')", 'formatReadableTimeDelta(3661)',
    'formatReadableTimeDelta(31536000+2635200+86400+3661)',
    "formatReadableTimeDelta(1.000001,'seconds','microseconds')",
    "formatReadableTimeDelta(0.123456789,'milliseconds','nanoseconds')",
    "formatReadableTimeDelta(-0.0000000001,'seconds','nanoseconds')",
    "formatReadableTimeDelta(0.9999999999,'seconds','nanoseconds')",
    "formatReadableTimeDelta(INTERVAL 1 MILLISECOND,'seconds','milliseconds')",
    'formatReadableTimeDelta(INTERVAL 2 HOUR)', 'formatReadableTimeDelta(INTERVAL 1 WEEK)',
    "formatReadableTimeDelta(toFloat64('inf'))", 'formatReadableTimeDelta(toNullable(1))',
  ];
  await withEngine(async (engine) => {
    for (const expression of cases) {
      const sql = 'SELECT toTypeName(' + expression + ') AS t,' + expression + ' AS v';
      const expected = native(sql + ' FORMAT RowBinary').stdout;
      const actual = await engine.execute(sql);
      assert.deepEqual(encodeRowBinary(actual, 'RowBinary'), expected, expression);
    }
  });
});

test('readable functions reject invalid types and syntax', async () => {
  await withEngine(async (engine) => {
    for (const expression of [
      'formatReadableSize(1,toUInt64(2))', 'formatReadableSize(1,toUInt8(101))',
      "formatReadableTimeDelta(1,'seconds','hours')", 'formatReadableTimeDelta(INTERVAL 1 MONTH)',
      "parseReadableSize(' 1B')", "parseReadableSize('1 B ')", 'parseReadableSizeOrNull(1)',
      "parseTimeDelta('-1yr')", "parseTimeDelta('1yr-')", "parseISO8601Duration('P1Y')",
      "parseISO8601Duration('PT1S2H')", "parseISO8601Duration('P1DT')",
    ]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) assert.notEqual(native('SELECT ' + expression, false).status, 0, expression);
    }
  });
});
