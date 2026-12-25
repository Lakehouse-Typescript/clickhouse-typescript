import assert from 'node:assert/strict';
import { readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { waitFor, withCluster } from './helpers/replicas.mjs';

const ENGINE = (name) => `ENGINE = ReplicatedMergeTree('/tables/t', '${name}') PARTITION BY p ORDER BY k`;
const COLUMNS = '(p UInt8, k UInt64, v UInt32, INDEX i v TYPE minmax)';
const create = (replica, columns = COLUMNS) => replica.run(`CREATE TABLE t ${columns} ${ENGINE(replica.name)}`);
const number = async (replica, sql) => Number(Object.values((await replica.rows(sql))[0])[0]);
const definition = async (replica) => (await replica.rows('SHOW CREATE TABLE t'))[0].statement.replace(/'\/tables\/t', '\w+'/, '');
const parts = (replica) => replica.rows("SELECT name FROM system.parts WHERE table = 't' AND active ORDER BY name");

async function pair(cluster) {
  const members = [await cluster.add('a'), await cluster.add('b')];
  for (const member of members) await create(member);
  await members[0].run('INSERT INTO t VALUES (1, 1, 10), (1, 2, 20), (2, 3, 30)');
  await cluster.waitForSame('SELECT * FROM t ORDER BY k', ...members);
  return members;
}

test('all replicas make the same changes of columns, indexes and keys', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  const check = async (statement, member, columns, expected) => {
    await member.run(`ALTER TABLE t ${statement} SETTINGS alter_sync = 2`);
    for (const replica of [a, b]) {
      assert.deepEqual((await replica.rows(`SELECT ${columns} FROM t ORDER BY k`)).map((row) => Object.values(row)), expected, `${statement} on ${replica.name}`);
    }
    assert.equal(await definition(a), await definition(b));
  };
  await check('ADD COLUMN w UInt64 DEFAULT v * 2 AFTER v', a, '*', [[1, 1n, 10, 20n], [1, 2n, 20, 40n], [2, 3n, 30, 60n]]);
  await check("MODIFY COLUMN v Int64 COMMENT 'wide'", b, 'v, w', [[10n, 20n], [20n, 40n], [30n, 60n]]);
  await check('RENAME COLUMN w TO x, ADD COLUMN s String', a, 'x, s', [[20n, ''], [40n, ''], [60n, '']]);
  await check('MODIFY COLUMN x String', b, 'x', [['20'], ['40'], ['60']]);
  await check('DROP INDEX i, ADD INDEX i x TYPE set(10), ADD CONSTRAINT c CHECK v < 1000', a, 'k', [[1n], [2n], [3n]]);
  for (const replica of [a, b]) {
    assert.equal(await number(replica, "SELECT count() FROM t WHERE x = '40'"), 1);
    await assert.rejects(replica.run("INSERT INTO t VALUES (1, 9, 5000, '', '')"), /violated/);
  }
  await check('MATERIALIZE INDEX i', b, 'k', [[1n], [2n], [3n]]);
  await check('CLEAR INDEX i', a, 'k', [[1n], [2n], [3n]]);
  await check('CLEAR COLUMN x IN PARTITION 1', b, 'x', [['20'], ['40'], ['60']]);
  await check("MODIFY COLUMN s DEFAULT 'new'", a, 's', [['new'], ['new'], ['new']]);
  await check('MATERIALIZE COLUMN s', a, 's', [['new'], ['new'], ['new']]);
  await check("MODIFY COLUMN s DEFAULT 'newer'", a, 's', [['new'], ['new'], ['new']]);
  await check('ADD COLUMN z UInt8, MODIFY ORDER BY (k, z)', b, 'z', [[0], [0], [0]]);
  await check('DROP INDEX i, DROP COLUMN x', a, '*', [[1, 1n, 10n, 'new', 0], [1, 2n, 20n, 'new', 0], [2, 3n, 30n, 'new', 0]]);
  await b.run("INSERT INTO t VALUES (3, 4, 40, 'last', 1)");
  const rows = await cluster.waitForSame('SELECT k, v, s FROM t ORDER BY k', a, b);
  assert.deepEqual(rows.at(-1), [4n, 40n, 'last']);
}));

test('settings and comments stay on one replica', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  await a.run('ALTER TABLE t MODIFY SETTING merge_with_ttl_timeout = 77');
  await a.run("ALTER TABLE t MODIFY COMMENT 'mine'");
  await a.run("ALTER TABLE t COMMENT COLUMN v 'value'");
  assert.match(await definition(a), /`v` UInt32 COMMENT 'value'[^]*merge_with_ttl_timeout = 77\s+COMMENT 'mine'/);
  assert.doesNotMatch(await definition(b), /COMMENT|77/);
  await b.run('ALTER TABLE t ADD COLUMN n UInt8 SETTINGS alter_sync = 2');
  assert.match(await definition(a), /`n` UInt8[^]*merge_with_ttl_timeout = 77\s+COMMENT 'mine'/);
}));

test('a replica that was off or is new gets the changes of the table', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  await b.stop();
  await a.run('INSERT INTO t VALUES (1, 4, 40)');
  await a.run('ALTER TABLE t MODIFY COLUMN v String, ADD COLUMN w UInt8 DEFAULT 5');
  await a.run("INSERT INTO t VALUES (2, 5, 'text', 6)");
  await a.run('ALTER TABLE t DROP COLUMN w, DROP INDEX i');
  await a.run('ALTER TABLE t ADD COLUMN w String');
  await a.run("INSERT INTO t VALUES (2, 6, 'more', 'w')");
  await a.run('ALTER TABLE t ADD INDEX i w TYPE minmax');
  const expected = [[1n, '10', ''], [2n, '20', ''], [3n, '30', ''], [4n, '40', ''], [5n, 'text', ''], [6n, 'more', 'w']];
  await b.start();
  assert.deepEqual(await cluster.waitForSame('SELECT k, v, w FROM t ORDER BY k', a, b), expected);
  await waitFor(async () => await definition(b) === await definition(a), 'the definitions are equal');
  assert.equal(await number(b, "SELECT count() FROM t WHERE w = 'w'"), 1);

  const late = await cluster.add('late');
  await assert.rejects(create(late), /does not match/);
  await create(late, '(p UInt8, k UInt64, v String, w String, INDEX i w TYPE minmax)');
  assert.deepEqual(await cluster.waitForSame('SELECT k, v, w FROM t ORDER BY k', a, late), expected);
  await late.run("INSERT INTO t VALUES (3, 7, 'late', 'x')");
  await cluster.waitForSame('SELECT k, v, w FROM t ORDER BY k', a, b, late);
  for (const replica of [b, late]) {
    await replica.stop();
    await replica.start();
  }
  assert.equal((await cluster.waitForSame('SELECT k, v, w FROM t ORDER BY k', a, b, late)).length, 7);
  assert.deepEqual(cluster.warnings, []);
}));

test('an INSERT into a replica that is behind waits for the new definition', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  await b.run('SYSTEM STOP REPLICATION QUEUES t');
  await a.run('ALTER TABLE t ADD COLUMN w UInt8');
  await assert.rejects(b.run('INSERT INTO t (p, k, v) VALUES (1, 7, 70)'), /waiting for the replication queue/);
  await b.run('SYSTEM START REPLICATION QUEUES t');
  await b.run('INSERT INTO t (p, k, v) VALUES (1, 7, 70)');
  assert.deepEqual((await cluster.waitForSame('SELECT k, w FROM t ORDER BY k', a, b)).at(-1), [7n, 0]);
}));

test('changes from all replicas at the same time come one after the other', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  const c = await cluster.add('c');
  await create(c);
  const members = [a, b, c];
  await Promise.all(members.flatMap((member, index) => [
    member.run(`ALTER TABLE t ADD COLUMN c${index} UInt8 DEFAULT ${index}`),
    member.run(`INSERT INTO t (p, k, v) VALUES (${index}, ${100 + index}, 1)`),
    member.run(`ALTER TABLE t UPDATE v = v + 1 WHERE k = 1 SETTINGS mutations_sync = 1`),
  ]));
  const rows = await cluster.waitForSame('SELECT k, v, c0, c1, c2 FROM t ORDER BY k', ...members);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows[0], [1n, 13, 0, 1, 2]);
  assert.equal(new Set(await Promise.all(members.map(definition))).size, 1);
}));

test('all replicas drop, detach, attach and replace partitions', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  const rows = 'SELECT p, k FROM t ORDER BY k';
  const detached = async (replica) => (await replica.rows("SELECT name FROM system.detached_parts WHERE table = 't' ORDER BY name")).length;
  await a.run('ALTER TABLE t DROP PARTITION 1 SETTINGS alter_sync = 2');
  assert.deepEqual(await cluster.waitForSame(rows, a, b), [[2, 3n]]);
  // The rows of the partition can come back, and the others are still known.
  await b.run('INSERT INTO t VALUES (1, 1, 10), (1, 2, 20), (2, 3, 30)');
  assert.deepEqual(await cluster.waitForSame(rows, a, b), [[1, 1n], [1, 2n], [2, 3n]]);

  await b.run('ALTER TABLE t DETACH PARTITION 1 SETTINGS alter_sync = 2');
  assert.deepEqual(await cluster.waitForSame(rows, a, b), [[2, 3n]]);
  assert.deepEqual([await detached(a), await detached(b)], [1, 1]);
  await a.run('ALTER TABLE t ATTACH PARTITION 1 SETTINGS alter_sync = 2');
  assert.deepEqual(await cluster.waitForSame(rows, a, b), [[1, 1n], [1, 2n], [2, 3n]]);
  assert.deepEqual([await detached(a), await detached(b)], [0, 0]);

  await a.run('CREATE TABLE source (p UInt8, k UInt64, v UInt32, INDEX i v TYPE minmax) ENGINE = MergeTree PARTITION BY p ORDER BY k');
  await a.run('INSERT INTO source VALUES (1, 50, 1), (2, 60, 1)');
  await a.run('ALTER TABLE t REPLACE PARTITION 1 FROM source SETTINGS alter_sync = 2');
  await a.run('ALTER TABLE t ATTACH PARTITION 2 FROM source SETTINGS alter_sync = 2');
  assert.deepEqual(await cluster.waitForSame(rows, a, b), [[2, 3n], [1, 50n], [2, 60n]]);
  const [part] = await parts(b);
  await b.run(`ALTER TABLE t DROP PART '${part.name}' SETTINGS alter_sync = 2`);
  assert.deepEqual(await cluster.waitForSame(rows, a, b), [[2, 3n], [2, 60n]]);

  await b.run('TRUNCATE TABLE t');
  assert.deepEqual(await cluster.waitForSame(rows, a, b), []);
  await a.run('INSERT INTO t VALUES (1, 1, 10), (1, 2, 20), (2, 3, 30)');
  assert.equal((await cluster.waitForSame(rows, a, b)).length, 3);
}));

test('an ATTACH waits for the DETACH before it', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  const rows = 'SELECT p, k FROM t ORDER BY k';
  await b.run('SYSTEM STOP FETCHES t');
  await a.run('INSERT INTO t VALUES (3, 4, 40)');
  const [{ name, path }] = await a.rows("SELECT name, path FROM system.parts WHERE table = 't' AND active AND partition = '3'");
  await a.run('ALTER TABLE t DETACH PARTITION 1');
  await a.run('ALTER TABLE t ATTACH PARTITION 1');
  // The first entry of the queue fails for a while.
  await rename(path, `${path.replace(/\/$/, '')}.away`);
  await b.run('SYSTEM START FETCHES t');
  const tries = () => number(b, `SELECT max(num_tries) FROM system.replication_queue WHERE new_part_name = '${name}'`);
  await waitFor(async () => {
    const keys = (await b.rows(rows)).map(({ k }) => k);
    assert.equal(new Set(keys).size, keys.length, `rows are there twice: ${keys}`);
    return await tries() >= 3;
  }, 'the fetch has failed several times');
  await rename(`${path.replace(/\/$/, '')}.away`, path);
  assert.deepEqual(await cluster.waitForSame(rows, a, b), [[1, 1n], [1, 2n], [2, 3n], [3, 4n]]);
}));

test('a replica that is behind detaches the rows as they were at the DETACH', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  const rows = 'SELECT p, k, v FROM t ORDER BY k';
  const detached = async (replica) => (await replica.rows("SELECT name FROM system.detached_parts WHERE table = 't' ORDER BY name")).map(({ name }) => name);
  const directory = join(cluster.root, 'a', 'default', 't');

  await b.run('SYSTEM STOP FETCHES t');
  await a.run('ALTER TABLE t UPDATE v = v + 1 WHERE p = 1 SETTINGS mutations_sync = 1');
  await a.run('ALTER TABLE t DETACH PARTITION 1');
  const [name] = await detached(a);
  await waitFor(async () => !(await readdir(directory)).includes(name), 'the table has no other files of the part');
  await b.run('SYSTEM START FETCHES t');
  await b.run('SYSTEM SYNC REPLICA t');
  assert.deepEqual(await detached(b), [name]);
  await b.run('ALTER TABLE t ATTACH PARTITION 1 SETTINGS alter_sync = 2');
  await a.run('ALTER TABLE t ATTACH PARTITION 1 SETTINGS alter_sync = 2');
  assert.deepEqual(await cluster.waitForSame(rows, a, b), [[1, 1n, 11], [1, 2n, 21], [2, 3n, 30]]);

  // Nothing stays behind if the rows have come back in the meantime.
  await b.run('SYSTEM STOP FETCHES t');
  await a.run('ALTER TABLE t UPDATE v = v + 1 WHERE p = 1 SETTINGS mutations_sync = 1');
  await a.run('ALTER TABLE t DETACH PARTITION 1');
  await a.run('ALTER TABLE t ATTACH PARTITION 1');
  await waitFor(async () => (await readdir(directory)).filter((entry) => entry.startsWith('1_')).length === 1, 'the former parts are gone');
  await b.run('SYSTEM START FETCHES t');
  await b.run('SYSTEM SYNC REPLICA t');
  assert.deepEqual(await detached(b), []);
  assert.deepEqual(await cluster.waitForSame(rows, a, b), [[1, 1n, 12], [1, 2n, 22], [2, 3n, 30]]);
}));

test('a change without an answer of Keeper is made everywhere or nowhere', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  let column = 0;
  for (const type of ['String', 'Int64']) {
    for (const statement of ['ADD COLUMN', 'MODIFY COLUMN', 'DROP PARTITION', 'DETACH PARTITION']) {
      column += 1;
      await a.run(`INSERT INTO t (p, k, v) VALUES (7, ${1000 + column}, 1)`);
      await cluster.waitForSame('SELECT count() FROM t', a, b);
      cluster.keeper.loseAnswer('multi');
      const command = statement === 'ADD COLUMN' ? `ADD COLUMN c${column} UInt8` : statement === 'MODIFY COLUMN'
        ? `MODIFY COLUMN v ${type}` : `${statement} 7`;
      await a.run(`ALTER TABLE t ${command}`).catch(() => undefined);
      await a.run(`INSERT INTO t (p, k, v) VALUES (8, ${2000 + column}, 1)`);
      await cluster.waitForSame('SELECT * FROM t ORDER BY k', a, b);
      await waitFor(async () => await definition(a) === await definition(b), 'the definitions are equal');
    }
  }
}));

test('a crash between the log and the table does not lose a change', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  // The log has the change, but the server stops before it can write its own files.
  const write = a.store.finishAlteration;
  a.store.finishAlteration = () => Promise.reject(new Error('crash'));
  await assert.rejects(a.run('ALTER TABLE t MODIFY COLUMN v String'), /crash/);
  a.store.finishAlteration = write;
  await a.stop();
  await a.start();
  await a.run("INSERT INTO t VALUES (1, 8, 'text')");
  assert.deepEqual((await cluster.waitForSame('SELECT k, v FROM t ORDER BY k', a, b)).at(-1), [8n, 'text']);
  assert.equal(await definition(a), await definition(b));
  const files = await readdir(join(cluster.root, 'a', 'default', 't')).catch(() => []);
  assert.ok(!files.includes('alteration.json'));
}));

test('replicas know the inserts of each other, also under another name', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  await b.run("CREATE TABLE renamed (k UInt64) ENGINE = ReplicatedMergeTree('/tables/two', 'b') ORDER BY k");
  await a.run("CREATE TABLE two (k UInt64) ENGINE = ReplicatedMergeTree('/tables/two', 'a') ORDER BY k");
  await a.run('INSERT INTO two VALUES (1), (2)');
  await b.run('INSERT INTO renamed VALUES (1), (2)');
  await b.run('SYSTEM SYNC REPLICA renamed');
  assert.equal(await number(b, 'SELECT count() FROM renamed'), 2);
  await b.run('INSERT INTO t VALUES (1, 1, 10), (1, 2, 20), (2, 3, 30)');
  assert.equal(await number(b, 'SELECT count() FROM t'), 3);
}));

test('OPTIMIZE takes all its clauses on a replicated table', () => withCluster(async (cluster) => {
  const [a, b] = await pair(cluster);
  for (const value of [11, 12]) await a.run(`INSERT INTO t VALUES (1, 1, ${value}), (2, 3, ${value})`);
  const counts = "SELECT partition, count() AS n FROM system.parts WHERE table = 't' AND active GROUP BY partition ORDER BY partition";
  await a.run('OPTIMIZE TABLE t PARTITION 1 FINAL SETTINGS alter_sync = 2');
  assert.deepEqual(await cluster.waitForSame(counts, a, b), [['1', 1n], ['2', 3n]]);
  await b.run('OPTIMIZE TABLE t FINAL DEDUPLICATE BY p, k SETTINGS alter_sync = 2');
  assert.deepEqual(await cluster.waitForSame('SELECT p, k FROM t ORDER BY k', a, b), [[1, 1n], [1, 2n], [2, 3n]]);
  // Two replicas that want to merge at the same time come one after the other.
  await Promise.all([a, b].map((member) => member.run('OPTIMIZE TABLE t FINAL SETTINGS optimize_throw_if_noop = 1')));
}));

test('tables without replicas remember inserts for each partition', () => withCluster(async (cluster) => {
  const a = await cluster.add('a');
  await a.run('CREATE TABLE d (p UInt8, v UInt32) ENGINE = MergeTree PARTITION BY p ORDER BY v SETTINGS non_replicated_deduplication_window = 100');
  const insert = async (values, expected) => {
    await a.run(`INSERT INTO d VALUES ${values}`);
    assert.deepEqual((await a.rows('SELECT p, count() AS n FROM d GROUP BY p ORDER BY p')).map((row) => [row.p, Number(row.n)]), expected);
  };
  const both = '(1, 1), (2, 2)';
  await insert(both, [[1, 1], [2, 1]]);
  await insert(both, [[1, 1], [2, 1]]);
  await a.run('ALTER TABLE d DROP PARTITION 1');
  await insert(both, [[1, 1], [2, 1]]);
  // The key belongs to the whole insert.
  await insert('(1, 1), (3, 3)', [[1, 2], [2, 1], [3, 1]]);
  await a.run('TRUNCATE TABLE d');
  await insert(both, [[1, 1], [2, 1]]);
  await a.run('ALTER TABLE d DELETE WHERE 1 SETTINGS mutations_sync = 1');
  await insert(both, []);
}));

test('a statement ON CLUSTER changes a replicated table once and other tables on each server', () => withCluster(async (cluster) => {
  const members = [await cluster.add('a'), await cluster.add('b')];
  const [a, b] = members;
  const run = async (sql) => {
    const { rows } = await a.run(sql);
    assert.equal(rows.length, 2, sql);
  };
  const each = async (sql, expected) => {
    for (const member of members) assert.deepEqual((await member.rows(sql)).map((row) => Object.values(row)), expected, `${sql} on ${member.name}`);
  };
  await run("CREATE TABLE t ON CLUSTER all (p UInt8, k UInt64, v UInt64) ENGINE = ReplicatedMergeTree('/tables/t', '{replica}') PARTITION BY p ORDER BY k");
  await run('CREATE TABLE plain ON CLUSTER all (k UInt64, v UInt64) ENGINE = MergeTree ORDER BY k ' +
    'SETTINGS enable_block_number_column = 1, enable_block_offset_column = 1');
  await a.run('INSERT INTO t VALUES (1, 1, 10), (1, 2, 20), (2, 3, 30)');
  for (const member of members) await member.run('INSERT INTO plain VALUES (1, 10)');
  await b.run('SYSTEM SYNC REPLICA t');

  await run('ALTER TABLE t ON CLUSTER all UPDATE v = v + 1 WHERE 1 SETTINGS mutations_sync = 2');
  await run('ALTER TABLE plain ON CLUSTER all UPDATE v = v + 1 WHERE 1 SETTINGS mutations_sync = 2');
  await each('SELECT k, v FROM t ORDER BY k', [[1n, 11n], [2n, 21n], [3n, 31n]]);
  await each('SELECT k, v FROM plain', [[1n, 11n]]);
  await run('ALTER TABLE t ON CLUSTER all ADD COLUMN w UInt8 DEFAULT 5');
  await run('ALTER TABLE plain ON CLUSTER all ADD COLUMN w UInt8 DEFAULT 5');
  await run('ALTER TABLE t ON CLUSTER all MODIFY SETTING merge_with_ttl_timeout = 77');
  await run("ALTER TABLE t ON CLUSTER all MODIFY COMMENT 'everywhere'");
  for (const member of members) assert.match(await definition(member), /`w` UInt8 DEFAULT 5[^]*merge_with_ttl_timeout = 77\s+COMMENT 'everywhere'/);
  await run('DELETE FROM t ON CLUSTER all WHERE k = 1');
  await run('UPDATE plain ON CLUSTER all SET v = v * 2 WHERE k = 1');
  await each('SELECT k, v FROM plain', [[1n, 22n]]);
  await run('OPTIMIZE TABLE t ON CLUSTER all FINAL');
  await each('SELECT k, v, w FROM t ORDER BY k', [[2n, 21n, 5], [3n, 31n, 5]]);
  await run('ALTER TABLE t ON CLUSTER all DROP PARTITION 1');
  await each('SELECT k FROM t', [[3n]]);
  await assert.rejects(a.run('ALTER TABLE t ON CLUSTER all DROP COLUMN nope'), /nope/);
  await run('TRUNCATE TABLE t ON CLUSTER all');
  await each('SELECT k FROM t', []);

  await run('CREATE TABLE other ON CLUSTER all (k UInt64) ENGINE = Memory');
  await run('EXCHANGE TABLES plain AND other ON CLUSTER all');
  await each('SELECT * FROM plain', []);
  await run('RENAME TABLE other TO kept ON CLUSTER all');
  await run('DETACH TABLE kept ON CLUSTER all');
  for (const member of members) await assert.rejects(member.run('SELECT * FROM kept'), /exist/);
  await run('ATTACH TABLE kept ON CLUSTER all');
  await run("CREATE DICTIONARY d ON CLUSTER all (k UInt64, v UInt64) PRIMARY KEY k SOURCE(CLICKHOUSE(TABLE 'kept')) LAYOUT(FLAT()) LIFETIME(0)");
  await each("SELECT dictGet('d', 'v', 1::UInt64) AS v", [[22n]]);
  await run('DROP DICTIONARY d ON CLUSTER all');
  await run('DROP TABLE kept ON CLUSTER all');
  await run('UNDROP TABLE kept ON CLUSTER all');
  await each('SELECT k FROM kept', [[1n]]);
  await run('SYSTEM RESTART REPLICA ON CLUSTER all t');
  await run('SYSTEM RESTART REPLICAS ON CLUSTER all');
  await run('CREATE DATABASE first ON CLUSTER all');
  await run('RENAME DATABASE first TO second ON CLUSTER all');
  await run('DROP DATABASE second ON CLUSTER all');
  await run('DROP TABLE t ON CLUSTER all SYNC');
  assert.deepEqual(cluster.warnings, []);
}, { hosts: ['a', 'b'] }));

test('statements use the new columns when a table changes under them', () => withCluster(async (cluster) => {
  const a = await cluster.add('a');
  await a.run('CREATE TABLE r (k UInt64, v UInt32, w UInt8 DEFAULT 3) ENGINE = MergeTree ORDER BY k');
  await a.run('INSERT INTO r (k, v) SELECT number, 1 FROM numbers(100)');
  let inserted = 100;
  let isChanging = true;
  const repeat = async (change) => {
    for (let index = 0; isChanging; index += 1) await change(index);
  };
  const changes = async () => {
    for (let round = 0; round < 6; round += 1) {
      for (const change of ['MODIFY COLUMN v String', 'ADD COLUMN x UInt64 DEFAULT 7', 'MODIFY COLUMN v UInt32', 'RENAME COLUMN x TO y', 'DROP COLUMN y']) {
        await a.run(`ALTER TABLE r ${change}`);
      }
    }
    isChanging = false;
  };
  await Promise.all([
    changes(),
    repeat(async (index) => { await a.run(`INSERT INTO r (k, v) VALUES (${1000 + index}, 1)`); inserted += 1; }),
    repeat(async (index) => { await a.run(`INSERT INTO r (k, v) SELECT ${100_000 + index}, 1`); inserted += 1; }),
    repeat((index) => a.run(`ALTER TABLE r UPDATE w = 3 WHERE k = ${index} SETTINGS mutations_sync = 1`)),
    repeat((index) => a.run(`DELETE FROM r WHERE k = ${1_000_000 + index}`)),
  ]);
  const [row] = await a.rows('SELECT count() AS n, uniqExact(k) AS keys, sum(v) AS v, min(w) AS low, max(w) AS high FROM r');
  assert.deepEqual(Object.values(row).map(Number), [inserted, inserted, inserted, 3, 3]);
}));
