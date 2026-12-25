import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { splitInputInsertText, splitInsertText } from '../dist/protocol/formats/input/insert-text.js';

const WINDOW = 'SETTINGS non_replicated_deduplication_window=100';

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-insert-deduplication-'));
  const store = new MergeTreeStore(root);
  try {
    await store.open();
    const engine = new ClickHouseEngine(store);
    const run = (sql, settings = {}, data) => engine.execute(sql, {
      ...(data === undefined ? {} : { inputData: data }),
      querySettings: Object.entries(settings).map(([name, value]) => ({ name, value: String(value), important: true })),
    });
    /** How often each value is stored. */
    const counts = async (table, column = 'k') => Object.fromEntries((await run(`SELECT ${column} AS v, count() AS c FROM ${table} GROUP BY v ORDER BY v`))
      .rows.map((row) => [String(row.v), Number(row.c)]));
    await action({ run, counts });
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('an INSERT is known by the columns that it names', () => withEngine(async ({ run }) => {
  await run(`CREATE TABLE t (k UInt32, v UInt32 DEFAULT 7, m UInt32 MATERIALIZED k + 1) ENGINE = MergeTree ORDER BY k ${WINDOW}`);
  // The number of rows after each statement is the one of ClickHouse 26.10.
  for (const [sql, expected] of [
    ['INSERT INTO t FORMAT JSONEachRow {"k":1}', 1], ['INSERT INTO t FORMAT JSONEachRow {"v":7,"k":1}', 1],
    ['INSERT INTO t VALUES (1, DEFAULT)', 1], ['INSERT INTO t VALUES (1, 7)', 1],
    ['INSERT INTO t (k) VALUES (1)', 2], ['INSERT INTO t (* EXCEPT v) VALUES (1)', 2],
    ['INSERT INTO t (k, v) VALUES (1, 7)', 2], ['INSERT INTO t (v, k) VALUES (7, 1)', 3],
    ['INSERT INTO t SELECT 1 AS k, 7 AS v ORDER BY ALL', 3], ['INSERT INTO t (k) SELECT 1 ORDER BY ALL', 3],
    ['INSERT INTO t VALUES (1, 7), (2, 7)', 5], ['INSERT INTO t VALUES (2, 7), (1, 7)', 7], ['INSERT INTO t VALUES (2, 7)', 8],
  ]) {
    const [statement, data] = sql.split(/(?<=FORMAT JSONEachRow) /);
    await run(statement, {}, data);
    assert.equal(Number((await run('SELECT count() AS c FROM t')).rows[0].c), expected, sql);
  }
}));

test('values that JSON cannot tell apart are different inserts', () => withEngine(async ({ run }) => {
  await run(`CREATE TABLE t (f Nullable(Float64)) ENGINE = MergeTree ORDER BY tuple() ${WINDOW}`);
  for (const value of ['nan', 'inf', '-inf', 'NULL', '0', '-0.']) for (let i = 0; i < 2; i++) await run(`INSERT INTO t VALUES (${value})`);
  assert.equal(Number((await run('SELECT count() AS c FROM t')).rows[0].c), 6);
}));

test('INSERT SELECT is deduplicated only if the query is repeatable or has a token', () => withEngine(async ({ run, counts }) => {
  await run(`CREATE TABLE t (k UInt32) ENGINE = MergeTree ORDER BY k ${WINDOW}`);
  const twice = async (sql, settings) => { await run(sql, settings); await run(sql, settings); };
  await twice('INSERT INTO t SELECT 1');
  await twice('INSERT INTO t SELECT 2 AS k ORDER BY k');
  await twice('INSERT INTO t SELECT 3 AS k ORDER BY ALL');
  await twice('INSERT INTO t (SELECT 4 AS k ORDER BY ALL)');
  await twice('INSERT INTO t SELECT 5 AS k UNION ALL SELECT 5 ORDER BY ALL');
  await twice('INSERT INTO t SELECT 6', { insert_deduplication_token: 'six' });
  await twice('INSERT INTO t SELECT 7 AS k ORDER BY ALL', { deduplicate_insert_select: 'disable' });
  await twice('INSERT INTO t SELECT 8', { deduplicate_insert_select: 'enable_even_for_bad_queries' });
  await twice('INSERT INTO t SELECT 9 AS k ORDER BY ALL', { deduplicate_insert: 'disable' });
  await twice('INSERT INTO t SELECT 10 AS k ORDER BY ALL', { deduplicate_insert: 'disable', deduplicate_insert_select: 'force_enable' });
  await assert.rejects(run('INSERT INTO t SELECT 11', { deduplicate_insert_select: 'force_enable' }), { code: 764 });
  assert.deepEqual(await counts('t'), { 1: 2, 2: 2, 3: 1, 4: 1, 5: 4, 6: 1, 7: 2, 8: 1, 9: 2, 10: 1 });
}));

test('settings turn the deduplication of an INSERT off', () => withEngine(async ({ run, counts }) => {
  await run(`CREATE TABLE t (k UInt32) ENGINE = MergeTree ORDER BY k ${WINDOW}`);
  const older = { deduplicate_insert: 'backward_compatible_choice' };
  for (const [k, settings] of [
    [1, {}], [2, { insert_deduplicate: 0 }], [3, { deduplicate_insert: 'disable' }], [4, { deduplicate_insert: 'disable', insert_deduplication_token: 'x' }],
    [5, { ...older, async_insert: 0 }], [6, { ...older, async_insert: 0, insert_deduplicate: 0 }], [7, older], [8, { ...older, async_insert_deduplicate: 1 }],
  ]) for (let i = 0; i < 2; i++) await run(`INSERT INTO t VALUES (${k})`, settings);
  assert.deepEqual(await counts('t'), { 1: 1, 2: 1, 3: 2, 4: 2, 5: 1, 6: 2, 7: 2, 8: 1 });
  await run('INSERT INTO t VALUES (3)');
  await run('INSERT INTO t VALUES (3)');
  assert.equal((await counts('t'))[3], 3, 'an insert without deduplication is not remembered');
}));

test('blocks of one large INSERT SELECT can be equal', () => withEngine(async ({ run, counts }) => {
  await run(`CREATE TABLE t (k UInt8, s String CODEC(LZ4)) ENGINE = MergeTree ORDER BY k ${WINDOW}`);
  // Each row has 1 MB, so there are several blocks.
  const sql = "INSERT INTO t SELECT toUInt8(1) AS k, repeat('x', 1000000) AS s FROM numbers(140) ORDER BY ALL";
  await run(sql);
  await run(sql);
  assert.deepEqual(await counts('t'), { 1: 140 });
}));

for (const source of ['Null', 'MergeTree ORDER BY k', `MergeTree ORDER BY k ${WINDOW}`]) {
  test(`a materialized view knows the INSERT into its source: ${source}`, () => withEngine(async ({ run, counts }) => {
    await run(`CREATE TABLE a (k UInt32) ENGINE = MergeTree ORDER BY k ${WINDOW}`);
    await run(`CREATE TABLE b (k UInt32) ENGINE = MergeTree ORDER BY k ${WINDOW}`);
    await run(`CREATE TABLE s (k UInt32, v UInt32) ENGINE = ${source}`);
    await run('CREATE MATERIALIZED VIEW one TO a AS SELECT toUInt32(count()) AS k FROM s');
    await run('CREATE MATERIALIZED VIEW two TO a AS SELECT toUInt32(count()) AS k FROM s');
    await run('CREATE MATERIALIZED VIEW next TO b AS SELECT toUInt32(1) AS k FROM a');
    const check = async (expected, message) => {
      assert.deepEqual([await counts('a'), await counts('b')], [{ 1: expected }, { 1: expected }], message);
    };
    await run('INSERT INTO s VALUES (1, 1)');
    await check(2, 'both views have the same result, and both rows count');
    await run('INSERT INTO s VALUES (1, 1)');
    await check(2, 'the same insert');
    await run('INSERT INTO s VALUES (1, 2)');
    await check(4, 'another insert with the same result');
    await run('INSERT INTO s SELECT 1, 1');
    await run('INSERT INTO s SELECT 1, 1');
    await check(8, 'INSERT SELECT');
    for (const v of [5, 6]) await run(`INSERT INTO s VALUES (1, ${v})`, { insert_deduplication_token: 'x' });
    await check(10, 'the same token');
    for (let i = 0; i < 2; i++) await run('INSERT INTO s VALUES (1, 8)', { deduplicate_blocks_in_dependent_materialized_views: 0 });
    await check(14, 'without deduplication in views');
  }));
}

test('a repeated INSERT fills a view that has failed before', () => withEngine(async ({ run, counts }) => {
  await run(`CREATE TABLE s (k UInt32) ENGINE = MergeTree ORDER BY k ${WINDOW}`);
  await run(`CREATE TABLE a (k UInt32) ENGINE = MergeTree ORDER BY k ${WINDOW}`);
  await run(`CREATE TABLE b (k UInt32, CONSTRAINT small CHECK k < 5) ENGINE = MergeTree ORDER BY k ${WINDOW}`);
  await run('CREATE MATERIALIZED VIEW first TO a AS SELECT k FROM s');
  await run('CREATE MATERIALIZED VIEW second TO b AS SELECT k FROM s');
  await assert.rejects(run('INSERT INTO s VALUES (7)'));
  await run('ALTER TABLE b DROP CONSTRAINT small');
  await run('INSERT INTO s VALUES (7)');
  assert.deepEqual([await counts('s'), await counts('a'), await counts('b')], [{ 7: 1 }, { 7: 1 }, { 7: 1 }]);
}));

test('the inserts of a removed partition are forgotten, even if it was empty', () => withEngine(async ({ run }) => {
  await run(`CREATE TABLE t (p UInt8) ENGINE = MergeTree PARTITION BY p ORDER BY p ${WINDOW}`);
  const count = async (p) => Number((await run(`SELECT count() AS c FROM t WHERE p = ${p}`)).rows[0].c);
  for (const command of ['ALTER TABLE t DROP PARTITION 1', "ALTER TABLE t DROP PARTITION ID '1'", 'ALTER TABLE t DETACH PARTITION 1', 'ALTER TABLE t DROP PARTITION ALL', 'TRUNCATE TABLE t']) {
    await run('INSERT INTO t VALUES (1), (2)');
    await run('ALTER TABLE t DELETE WHERE p = 1', { mutations_sync: 2 });
    await run('INSERT INTO t VALUES (1), (2)');
    assert.equal(await count(1), 0, `${command}: DELETE alone does not forget the insert`);
    await run(command);
    await run('INSERT INTO t VALUES (1), (2)');
    assert.deepEqual([await count(1), await count(2)], [1, 1], command);
    await run('TRUNCATE TABLE t');
  }
}));

test('the query of an INSERT can be in parentheses or start with FROM', () => withEngine(async ({ run }) => {
  await run('CREATE TABLE t (k UInt32, `select` UInt32 DEFAULT 0) ENGINE = Memory');
  for (const [sql, expected] of [
    ['INSERT INTO t (k) (SELECT 1)', [1]], ['INSERT INTO t (SELECT 1, 2)', [1]], ['INSERT INTO t ((SELECT 1, 2))', [1]],
    ['INSERT INTO t (SELECT 1, 2) UNION ALL (SELECT 3, 4)', [1, 3]], ['INSERT INTO t (WITH 5 AS x SELECT x, x)', [5]],
    ['INSERT INTO t FROM numbers(2) SELECT number, 0', [0, 1]], ['INSERT INTO t (`select`, k) VALUES (1, 2)', [2]],
    ['INSERT INTO t SELECT 1, 2 FORMAT Null', [1]],
  ]) {
    await run('TRUNCATE TABLE t');
    await run(sql);
    assert.deepEqual((await run('SELECT k FROM t ORDER BY k')).rows.map((row) => Number(row.k)), expected, sql);
  }
}));

test('the data for the function input starts right after the format', () => {
  const split = (text) => {
    const result = splitInputInsertText(Buffer.from(text));
    return result && [result.sql, result.format, result.data.toString()];
  };
  const query = "INSERT INTO t SELECT * FROM input('k UInt32') FORMAT Values";
  assert.deepEqual(split(`${query} (1),(2)`), [query, 'Values', '(1),(2)']);
  assert.deepEqual(split(`${query}\n\n(1)`), [query, 'Values', '\n(1)']);
  const parenthesized = "INSERT INTO t (SELECT * FROM input('a String')) SETTINGS max_threads=1 FORMAT TSV";
  assert.deepEqual(split(`${parenthesized}\r\na\n`), [parenthesized, 'TSV', 'a\n']);
  // Such text in the data of another INSERT means nothing.
  const values = "INSERT INTO t VALUES ('x') ('SELECT input() FORMAT TSV')";
  assert.equal(split(values), undefined);
  assert.equal(splitInsertText(Buffer.from(values)).data.toString(), " ('x') ('SELECT input() FORMAT TSV')");
  assert.equal(split('SELECT 1 FORMAT TSV'), undefined);
});

test('settings that are one of a few words refuse other words', () => withEngine(async ({ run }) => {
  await assert.rejects(run('SELECT 1', { deduplicate_insert: 'nope' }), (error) => error.code === 36 && error.message.includes(
    "Unexpected value of DeduplicateInsertMode: 'nope'. Must be one of ['disable', 'enable', 'backward_compatible_choice']: while setting 'deduplicate_insert' to value 'nope'"));
  await assert.rejects(run("SELECT 1 SETTINGS join_algorithm='hash,nope'"), { code: 418 });
  await assert.rejects(run("SET totals_mode='BEFORE_HAVING'"), { code: 213 });
  await assert.rejects(run("SELECT 1 SETTINGS insert_quorum='nope'"), { code: 27 });
  await run("SELECT 1 SETTINGS join_algorithm='hash, direct', insert_quorum='auto', load_balancing='in_order'");
}));
