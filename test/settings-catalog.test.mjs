import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-settings-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const names = [
  'cast_string_to_date_time_mode', 'date_time_input_format', 'function_range_max_elements_in_block',
  'input_format_values_interpret_expressions', 'insert_deduplication_token', 'join_use_nulls',
  'max_block_size', 'optimize_injective_functions_inside_uniq',
];
const select = 'SELECT name,value,changed,type,`default` AS default_value,toString(tier) AS tier ' +
  'FROM system.settings WHERE name IN (' + names.map((name) => "'" + name + "'").join(',') + ') ORDER BY name';
const settings = " SETTINGS join_use_nulls=1,date_time_input_format='best_effort_us'," +
  "insert_deduplication_token='batch',max_block_size=65409";

test('settings catalog reflects defaults, explicit changes and session scope', async () => {
  await withEngine(async (engine) => {
    const defaults = (await engine.execute(select)).rows;
    assert.deepEqual(defaults.map((row) => row.name), names);
    assert.ok(defaults.every((row) => row.changed === 0 && row.value === row.default_value && row.tier === 'Production'));
    const changed = (await engine.execute(select + settings)).rows;
    assert.deepEqual(changed.filter((row) => row.changed).map((row) => [row.name, row.value]), [
      ['date_time_input_format', 'best_effort_us'], ['insert_deduplication_token', 'batch'],
      ['join_use_nulls', '1'], ['max_block_size', '65409'],
    ]);
    const sessionSettings = new Map();
    await engine.execute("SET join_use_nulls=0,insert_deduplication_token='session'", { sessionSettings });
    assert.deepEqual((await engine.execute(
      "SELECT name,value,changed FROM system.settings WHERE name IN ('join_use_nulls','insert_deduplication_token') ORDER BY name",
      { sessionSettings },
    )).rows, [
      { name: 'insert_deduplication_token', value: 'session', changed: 1 },
      { name: 'join_use_nulls', value: '0', changed: 1 },
    ]);
    assert.deepEqual((await engine.execute(
      "SELECT getSetting('insert_deduplication_token') AS token,toTypeName(getSetting('insert_deduplication_token')) AS type",
      { sessionSettings },
    )).rows, [{ token: 'session', type: 'String' }]);
    assert.deepEqual((await engine.execute(
      "SELECT getSetting('insert_deduplication_token') AS token SETTINGS insert_deduplication_token='query'",
      { sessionSettings },
    )).rows, [{ token: 'query' }]);
    assert.deepEqual((await engine.execute("SELECT getSetting('insert_deduplication_token') AS token", {
      querySettings: [{ name: 'insert_deduplication_token', value: 'transport', important: true }],
    })).rows, [{ token: 'transport' }]);
    assert.deepEqual((await engine.execute("SELECT getSetting('insert_deduplication_token') AS token")).rows, [{ token: '' }]);
    assert.ok((await engine.execute('SHOW TABLES FROM system')).rows.some((row) => row.name === 'settings'));
    assert.equal((await engine.execute('DESCRIBE TABLE system.settings')).rows.length, 13);
    assert.equal((await engine.execute("SELECT count() AS n FROM system.columns WHERE database='system' AND table='settings'")).rows[0].n, 13n);
  });
});

test('supported settings metadata agrees with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '2', '--query', select + settings + ' FORMAT JSONEachRow',
    ], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual((await engine.execute(select + settings)).rows, expected);
  });
});

test('INSERT settings take precedence over SELECT settings for deduplication', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE batches (n UInt8) ENGINE=MergeTree ORDER BY n ' +
      'SETTINGS non_replicated_deduplication_window=100');
    for (const [value, token] of [[1, 'first'], [2, 'second']]) {
      await engine.execute("INSERT INTO batches SETTINGS insert_deduplication_token='outer' " +
        'SELECT ' + value + " SETTINGS insert_deduplication_token='" + token + "'");
    }
    assert.deepEqual((await engine.execute('SELECT n FROM batches ORDER BY n')).rows, [{ n: 1 }]);
  });
});
