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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-timestamp-'));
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

test('timestamp parses dates and adds time at microsecond precision', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(`SELECT
      timestamp('2024-02-29') AS leap,
      TIMESTAMP('2024-01-01 23:59:59.1234567','00:00:01.250') AS added,
      timestamp('1970-01-01 00:00:00','-01:02:03.123456') AS negative,
      timestamp(toFixedString('2024-01-01',20)) AS fixed,
      timestamp(toNullable('2024-01-01'),toNullable(CAST(NULL AS Nullable(String)))) AS missing,
      toTypeName(timestamp(toLowCardinality('2024-01-01'))) AS type
      SETTINGS session_timezone='UTC'`);
    assert.deepEqual(result.rows, [{
      leap: '2024-02-29 00:00:00.000000', added: '2024-01-02 00:00:00.373456',
      negative: '1969-12-31 22:57:56.876544', fixed: '2024-01-01 00:00:00.000000',
      missing: null, type: 'DateTime64(6)',
    }]);
    const dynamic = await engine.execute(`SELECT timestamp(concat('2024-01-0',toString(number+1)),
      '01:00:00') AS value FROM numbers(3) SETTINGS session_timezone='UTC'`);
    assert.deepEqual(dynamic.rows.map((row) => row.value), [
      '2024-01-01 01:00:00.000000', '2024-01-02 01:00:00.000000', '2024-01-03 01:00:00.000000',
    ]);
    for (const sql of [
      'SELECT timestamp()', 'SELECT timestamp(1)', "SELECT timestamp('bad')",
      "SELECT timestamp('2024-01-01',toFixedString('01:02:03',8))",
      "SELECT timestamp('2024-01-01','')", "SELECT timestamp('2024-01-01','-bad')",
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
  });
});

test('timestamp parsing and types match ClickHouse', { skip: !binary }, async () => {
  const expressions = [
    "timestamp('')", "timestamp('-0.1')", "timestamp('-12.1234567')",
    "timestamp('1704067200123456')", "timestamp('2024-01-01T12:34:56.123456789Z')",
    "timestamp('1969-12-31 23:59:59.123456')", "timestamp('2024-02-31 99:99:99')",
    "timestamp('2024/01/02')", "timestamp(toFixedString('2024-01-01',20))",
    "timestamp('2024-01-01','-01:02:03.123456')", "timestamp('2024-01-01','-00:01:00.5')",
    "timestamp('2024-01-01','1000:00:00')", "timestamp('2024-01-01','bad')",
    "timestamp(toLowCardinality(toNullable('2024-01-01')))", 'timestamp(NULL)',
  ];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 5) {
      const group = expressions.slice(offset, offset + 5);
      const sql = 'SELECT ' + group.flatMap((expression, index) => [
        'toTypeName(' + expression + ') AS t' + index, expression + ' AS v' + index,
      ]).join(',') + " SETTINGS session_timezone='Europe/Berlin'";
      const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
        '-q', sql + ' FORMAT RowBinary'], { timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'),
        reference.stdout, group.join('\n'));
    }
  });
});
