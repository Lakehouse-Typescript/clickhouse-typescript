import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-conversion-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const expressions = [
  "toDateTime('02/03/2024 12:34:56','UTC')",
  "toDateTime32('02/03/2024 12:34:56','UTC')",
  "toDateTime64('02/03/2024 12:34:56.123456',6,'UTC')",
  "CAST('02/03/2024 12:34:56' AS DateTime('UTC'))",
  "CAST('02/03/2024 12:34:56.123456' AS DateTime64(6,'UTC'))",
  "toUnixTimestamp('02/03/2024 12:34:56','UTC')",
];

test('date-time casts honor the query and session parsing modes', async () => {
  await withEngine(async (engine) => {
    const select = 'SELECT ' + expressions.map((expression, index) => expression + ' AS v' + index).join(',');
    for (const [mode, day] of [['best_effort', '03-02'], ['best_effort_us', '02-03']]) {
      const result = await engine.execute(select + " SETTINGS cast_string_to_date_time_mode='" + mode + "'");
      assert.deepEqual(Object.values(result.rows[0]).slice(0, 5), [
        ...Array(2).fill('2024-' + day + ' 12:34:56'),
        '2024-' + day + ' 12:34:56.123456', '2024-' + day + ' 12:34:56',
        '2024-' + day + ' 12:34:56.123456',
      ]);
    }
    const defaults = await engine.execute("SELECT getSetting('cast_string_to_date_time_mode') AS m, " +
      "toTypeName(getSetting('cast_string_to_date_time_mode')) AS t, toDateTime('02/03/2024','UTC') AS d");
    assert.deepEqual(defaults.rows, [{ m: 'best_effort', t: 'String', d: '2024-03-02 00:00:00' }]);
    await assert.rejects(engine.execute(select + " SETTINGS cast_string_to_date_time_mode='basic'"));
    await assert.rejects(engine.execute("SELECT 1 SETTINGS cast_string_to_date_time_mode='invalid'"));
    const sessionSettings = new Map();
    await engine.execute("SET cast_string_to_date_time_mode='best_effort_us'", { sessionSettings });
    assert.deepEqual((await engine.execute("SELECT toDateTime('02/03/2024','UTC') AS d", { sessionSettings })).rows,
      [{ d: '2024-02-03 00:00:00' }]);
    assert.deepEqual((await engine.execute("SELECT toDateTime('02/03/2024','UTC') AS d " +
      "SETTINGS cast_string_to_date_time_mode='best_effort'", { sessionSettings })).rows,
      [{ d: '2024-03-02 00:00:00' }]);
    assert.deepEqual((await engine.execute("SELECT toDateTime('02/03/2024','UTC') AS d", {
      querySettings: [{ name: 'cast_string_to_date_time_mode', value: 'best_effort_us', important: true }],
    })).rows, [{ d: '2024-02-03 00:00:00' }]);
  });
});

test('nullable and zero conversions use the basic parser', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toDateTimeOrNull('02/03/2024','UTC') AS a, toDateTimeOrZero('02/03/2024','UTC') AS b, " +
      "toDateTime64OrNull('2024-01-02 12:34:56.123456',6,'UTC') AS c, " +
      "toDateTime64OrZero('bad',3,'UTC') AS d, toDateTime64OrNull('',3,'UTC') AS e, " +
      "toDateTimeOrNull(toFixedString('2024/01/02',16),'UTC') AS f, " +
      "toDateTime64OrNull('1700000000123',6,'UTC') AS g " +
      "SETTINGS cast_string_to_date_time_mode='best_effort_us'",
    );
    assert.deepEqual(result.rows, [{
      a: null, b: '1970-01-01 00:00:00', c: '2024-01-02 12:34:56.123456',
      d: '1970-01-01 00:00:00.000', e: '1970-01-01 00:00:00.000',
      f: '2024-01-02 00:00:00', g: '1970-01-20 16:13:20.000123',
    }]);
    assert.deepEqual(result.columnTypes, [
      "Nullable(DateTime('UTC'))", "DateTime('UTC')", "Nullable(DateTime64(6, 'UTC'))",
      "DateTime64(3, 'UTC')", "Nullable(DateTime64(3, 'UTC'))", "Nullable(DateTime('UTC'))",
      "Nullable(DateTime64(6, 'UTC'))",
    ]);
    assert.deepEqual((await engine.execute("SELECT toUnixTimestamp(toDateTimeOrNull(123,'UTC')) AS n")).rows, [{ n: 123 }]);
    await assert.rejects(engine.execute("SELECT toDateTime64OrNull('2024-01-01',toUInt16(3))"));
  });
});

test('date-time conversion modes agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    const common = [
      "toDateTime('2024-01-02 12:34:56','UTC')",
      "toDateTime64('1969-12-31 23:59:59.123456',6,'UTC')",
      "CAST('2024-01-02' AS DateTime('UTC'))",
      "toDateTimeOrNull('02/03/2024','UTC')",
      "toDateTime64OrNull('1700000000123',6,'UTC')",
      "toDateTime64OrZero('bad',3,'UTC')",
      "getSetting('cast_string_to_date_time_mode')",
    ];
    for (const mode of ['basic', 'best_effort', 'best_effort_us']) {
      const extra = mode === 'basic' ? [] : expressions;
      const calls = [...common, ...extra];
      const sql = 'SELECT ' + calls.flatMap((expression, index) => [
        expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index,
      ]).join(',') + " SETTINGS cast_string_to_date_time_mode='" + mode + "'";
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '2', '--output_format_json_quote_64bit_integers', '1',
        '--query', sql + ' FORMAT JSONEachRow',
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const actual = JSON.parse(JSON.stringify((await engine.execute(sql)).rows[0],
        (_key, value) => typeof value === 'bigint' ? value.toString() : value));
      assert.deepEqual(actual, JSON.parse(reference.stdout), mode);
    }
  });
});
