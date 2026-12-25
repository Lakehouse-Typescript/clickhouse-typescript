import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, parseStatement } from '../dist/index.js';

const clause = "INTO OUTFILE 'a.csv'";

test('INTO OUTFILE is left to the native client', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-outfile-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const origin = { interface: 'TCP' };
  try {
    for (const sql of [
      `SELECT 1 AS a ${clause}`, `SELECT 1 AS a ${clause} FORMAT CSV`, `SELECT number + 1 AS a FROM numbers(1) ${clause} TRUNCATE FORMAT CSV`,
      `SELECT 1 AS a ORDER BY ALL ${clause} APPEND AND STDOUT COMPRESSION 'gzip' LEVEL 3 FORMAT CSV SETTINGS max_threads = 1`,
      `SELECT 1 AS a UNION ALL SELECT 1 WHERE 0 ${clause}`, `(SELECT 1 AS a) ${clause}`,
    ]) {
      const result = await engine.execute(sql, { origin });
      assert.deepEqual(result.rows.map((row) => Number(row.a)), [1], sql);
      if (sql.includes('FORMAT')) assert.equal(result.format, 'CSV');
      await assert.rejects(engine.execute(sql), { message: 'INTO OUTFILE is not allowed' }, sql);
      await assert.rejects(engine.execute(sql, { origin: { interface: 'HTTP', httpMethod: 'POST' } }), { code: 358 }, sql);
    }
    const settings = await engine.execute(`SELECT getSetting('max_threads') AS a ${clause} SETTINGS max_threads = 3`, { origin });
    assert.equal(Number(settings.rows[0].a), 3);
    await engine.execute(`SHOW TABLES ${clause}`, { origin });
    await assert.rejects(engine.execute(`SHOW TABLES ${clause}`), { code: 358 });
  } finally {
    await store.close?.();
    await rm(root, { recursive: true, force: true });
  }
  for (const sql of ['SELECT 1 INTO OUTFILE a', `SELECT 1 FORMAT CSV ${clause}`, `SELECT * FROM (SELECT 1 ${clause})`, `INSERT INTO t SELECT 1 ${clause}`]) {
    assert.throws(() => parseStatement(sql), { code: 62 }, sql);
  }
});
