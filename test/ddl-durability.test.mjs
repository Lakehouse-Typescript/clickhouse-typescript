import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withStore(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ddl-'));
  const open = async () => {
    const store = new MergeTreeStore(root);
    await store.open();
    return new ClickHouseEngine(store);
  };
  try {
    await run(await open(), open);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const rows = async (engine, sql) => (await engine.execute(sql)).rows;
const createText = async (engine, name) => (await rows(engine, `SHOW CREATE TABLE ${name}`))[0].statement;

test('definitions, detached and dropped tables survive a restart', async () => {
  await withStore(async (engine, reopen) => {
    for (const sql of [
      "CREATE TABLE a (id UInt32, s String DEFAULT 'x' COMMENT 'text') ENGINE = MergeTree ORDER BY id COMMENT 'first'",
      'INSERT INTO a (id) VALUES (1), (2)',
      'ALTER TABLE a ADD COLUMN n Int64 DEFAULT id * 2 AFTER id, ADD INDEX i n TYPE minmax, MODIFY SETTING max_parts_to_merge_at_once = 7',
      'ALTER TABLE a RENAME COLUMN s TO label',
      'CREATE TABLE lg (x Int8) ENGINE = Log', 'INSERT INTO lg VALUES (5)',
      'CREATE VIEW p AS SELECT id FROM a WHERE id = {x:UInt32}',
      'CREATE TABLE away (x Int8) ENGINE = MergeTree ORDER BY x', 'INSERT INTO away VALUES (1)', 'DETACH TABLE away PERMANENTLY',
      'CREATE TABLE back (x Int8) ENGINE = MergeTree ORDER BY x', 'INSERT INTO back VALUES (2)', 'DROP TABLE back',
      "CREATE DICTIONARY d (id UInt64, label String DEFAULT '-') PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'a')) LAYOUT(FLAT()) LIFETIME(0) COMMENT 'c'",
    ]) await engine.execute(sql);
    const names = ['a', 'lg', 'p', 'd'];
    const before = await Promise.all(names.map((name) => createText(engine, name)));
    const reopened = await reopen();
    assert.deepEqual(await Promise.all(names.map((name) => createText(reopened, name))), before);
    assert.match(before[0], /`n` Int64 DEFAULT id \* 2,\n {4}`label` String DEFAULT 'x' COMMENT 'text',\n {4}INDEX i n TYPE minmax/);
    assert.deepEqual(await rows(reopened, 'SELECT * FROM a ORDER BY id'), [{ id: 1, n: 2n, label: 'x' }, { id: 2, n: 4n, label: 'x' }]);
    assert.deepEqual(await rows(reopened, 'SELECT * FROM lg'), [{ x: 5 }]);
    assert.deepEqual(await rows(reopened, 'SELECT * FROM p(x = 2)'), [{ id: 2 }]);
    assert.deepEqual(await rows(reopened, 'SELECT table, is_permanently FROM system.detached_tables'), [{ table: 'away', is_permanently: 1 }]);
    await reopened.execute('ATTACH TABLE away');
    await reopened.execute('UNDROP TABLE back');
    assert.deepEqual(await rows(reopened, 'SELECT x FROM away UNION ALL SELECT x FROM back ORDER BY x'), [{ x: 1 }, { x: 2 }]);
  });
});

test('statements that read all databases tolerate concurrent drops', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE kept (id Int32) ENGINE = MergeTree ORDER BY id');
    let running = true;
    const change = async () => {
      for (let round = 0; round < 25; round += 1) {
        await engine.execute('CREATE DATABASE short');
        await engine.execute('CREATE TABLE short.a (id Int32) ENGINE = MergeTree ORDER BY id');
        await engine.execute('CREATE MATERIALIZED VIEW short.m ENGINE = MergeTree ORDER BY id AS SELECT id FROM short.a');
        await engine.execute('INSERT INTO short.a VALUES (1)');
        await engine.execute('DROP DATABASE short');
      }
      running = false;
    };
    const read = async () => {
      while (running) {
        for (const table of ['tables', 'columns', 'parts', 'parts_columns', 'mutations', 'dictionaries', 'detached_tables']) {
          await engine.execute(`SELECT count() FROM system.${table}`);
        }
        await engine.execute('INSERT INTO kept VALUES (1)');
        assert.deepEqual(await rows(engine, 'SHOW TABLES'), [{ name: 'kept' }]);
      }
    };
    await Promise.all([change(), read()]);
  });
});

test('settings of tables accept query parameters', async () => {
  await withStore(async (engine) => {
    const queryParameters = { g: '5' };
    await engine.execute('CREATE TABLE t (id UInt64) ENGINE = MergeTree ORDER BY id SETTINGS index_granularity = {g:UInt64}, max_threads = {g:UInt64}',
      { queryParameters });
    await engine.execute('ALTER TABLE t MODIFY SETTING max_parts_to_merge_at_once = {g:UInt64}', { queryParameters });
    assert.match(await createText(engine, 't'), /\nSETTINGS index_granularity = 5, max_parts_to_merge_at_once = 5$/);
    await assert.rejects(engine.execute('ALTER TABLE t MODIFY SETTING max_parts_to_merge_at_once = {g:UInt64}'), /query parameter/);
  });
});

test('renaming a column changes the arguments of its text index', async () => {
  await withStore(async (engine) => {
    await engine.execute("CREATE TABLE t (id UInt32, s String, INDEX ix s TYPE text(tokenizer=splitByNonAlpha,preprocessor=lower(s)," +
      "postprocessor=if(s='the','',s))) ENGINE = MergeTree ORDER BY id");
    await engine.execute('ALTER TABLE t RENAME COLUMN s TO label');
    assert.match(await createText(engine, 't'), new RegExp(String.raw`INDEX ix label TYPE text\(tokenizer = splitByNonAlpha, preprocessor = lower\(label\), ` +
      String.raw`postprocessor = if\(label = 'the', '', label\)\)`));
  });
});

test('parts stay readable when a column gets another codec', async () => {
  await withStore(async (engine, reopen) => {
    await engine.execute('CREATE TABLE t (id UInt32, s String CODEC(NONE), n Int64) ENGINE = MergeTree ORDER BY id');
    await engine.execute('INSERT INTO t SELECT number, toString(number), number * 2 FROM numbers(1000)');
    await engine.execute('ALTER TABLE t MODIFY COLUMN s CODEC(ZSTD(3)), MODIFY COLUMN n Int64 CODEC(NONE)');
    await engine.execute('INSERT INTO t SELECT number + 1000, toString(number), number * 2 FROM numbers(1000)');
    const sums = 'SELECT count() AS c, sum(toUInt32(s)) AS s, sum(n) AS n FROM t';
    const expected = [{ c: 2000n, s: 999000n, n: 1998000n }];
    assert.deepEqual(await rows(engine, sums), expected);
    await engine.execute('OPTIMIZE TABLE t FINAL');
    await engine.execute('ALTER TABLE t MODIFY COLUMN n REMOVE CODEC');
    assert.deepEqual(await rows(engine, sums), expected);
    assert.deepEqual(await rows(await reopen(), sums), expected);
  });
});

test('lookups in definitions work after a restart, in merges and for each user', async () => {
  await withStore(async (engine, reopen) => {
    for (const sql of [
      'CREATE TABLE src (id UInt64, name String) ENGINE = MergeTree ORDER BY id', "INSERT INTO src VALUES (1, 'one')",
      "CREATE DICTIONARY names (id UInt64, name String DEFAULT '-') PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(FLAT()) LIFETIME(0)",
      'CREATE TABLE allowed (id UInt64) ENGINE = Set', 'INSERT INTO allowed VALUES (2)',
      'CREATE TABLE t (id UInt64) ENGINE = MergeTree ORDER BY id', 'INSERT INTO t VALUES (1)', 'INSERT INTO t VALUES (2)',
      "ALTER TABLE t ADD COLUMN name String DEFAULT dictGet('names', 'name', id), ADD COLUMN ok UInt8 MATERIALIZED id IN allowed",
      "CREATE USER writer IDENTIFIED BY 'x'", 'GRANT INSERT ON default.t TO writer', 'GRANT SELECT ON default.allowed TO writer',
    ]) await engine.execute(sql);
    const reopened = await reopen();
    await reopened.execute('OPTIMIZE TABLE t FINAL');
    await reopened.execute('INSERT INTO t (id) VALUES (3)');
    assert.deepEqual(await rows(reopened, 'SELECT id, name, ok FROM t ORDER BY id'),
      [{ id: 1n, name: 'one', ok: 0 }, { id: 2n, name: '-', ok: 1 }, { id: 3n, name: '-', ok: 0 }]);
    await assert.rejects(reopened.execute('INSERT INTO t (id) VALUES (4)', { currentUser: 'writer' }), /does not have DICTGET on default\.names/);
    await reopened.execute('GRANT dictGet ON default.names TO writer');
    await reopened.execute('INSERT INTO t (id) VALUES (1)', { currentUser: 'writer' });
    await assert.rejects(reopened.execute('DROP DICTIONARY names'), /some tables depend on it: default\.t\./);
    // Statements that do not need the values work without the dictionary.
    await reopened.execute('DROP DICTIONARY names SETTINGS check_table_dependencies = 0');
    assert.deepEqual(await rows(reopened, 'SELECT count() AS c FROM t'), [{ c: 4n }]);
    await assert.rejects(reopened.execute('INSERT INTO t (id) VALUES (4)'), /names/);
    await reopened.execute("INSERT INTO t (id, name) VALUES (5, 'own')");
    await reopened.execute('DROP TABLE t');
  });
});

test('a part whose values do not fit the new type stays detached', async () => {
  await withStore(async (engine, reopen) => {
    for (const sql of [
      'CREATE TABLE t (k UInt32, d Decimal(18, 4), s String) ENGINE = MergeTree PARTITION BY k ORDER BY k',
      "INSERT INTO t VALUES (1, 1.5, '7'), (2, 2.5, 'x')", 'ALTER TABLE t DETACH PARTITION ALL',
      'ALTER TABLE t MODIFY COLUMN d Decimal(18, 2), MODIFY COLUMN s UInt16',
    ]) await engine.execute(sql);
    await assert.rejects(engine.execute('ALTER TABLE t ATTACH PARTITION ALL'), { name: 'ClickHouseError', message: /Cannot parse string 'x' as UInt16/ });
    assert.deepEqual(await rows(engine, 'SELECT count() AS c FROM t'), [{ c: 0n }]);
    const reopened = await reopen();
    assert.deepEqual(await rows(reopened, "SELECT partition_id FROM system.detached_parts WHERE table = 't' ORDER BY 1"), [{ partition_id: '1' }, { partition_id: '2' }]);
    await reopened.execute('ALTER TABLE t ATTACH PARTITION 1');
    await reopened.execute('ALTER TABLE t MODIFY COLUMN s String');
    await reopened.execute('ALTER TABLE t ATTACH PARTITION 2');
    assert.deepEqual(await rows(await reopen(), 'SELECT k, toString(d) AS d, s FROM t ORDER BY k'), [{ k: 1, d: '1.5', s: '7' }, { k: 2, d: '2.5', s: 'x' }]);
  });
});

test('tables with Nullable keys keep their partitions after a restart', async () => {
  await withStore(async (engine, reopen) => {
    for (const sql of [
      'CREATE TABLE t (k Nullable(UInt32), p Nullable(String)) ENGINE = MergeTree PARTITION BY p ORDER BY k SETTINGS allow_nullable_key = 1',
      "INSERT INTO t VALUES (1, NULL), (NULL, 'a'), (3, NULL)", "INSERT INTO t VALUES (NULL, NULL), (0, 'a')", 'ALTER TABLE t DETACH PARTITION NULL',
    ]) await engine.execute(sql);
    const reopened = await reopen();
    assert.deepEqual(await rows(reopened, 'SELECT * FROM t ORDER BY k'), [{ k: 0, p: 'a' }, { k: null, p: 'a' }]);
    await reopened.execute('ALTER TABLE t ATTACH PARTITION NULL');
    await reopened.execute('OPTIMIZE TABLE t FINAL');
    const last = await reopen();
    assert.deepEqual(await rows(last, 'SELECT k FROM t WHERE p IS NULL'), [{ k: 1 }, { k: 3 }, { k: null }]);
    assert.deepEqual(await rows(last, "SELECT partition, rows FROM system.parts WHERE table = 't' AND active ORDER BY 1"),
      [{ partition: 'a', rows: 2n }, { partition: 'ᴺᵁᴸᴸ', rows: 3n }]);
  });
});

test('rows that a TTL rule has grouped are not grouped again after a restart', async () => {
  await withStore(async (engine, reopen) => {
    for (const sql of [
      'CREATE TABLE g (k UInt32, d Date, x UInt64, c UInt64) ENGINE = MergeTree ORDER BY k ' +
        'TTL d + INTERVAL 1 DAY GROUP BY k SET x = sum(x) + 1, c = count()',
      "INSERT INTO g VALUES (1, '2020-01-01', 10, 1), (1, '2020-01-02', 20, 1), (2, '2020-01-02', 5, 1), (2, '2100-01-01', 7, 1)",
    ]) await engine.execute(sql);
    const grouped = [{ k: 1, x: 31n, c: 2n }, { k: 2, x: 6n, c: 1n }, { k: 2, x: 7n, c: 1n }];
    const read = (from) => rows(from, 'SELECT k, x, c FROM g ORDER BY k, x');
    for (let round = 0; round < 100 && (await read(engine)).length !== 3; round += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(await read(engine), grouped);
    const text = await createText(engine, 'g');
    assert.match(text, /GROUP BY k SET x = sum\(x\) \+ 1, c = count\(\)/);
    const reopened = await reopen();
    // New rows make the server look at all parts again.
    await reopened.execute("INSERT INTO g VALUES (3, '2100-01-01', 1, 1)");
    await reopened.execute('ALTER TABLE g RENAME COLUMN d TO day');
    await reopened.execute('ALTER TABLE g UPDATE c = c + 10 WHERE k = 1 SETTINGS mutations_sync = 2');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.deepEqual(await read(reopened), [{ k: 1, x: 31n, c: 12n }, ...grouped.slice(1), { k: 3, x: 1n, c: 1n }]);
    assert.equal(await createText(reopened, 'g'), text.replace('`d`', '`day`').replace('TTL d', 'TTL day'));
  });
});
