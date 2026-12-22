import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { formatResult } from '../dist/protocol/text-formats.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const queries = [
  'SELECT 1 x',
  'SELECT 1 `from`,2 "a b"',
  'SELECT number n,n+1 m FROM numbers(4) WHERE n>0 ORDER BY n DESC LIMIT 2',
  'SELECT count() total FROM numbers(3) HAVING total>1',
  'SELECT 1 WHERE 1',
  'SELECT x FROM (SELECT 1 x UNION ALL SELECT 2 y) ORDER BY x',
  'SELECT x FROM (SELECT 1 x UNION DISTINCT SELECT 1 y UNION ALL SELECT 2 z) ORDER BY x',
  'SELECT x FROM (SELECT 1 x INTERSECT ALL SELECT 1 y)',
  'SELECT x FROM (SELECT 1 x EXCEPT ALL SELECT 2 y)',
  'SELECT x FROM (WITH 2 AS a SELECT a x UNION ALL SELECT a+1 y) ORDER BY x',
  'SELECT x FROM (SELECT 1 x UNION ALL (SELECT 2 y UNION ALL SELECT 3 z)) ORDER BY x',
  'SELECT (SELECT 2 x)',
];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-alias-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(async (sql) => Buffer.from(formatResult(await engine.execute(sql), 'JSONCompactEachRow', 0).body).toString());
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

test('implicit aliases work across query clauses and set operations', async () => {
  await withEngine(async (execute) => {
    assert.equal(await execute('SELECT 1 `from`,2 "a b"'), '[1, 2]\n');
    assert.equal(await execute('SELECT x FROM (SELECT 1 x UNION ALL SELECT 2 y) ORDER BY x'), '[1]\n[2]\n');
    assert.equal(await execute('SELECT number n,n+1 m FROM numbers(3) WHERE n>0 ORDER BY n DESC LIMIT 1'),
      '[2, 3]\n');
  });
});

test('implicit aliases agree with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (execute) => {
    for (const sql of queries) {
      const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONCompactEachRow'], {
        timeout: 30_000,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, sql + ': ' + reference.stderr.toString());
      assert.equal(await execute(sql), reference.stdout.toString(), sql);
    }
  });
});
