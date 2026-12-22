import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { formatResult } from '../dist/protocol/text-formats.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

test('join conditions distinguish key comparisons from scalar comparisons', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-join-conditions-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    const cases = [
      ['l.k=r.k', 0], ['equals(l.k,r.k)', 0], ['equals(r.k,l.k)', 0],
      ['isNotDistinctFrom(l.k,r.k)', 0], ['isDistinctFrom(l.k,r.k)', 0],
      ['l.k!=r.k', 0], ['l.k>r.k', 0], ['l.k<=r.k', 1],
      ['l.k=r.k AND l.id=1', 0], ['and(equals(l.k,r.k),l.id=1)', 0],
      ['or(equals(l.k,r.k),0)', 0], ['or(isNotDistinctFrom(l.k,r.k),0)', 0],
      ['l.k=r.k OR l.id=0', 1], ['equals(l.k,r.k) OR l.id=0', 1],
      ['l.k=r.k OR NULL', 1], ['not(l.k=r.k)', 0], ['NOT (l.k!=r.k)', 1],
      ['if(equals(l.k,r.k),1,0)', 1], ['xor(equals(l.k,r.k),0)', 1],
    ];
    const from = "FROM (SELECT 1 AS id,concat('a',unhex('00')) AS k) l " +
      "INNER JOIN (SELECT toFixedString('a',3) AS k) r ON ";
    const queries = cases.map(([condition, expected]) => [
      'SELECT l.id ' + from + condition, expected ? '[1]\n' : '',
    ]);
    queries.push([
      "SELECT l.id FROM (SELECT 1 AS id,concat('a',unhex('00')) AS k) l " +
        "INNER JOIN (SELECT concat('a',unhex('00')) AS k) r " +
        "ON l.k=r.k AND equals(l.k,toFixedString('a',3))",
      '[1]\n',
    ]);
    for (const [sql, expected] of queries) {
      const actual = Buffer.from(formatResult(await engine.execute(sql), 'JSONCompactEachRow', 0).body).toString();
      assert.equal(actual, expected, sql);
      if (binary) {
        const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONCompactEachRow'], {
          timeout: 30_000,
        });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr.toString());
        assert.equal(actual, reference.stdout.toString(), sql);
      }
    }
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});
