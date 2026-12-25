import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

test('stored counts use visible parts and honor the optimization setting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-trivial-count-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE events (id UInt64, value Nullable(UInt8)) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO events SELECT number,if(number%2=0,NULL,toUInt8(1)) FROM numbers(13)');
    await engine.execute('INSERT INTO events SELECT number+13,toUInt8(1) FROM numbers(12)');
    await engine.execute('DELETE FROM events WHERE id IN (0,3,7,8,13,15,22,24)');

    const sql = 'SELECT count() AS n,count(*) AS s FROM events';
    const fast = await engine.execute(sql);
    const scanned = await engine.execute(sql + ' SETTINGS optimize_trivial_count_query=0');
    assert.deepEqual(fast.rows, [{ n: 17n, s: 17n }]);
    assert.deepEqual(fast.rows, scanned.rows);
    assert.equal(fast.statistics.rowsRead, 0);
    assert.ok(scanned.statistics.rowsRead > 0);
    const sessionSettings = new Map();
    await engine.execute('SET optimize_trivial_count_query=0', { sessionSettings });
    assert.ok((await engine.execute(sql, { sessionSettings })).statistics.rowsRead > 0);
    assert.equal((await engine.execute(sql + ' SETTINGS optimize_trivial_count_query=1', { sessionSettings })).statistics.rowsRead, 0);

    for (const query of [
      'SELECT count() AS n FROM events WHERE id < 10',
      'SELECT count(value) AS n FROM events',
      'SELECT count() AS n FROM events GROUP BY id%2',
      'SELECT count() AS n FROM events HAVING n > 0',
    ]) {
      assert.ok((await engine.execute(query)).statistics.rowsRead > 0, query);
    }
    await engine.execute('OPTIMIZE TABLE events FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const result = await new ClickHouseEngine(reopened).execute(sql);
    assert.deepEqual(result.rows, fast.rows);
    assert.equal(result.statistics.rowsRead, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stored counts preserve Memory and FINAL semantics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-final-count-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE memory (id UInt8) ENGINE=Memory');
    await engine.execute('INSERT INTO memory VALUES (1),(2),(3)');
    await engine.execute('ALTER TABLE memory DELETE WHERE id=2');
    assert.deepEqual((await engine.execute('SELECT count() AS n FROM memory')).rows, [{ n: 2n }]);
    await engine.execute('CREATE TABLE versions (id UInt8, v UInt8) ENGINE=ReplacingMergeTree(v) ORDER BY id');
    await engine.execute('INSERT INTO versions VALUES (1,1),(2,1)');
    await engine.execute('INSERT INTO versions VALUES (1,2)');
    const raw = await engine.execute('SELECT count() AS n FROM versions');
    const final = await engine.execute('SELECT count() AS n FROM versions FINAL');
    assert.deepEqual(raw.rows, [{ n: 3n }]);
    assert.deepEqual(final.rows, [{ n: 2n }]);
    assert.equal(raw.statistics.rowsRead, 0);
    assert.ok(final.statistics.rowsRead > 0);
    await engine.execute('TRUNCATE TABLE versions');
    assert.deepEqual((await engine.execute('SELECT count() AS n FROM versions')).rows, [{ n: 0n }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stored counts track inserts, repeated deletes, and merges', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-count-mutations-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id');
    const visible = new Set();
    for (let round = 0; round < 12; round += 1) {
      await engine.execute(`INSERT INTO t SELECT number+${round * 9} FROM numbers(9)`);
      for (let id = round * 9; id < (round + 1) * 9; id += 1) visible.add(id);
      const divisor = 3 + round % 5;
      const remainder = round % divisor;
      await engine.execute(`DELETE FROM t WHERE id%${divisor}=${remainder}`);
      for (const id of visible) if (id % divisor === remainder) visible.delete(id);
      if (round === 5 || round === 10) await engine.execute('OPTIMIZE TABLE t FINAL');
      const fast = await engine.execute('SELECT count() AS n FROM t');
      const scanned = await engine.execute('SELECT count() AS n FROM t SETTINGS optimize_trivial_count_query=0');
      assert.equal(fast.rows[0].n, BigInt(visible.size));
      assert.deepEqual(fast.rows, scanned.rows);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stored counts validate delete masks in the same way as scans', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-count-mask-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO t SELECT number FROM numbers(9)');
    await engine.execute('DELETE FROM t WHERE id=1');
    const table = join(root, 'default', 't');
    const manifest = JSON.parse(await readFile(join(table, 'active_parts.json'), 'utf8'));
    const [part, mask] = Object.entries(manifest.deleteMasks)[0];
    const path = join(table, part, 'delete_masks', mask);
    const bytes = await readFile(path);
    bytes[bytes.length - 1] |= 0x80;
    await writeFile(path, bytes);
    await assert.rejects(engine.execute('SELECT count() FROM t'), /invalid delete mask/);
    await assert.rejects(engine.execute('SELECT count() FROM t SETTINGS optimize_trivial_count_query=0'), /invalid delete mask/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('simple stored counts agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const statements = [
    'CREATE TABLE t (id UInt64, v UInt64) ENGINE=ReplacingMergeTree(v) ORDER BY id',
    'INSERT INTO t SELECT number+1,toUInt64(1) FROM numbers(2)',
    'INSERT INTO t SELECT toUInt64(1),toUInt64(2)',
    'SELECT count() AS n,count(*) AS s FROM t',
    'SELECT count() AS n FROM t SETTINGS optimize_trivial_count_query=0',
    'SELECT count() AS n FROM t FINAL',
    'OPTIMIZE TABLE t FINAL',
    'ALTER TABLE t DELETE WHERE id=2 SETTINGS mutations_sync=1',
    'SELECT count() AS n FROM t', 'SELECT count() AS n FROM t FINAL',
  ];
  const path = await mkdtemp(join(tmpdir(), 'clickhouse-count-reference-'));
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-count-local-'));
  try {
    const referenceStatements = statements.flatMap((sql) => sql.startsWith('INSERT INTO t SELECT number')
      ? ['SYSTEM STOP MERGES t', sql]
      : sql === 'OPTIMIZE TABLE t FINAL' ? ['SYSTEM START MERGES t', sql] : [sql]);
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '1', '--mutations_sync', '2', '--path', path, '--multiquery', '--format', 'JSONEachRow',
      '--output_format_json_quote_64bit_integers', '1', '--query', referenceStatements.join(';'),
    ], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(reference.status, 0, reference.stderr);
    const expected = reference.stdout.trim().split('\n').map(JSON.parse);
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    const engine = new ClickHouseEngine(store);
    const actual = [];
    for (const sql of statements) {
      const result = await engine.execute(sql);
      if (sql.startsWith('SELECT')) actual.push(...result.rows.map((row) => Object.fromEntries(
        Object.entries(row).map(([name, value]) => [name, String(value)]),
      )));
    }
    assert.deepEqual(actual, expected);
  } finally {
    await Promise.all([rm(root, { recursive: true, force: true }), rm(path, { recursive: true, force: true })]);
  }
});
