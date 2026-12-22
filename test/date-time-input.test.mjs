import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-date-input-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const create = "CREATE TABLE events (id UInt8, d DateTime('UTC'), hi DateTime64(6,'UTC')) " +
  'ENGINE=MergeTree ORDER BY id';
const inserts = [
  "INSERT INTO events SETTINGS date_time_input_format='best_effort_us',cast_string_to_date_time_mode='basic' " +
    "VALUES (1,'02/03/2024','02/03/2024 12:34:56.123456')",
  "INSERT INTO events SETTINGS date_time_input_format='basic',cast_string_to_date_time_mode='best_effort_us' " +
    "VALUES (2,'02/03/2024','02/03/2024 12:34:56.123456')",
  "INSERT INTO events SETTINGS date_time_input_format='best_effort_us',cast_string_to_date_time_mode='best_effort' " +
    "VALUES (3,concat('02/','03/2024'),concat('02/','03/2024 12:34:56.123456'))",
  "INSERT INTO events SETTINGS date_time_input_format='best_effort_us' " +
    "SELECT 4,'02/03/2024','02/03/2024 12:34:56.123456'",
  "INSERT INTO events SETTINGS cast_string_to_date_time_mode='best_effort_us' " +
    "SELECT 5,'02/03/2024','02/03/2024 12:34:56.123456' SETTINGS cast_string_to_date_time_mode='basic'",
];
const select = 'SELECT id,d,hi FROM events ORDER BY id';

test('input and cast date-time modes have separate scopes', async () => {
  await withEngine(async (engine) => {
    await engine.execute(create);
    for (const sql of inserts) await engine.execute(sql);
    assert.deepEqual((await engine.execute(select)).rows, [
      { id: 1, d: '2024-02-03 00:00:00', hi: '2024-02-03 12:34:56.123456' },
      { id: 2, d: '2024-02-03 00:00:00', hi: '2024-02-03 12:34:56.123456' },
      { id: 3, d: '2024-03-02 00:00:00', hi: '2024-03-02 12:34:56.123456' },
      { id: 4, d: '2024-03-02 00:00:00', hi: '2024-03-02 12:34:56.123456' },
      { id: 5, d: '2024-02-03 00:00:00', hi: '2024-02-03 12:34:56.123456' },
    ]);
    await assert.rejects(engine.execute(
      "INSERT INTO events SETTINGS date_time_input_format='basic',cast_string_to_date_time_mode='basic' " +
      "VALUES (6,'02/03/2024','02/03/2024')",
    ));
    await assert.rejects(engine.execute(
      "INSERT INTO events SETTINGS cast_string_to_date_time_mode='basic' SELECT 6,'02/03/2024','02/03/2024'",
    ));
    await assert.rejects(engine.execute(
      "INSERT INTO events SETTINGS cast_string_to_date_time_mode='basic' " +
      "SELECT 6,'02/03/2024','02/03/2024' SETTINGS cast_string_to_date_time_mode='best_effort_us'",
    ));
  });
});

test('text formats honor input modes in nested values and session settings', async () => {
  await withEngine(async (engine) => {
    await engine.execute("CREATE TABLE nested (id UInt8, d DateTime('UTC'), " +
      "a Array(Nullable(DateTime64(3,'UTC'))), t Tuple(DateTime('UTC'),DateTime64(3,'UTC')), " +
      "m Map(String,DateTime('UTC'))) ENGINE=MergeTree ORDER BY id");
    const sessionSettings = new Map();
    await engine.execute("SET date_time_input_format='best_effort_us'", { sessionSettings });
    assert.deepEqual((await engine.execute("SELECT getSetting('date_time_input_format') AS mode", { sessionSettings })).rows,
      [{ mode: 'best_effort_us' }]);
    await engine.execute('INSERT INTO nested FORMAT JSONEachRow', {
      sessionSettings,
      inputData: '{"id":1,"d":"02/03/2024","a":["02/03/2024 12:34:56.123",null],' +
        '"t":["02/03/2024","02/03/2024 12:34:56.123"],"m":{"x":"02/03/2024"}}\n',
    });
    const result = await engine.execute("SELECT d,a,tupleElement(t,1) AS first,tupleElement(t,2) AS second," +
      'mapValues(m) AS values FROM nested');
    assert.deepEqual(result.rows, [{
      d: '2024-02-03 00:00:00', a: ['2024-02-03 12:34:56.123', null],
      first: '2024-02-03 00:00:00', second: '2024-02-03 12:34:56.123', values: ['2024-02-03 00:00:00'],
    }]);
    await engine.execute(create);
    for (const [format, data] of [
      ['CSV', '1,"02/03/2024","02/03/2024 12:34:56.123456"\n'],
      ['TabSeparated', '2\t02/03/2024\t02/03/2024 12:34:56.123456\n'],
    ]) {
      await engine.execute("INSERT INTO events SETTINGS date_time_input_format='best_effort_us' FORMAT " + format,
        { inputData: data });
    }
    assert.deepEqual((await engine.execute(select)).rows.map((row) => row.d), [
      '2024-02-03 00:00:00', '2024-02-03 00:00:00',
    ]);
    await assert.rejects(engine.execute(
      "INSERT INTO events SETTINGS date_time_input_format='basic',cast_string_to_date_time_mode='best_effort_us' FORMAT CSV",
      { inputData: '3,"02/03/2024","02/03/2024"\n' },
    ));
    await assert.rejects(engine.execute("SELECT 1 SETTINGS date_time_input_format='invalid'"));
    assert.deepEqual((await engine.execute("SELECT getSetting('date_time_input_format') AS mode", {
      querySettings: [{ name: 'date_time_input_format', value: 'basic', important: true }],
    })).rows, [{ mode: 'basic' }]);
    assert.deepEqual((await engine.execute("SELECT getSetting('date_time_input_format') AS mode")).rows,
      [{ mode: 'best_effort' }]);
  });
});

test('VALUES and SELECT date-time input modes agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    await engine.execute(create);
    for (const sql of inserts) await engine.execute(sql);
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '2', '--output_format_json_quote_64bit_integers', '0', '--multiquery',
      '--query', [create, ...inserts, select + ' FORMAT JSONEachRow'].join(';'),
    ], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual((await engine.execute(select)).rows, expected);
  });
});
