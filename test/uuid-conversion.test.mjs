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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-uuid-casts-'));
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

test('UUID functions and casts read fixed binary values and reject unsupported inputs', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toUUID(toFixedString('abcdefghijklmnop',16)) AS binary," +
      "CAST(toFixedString('550e8400e29b41d4a716446655440000',32),'UUID') AS text," +
      "toTypeName(toUUID(CAST('550e8400-e29b-41d4-a716-446655440000','LowCardinality(String)'))) AS type"
    );
    assert.deepEqual(result.rows, [{
      binary: '68676665-6463-6261-706f-6e6d6c6b6a69',
      text: '550e8400-e29b-41d4-a716-446655440000', type: 'LowCardinality(UUID)',
    }]);
    for (const expression of [
      'toUUID(1)', "CAST(toInt64(-1),'UUID')", 'toUUID(true)',
      "toUUID(toDecimal32('1.25',2))", "toUUID(toDate('2024-01-01'))",
      "CAST(toIPv4('127.0.0.1'),'UUID')", "toUUID(unhex('550e8400e29b41d4a716446655440000'))",
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('UUID conversions match ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    "toUUID('550E8400-E29B-41D4-A716-446655440000')",
    "CAST('550e8400e29b41d4a716446655440000','UUID')",
    "toUUID(toFixedString('abcdefghijklmnop',16))", "CAST(toFixedString('12345678',16),'UUID')",
    "toUUID(toFixedString('',16))", "toUUID(toFixedString('550e8400-e29b-41d4-a716-446655440000',40))",
    "CAST(toFixedString('550e8400e29b41d4a716446655440000',32),'UUID')",
    "toUUID(toUUID('550e8400-e29b-41d4-a716-446655440000'))",
    "toUUID(CAST(NULL,'Nullable(String)'))", 'toUUID(NULL)',
    "toUUID(CAST('550e8400-e29b-41d4-a716-446655440000','LowCardinality(String)'))",
    "toUUID(CAST(NULL,'LowCardinality(Nullable(String))'))",
  ];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 6) {
      const group = expressions.slice(offset, offset + 6);
      const sql = 'SELECT ' + group.flatMap((expression, index) => [
        'toTypeName(' + expression + ') AS t' + index, expression + ' AS v' + index,
      ]).join(',');
      const reference = spawnSync(binary, ['local', '--max_threads=1', '--background_schedule_pool_size=4',
        '-q', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'),
        reference.stdout, group.join('\n'));
    }
  });
});
