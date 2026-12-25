import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { describeError } from '../dist/error-classification.js';
import { parseStatement } from '../dist/sql/parser.js';
import { addInterval, nextSlot } from '../dist/sql/refresh-schedule.js';

async function withServer(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-refresh-'));
  const engines = [];
  const open = async () => {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    engines.push(engine);
    await engine.startReplication();
    return Object.assign(engine, { testStore: store });
  };
  try {
    await run(await open(), open);
  } finally {
    for (const engine of engines) await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

const refreshOf = (clause) => parseStatement(`CREATE MATERIALIZED VIEW v REFRESH ${clause} ENGINE = Memory AS SELECT 1 AS a`).refresh;
const rows = async (engine, sql) => (await engine.execute(sql)).rows;
const value = async (engine, sql) => Object.values((await rows(engine, sql))[0])[0];
const code = async (engine, sql, options) => {
  try {
    await engine.execute(sql, options);
    return 0;
  } catch (error) {
    return describeError(error).code;
  }
};

test('the slots of EVERY are the ones of ClickHouse', () => {
  for (const [clause, last, expected] of [
    ['EVERY 7 MONTH', '2026-12-25T06:00:00Z', '2027-03-01T00:00:00Z'],
    ['EVERY 5 YEAR', '2026-12-25T06:00:00Z', '2030-01-01T00:00:00Z'],
    ['EVERY 24 MONTH', '2026-12-25T06:00:00Z', '2028-01-01T00:00:00Z'],
    ['EVERY 3 QUARTER', '2045-01-01T00:00:00Z', '2045-10-01T00:00:00Z'],
    ['EVERY 5 QUARTER OFFSET 40 DAY', '2026-12-25T06:00:00Z', '2027-08-10T00:00:00Z'],
    ['EVERY 1 YEAR OFFSET 364 DAY', '2026-12-25T06:00:00Z', '2026-12-31T00:00:00Z'],
    ['EVERY 1 YEAR OFFSET 335 DAY', '2026-12-25T06:00:00Z', '2027-12-02T00:00:00Z'],
    ['EVERY 1 YEAR OFFSET 11 MONTH', '2026-12-25T06:00:00Z', '2027-12-01T00:00:00Z'],
    ['EVERY 1 WEEK', '2026-12-25T06:00:00Z', '2026-12-28T00:00:00Z'],
    ['EVERY 2 WEEK OFFSET 1 DAY', '2026-12-25T06:00:00Z', '2026-12-29T00:00:00Z'],
    ['EVERY 5 DAY', '2026-12-25T06:00:00Z', '2026-12-30T00:00:00Z'],
    ['EVERY 3 DAY OFFSET 5 HOUR', '2049-07-01T00:00:00Z', '2049-07-02T05:00:00Z'],
    ['EVERY 7 HOUR', '2026-12-24T01:30:00Z', '2026-12-24T05:00:00Z'],
    ['EVERY 100 MINUTE', '2049-12-31T23:00:00Z', '2049-12-31T23:40:00Z'],
    ['EVERY 100 SECOND', '2049-12-29T05:00:00Z', '2049-12-29T05:01:40Z'],
  ]) assert.equal(new Date(nextSlot(refreshOf(clause), Date.parse(last))).toISOString(), expected.replace('Z', '.000Z'), clause);
  assert.equal(addInterval(Date.parse('2049-12-31T23:00:00Z'), refreshOf('AFTER 3 MONTH').period), Date.parse('2050-03-31T23:00:00Z'));
});

test('a refresh replaces the rows in one step', async () => {
  await withServer(async (engine) => {
    for (const sql of ['CREATE TABLE src (a UInt32) ENGINE = MergeTree ORDER BY a', 'INSERT INTO src SELECT number FROM numbers(500)',
      'CREATE TABLE target (a UInt32) ENGINE = MergeTree ORDER BY a',
      'CREATE MATERIALIZED VIEW own REFRESH EVERY 1 YEAR ENGINE = MergeTree ORDER BY a AS SELECT a FROM src',
      'CREATE MATERIALIZED VIEW memory REFRESH EVERY 1 YEAR ENGINE = Memory AS SELECT a FROM src',
      'CREATE MATERIALIZED VIEW other REFRESH EVERY 1 YEAR TO target AS SELECT a FROM src']) await engine.execute(sql);
    const views = ['own', 'memory', 'other'];
    for (const view of views) await engine.execute(`SYSTEM WAIT VIEW ${view}`);
    let isDone = false;
    const seen = new Set();
    const reader = (async () => {
      while (!isDone) {
        for (const table of ['own', 'memory', 'target']) seen.add(await value(engine, `SELECT count() FROM ${table}`));
        await pause(0);
      }
    })();
    for (let round = 0; round < 5; round += 1) {
      for (const view of views) await engine.execute(`SYSTEM REFRESH VIEW ${view}`);
      for (const view of views) await engine.execute(`SYSTEM WAIT VIEW ${view}`);
    }
    isDone = true;
    await reader;
    assert.deepEqual([...seen], [500n]);
    // A refresh that fails keeps the old rows and leaves nothing behind.
    await engine.execute("ALTER TABLE own MODIFY REFRESH EVERY 1 YEAR SETTINGS refresh_retries = 1, refresh_retry_initial_backoff_ms = 1");
    await engine.execute("ALTER TABLE own MODIFY QUERY SELECT a + throwIf(a = 400) AS a FROM src");
    await engine.execute('SYSTEM REFRESH VIEW own');
    assert.equal(await code(engine, 'SYSTEM WAIT VIEW own'), 730);
    assert.equal(await value(engine, 'SELECT count() FROM own'), 500n);
    assert.deepEqual((await engine.testStore.listTables('default')).toSorted(), ['memory', 'own', 'src', 'target']);
  });
});

test('refreshes go on after a restart', async () => {
  await withServer(async (engine, open) => {
    for (const sql of ['CREATE TABLE log0 (n String) ENGINE = MergeTree ORDER BY n',
      "CREATE MATERIALIZED VIEW e REFRESH EVERY 1 YEAR APPEND TO log0 EMPTY AS SELECT 'e' AS n",
      "CREATE MATERIALIZED VIEW s REFRESH EVERY 1 YEAR APPEND TO log0 AS SELECT 's' AS n", 'SYSTEM WAIT VIEW s', 'SYSTEM STOP VIEW s',
      "CREATE MATERIALIZED VIEW often REFRESH AFTER 1 SECOND APPEND TO log0 EMPTY AS SELECT 'often' AS n",
      'CREATE MATERIALIZED VIEW own REFRESH EVERY 1 YEAR OFFSET 1 DAY ENGINE = MergeTree ORDER BY c AS SELECT count() AS c FROM log0',
      'SYSTEM WAIT VIEW own', 'SYSTEM STOP VIEW often']) await engine.execute(sql);
    const [{ c }] = await rows(engine, 'SELECT c FROM own');
    const texts = async (server) => (await rows(server, "SELECT create_table_query FROM system.tables WHERE database = 'default' ORDER BY name"));
    const before = await texts(engine);
    // What a crash in the middle of a refresh leaves behind.
    const store = engine.testStore;
    await store.addTemporaryTable('default', '_tmp_replace_1');
    await store.createEmptyCopy('default', 'own', '_tmp_replace_1');
    await engine.closeReplication();

    const reopened = await open();
    for (const view of ['e', 's', 'own']) await reopened.execute(`SYSTEM WAIT VIEW ${view}`);
    assert.deepEqual(await texts(reopened), before);
    // As in ClickHouse every view runs after a start, also one that was stopped or created with EMPTY.
    const counts = async () => Object.fromEntries((await rows(reopened, 'SELECT n, count() AS c FROM log0 GROUP BY n')).map((row) => [row.n, row.c]));
    const first = await counts();
    assert.deepEqual([first.e, first.s], [1n, 2n]);
    assert.ok(await value(reopened, 'SELECT c FROM own') >= c);
    await pause(2300);
    const later = await counts();
    assert.deepEqual([later.e, later.s], [1n, 2n]);
    assert.ok(later.often >= (first.often ?? 0n) + 2n, `${first.often} ${later.often}`);
  });
});

test('refreshes can be cancelled and end with their view', async () => {
  await withServer(async (engine) => {
    const slow = 'SELECT max(sipHash64(number)) AS a FROM numbers(1000000000)';
    await engine.execute(`CREATE MATERIALIZED VIEW v REFRESH EVERY 1 YEAR ENGINE = Memory AS ${slow}`);
    const status = () => rows(engine, 'SELECT status, exception, retry FROM system.view_refreshes');
    await pause(50);
    assert.deepEqual(await status(), [{ status: 'Running', exception: '', retry: 0n }]);
    await engine.execute('SYSTEM CANCEL VIEW v');
    assert.equal(await code(engine, 'SYSTEM WAIT VIEW v'), 730);
    assert.deepEqual(await status(), [{ status: 'Scheduled', exception: 'cancelled', retry: 0n }]);
    await engine.execute('SYSTEM REFRESH VIEW v');
    await pause(20);
    await engine.execute('SYSTEM STOP VIEW v');
    assert.equal(await code(engine, 'SYSTEM WAIT VIEW v'), 730);
    assert.deepEqual(await status(), [{ status: 'Disabled', exception: 'cancelled', retry: 0n }]);
    await engine.execute('SYSTEM START VIEW v');
    await engine.execute('SYSTEM REFRESH VIEW v');
    await pause(20);
    await engine.execute('DROP TABLE v');
    assert.deepEqual(await status(), []);
    await pause(100);
    assert.deepEqual(await engine.testStore.listTables('default'), []);
  });
});

test('refreshes use the rights of the definer', async () => {
  await withServer(async (engine) => {
    for (const sql of ['CREATE TABLE src (a UInt32) ENGINE = Memory', 'INSERT INTO src VALUES (1)', "CREATE USER u IDENTIFIED BY 'x'",
      'GRANT SELECT, CREATE ON default.* TO u']) await engine.execute(sql);
    const asUser = { currentUser: 'u' };
    await engine.execute('CREATE MATERIALIZED VIEW v REFRESH EVERY 1 YEAR SETTINGS refresh_retries = 0 ENGINE = Memory AS SELECT a FROM src', asUser);
    await engine.execute('SYSTEM WAIT VIEW v');
    assert.deepEqual(await rows(engine, 'SELECT a FROM v'), [{ a: 1 }]);
    assert.match((await rows(engine, 'SHOW CREATE TABLE v'))[0].statement, /\nDEFINER = u SQL SECURITY DEFINER\n/);
    for (const action of ['REFRESH', 'WAIT', 'STOP']) assert.equal(await code(engine, `SYSTEM ${action} VIEW v`, asUser), 497, action);
    await engine.execute('SYSTEM STOP VIEWS', asUser);
    assert.equal(await value(engine, 'SELECT status FROM system.view_refreshes'), 'Scheduled');
    await engine.execute('REVOKE SELECT ON default.* FROM u');
    await engine.execute('SYSTEM REFRESH VIEW v');
    assert.equal(await code(engine, 'SYSTEM WAIT VIEW v'), 730);
    assert.match(await value(engine, 'SELECT exception FROM system.view_refreshes'), /^Code: 497\./);
    await engine.execute('GRANT SYSTEM VIEWS ON default.* TO u');
    await engine.execute('SYSTEM STOP VIEW v', asUser);
    assert.equal(await value(engine, 'SELECT status FROM system.view_refreshes'), 'Disabled');
  });
});
