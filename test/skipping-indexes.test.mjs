import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withStore(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-skipping-index-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('set and bloom indexes prune equality and IN across granules', async () => {
  await withStore(async (engine) => {
    await engine.execute(
      'CREATE TABLE t (id UInt32, v UInt32, s String, ' +
      'INDEX si v TYPE set(2) GRANULARITY 2, INDEX bi lower(s) TYPE bloom_filter(0.0001) GRANULARITY 1) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2',
    );
    await engine.execute(
      "INSERT INTO t SELECT number, intDiv(number,4), concat('Group',toString(intDiv(number,4))) FROM numbers(24)",
    );
    const select = (condition) => engine.execute('SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
    const ids = (result) => result.rows.map((row) => row.id);
    const expected = (groups) => Array.from({ length: 24 }, (_, id) => id).filter((id) => groups.includes(Math.floor(id / 4)));
    for (const [condition, groups] of [
      ['v=2', [2]], ['v IN (1,4)', [1,4]], ['v>=4', [4,5]], ["lower(s)='group3'", [3]],
      ["lower(s) IN ('group1','group5')", [1,5]], ['v=1 AND lower(s)=\'group4\'', []],
    ]) assert.deepEqual(ids(await select(condition)), expected(groups), condition);
    assert.equal((await select('v=2')).statistics.rowsRead, 4);
    assert.equal((await select('v IN (1,4)')).statistics.rowsRead, 8);
    assert.ok((await select("lower(s)='group3'")).statistics.rowsRead < 24);
    assert.ok((await select('v>=4')).statistics.rowsRead < 24);
    assert.deepEqual((await engine.execute('SELECT * FROM t LIMIT 1')).columns, ['id','v','s']);
    const plan = await engine.execute("EXPLAIN PLAN json=1,indexes=1 SELECT * FROM t WHERE v=2 AND lower(s)='group2'");
    assert.match(plan.rows[0].explain, /bloom_filter/);
    assert.match(plan.rows[0].explain, /set GRANULARITY/);
  });
});

test('set overflow keeps every potentially matching granule', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt32,v UInt32,INDEX ix v TYPE set(2) GRANULARITY 1) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=4');
    await engine.execute('INSERT INTO t SELECT number, if(number<4,number,10) FROM numbers(8)');
    const present = await engine.execute('SELECT id FROM t WHERE v=2 ORDER BY id');
    assert.deepEqual(present.rows, [{ id: 2 }]);
    assert.equal(present.statistics.rowsRead, 4);
    const overflow = await engine.execute('SELECT id FROM t WHERE v=100 ORDER BY id');
    assert.deepEqual(overflow.rows, []);
    assert.equal(overflow.statistics.rowsRead, 4);
    await engine.execute('ALTER TABLE t ADD INDEX unlimited v TYPE set(0) GRANULARITY 1');
    await engine.execute('ALTER TABLE t MATERIALIZE INDEX unlimited SETTINGS mutations_sync=2');
    assert.equal((await engine.execute('SELECT id FROM t WHERE v=100')).statistics.rowsRead, 0);
  });
});

test('expression indexes survive changes, merges and reopening', async () => {
  await withStore(async (engine, root) => {
    await engine.execute('CREATE TABLE t (id UInt32,s String) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
    await engine.execute("INSERT INTO t VALUES (1,'AA'),(2,'AA'),(3,'BB'),(4,'BB')");
    await engine.execute('ALTER TABLE t ADD INDEX ix lower(s) TYPE set(4) GRANULARITY 1');
    await engine.execute("ALTER TABLE t ADD INDEX bx upper(s) TYPE bloom_filter GRANULARITY 1");
    await engine.execute('ALTER TABLE t MATERIALIZE INDEX ix SETTINGS mutations_sync=2');
    await engine.execute('ALTER TABLE t MATERIALIZE INDEX bx');
    await engine.execute("INSERT INTO t VALUES (5,'CC'),(6,'CC')");
    await engine.execute('ALTER TABLE t RENAME COLUMN s TO label');
    const select = (e) => e.execute("SELECT id FROM t WHERE lower(label) IN ('bb','cc') ORDER BY id");
    const expected = [{ id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }];
    const result = await select(engine);
    assert.deepEqual(result.rows, expected);
    assert.equal(result.statistics.rowsRead, 4);
    assert.match((await engine.execute('SHOW CREATE TABLE t')).rows[0].statement, /INDEX ix lower\(label\) TYPE set\(4\)/);
    await engine.execute('OPTIMIZE TABLE t FINAL');
    const reopened = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopened.open();
    const other = new ClickHouseEngine(reopened);
    assert.deepEqual((await select(other)).rows, expected);
    await other.execute('ALTER TABLE t DROP INDEX ix');
    assert.deepEqual((await select(other)).rows, expected);
    assert.deepEqual((await other.execute('SELECT * FROM t LIMIT 1')).columns, ['id','label']);
    await other.execute('ALTER TABLE t DROP INDEX bx');
    await other.execute('ALTER TABLE t DROP INDEX IF EXISTS bx');
    await other.execute('ALTER TABLE t ADD INDEX ix lower(label) TYPE set(4) GRANULARITY 1');
    assert.deepEqual((await select(other)).rows, expected);
  });
});

test('invalid index arguments and expressions leave the table usable', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt32,s String) ENGINE=MergeTree ORDER BY id');
    for (const definition of [
      'id TYPE set', 'id TYPE set(1.5)', 'id TYPE bloom_filter(0)', 'id TYPE bloom_filter(1)',
      'id TYPE minmax(2)', 'missing + 1 TYPE set(2)', 'rand() TYPE set(2)', 'sum(id) TYPE set(2)',
    ]) {
      await assert.rejects(engine.execute('ALTER TABLE t ADD INDEX ix ' + definition + ' GRANULARITY 1'), definition);
    }
    await engine.execute("INSERT INTO t VALUES (1,'x')");
    assert.deepEqual((await engine.execute('SELECT * FROM t')).rows, [{ id: 1, s: 'x' }]);
    await engine.execute('ALTER TABLE t ADD INDEX ix lower(s) TYPE set(2) GRANULARITY 1');
    await engine.execute('ALTER TABLE t ADD INDEX IF NOT EXISTS ix upper(s) TYPE set(2) GRANULARITY 1');
    assert.deepEqual((await engine.execute('SELECT id FROM t WHERE lower(s)=\'x\'')).rows, [{ id: 1 }]);
  });
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('set and bloom query results match ClickHouse', { skip: !binary }, async () => {
  const setup = [
    'CREATE TABLE t (id UInt32,v UInt32,s String,INDEX si v TYPE set(2) GRANULARITY 1,' +
      'INDEX bi lower(s) TYPE bloom_filter(0.01) GRANULARITY 1) ENGINE=MergeTree ORDER BY id ' +
      'SETTINGS index_granularity=2',
    "INSERT INTO t SELECT number,intDiv(number,4),concat('Group',toString(intDiv(number,4))) FROM numbers(24)",
  ];
  const queries = ['v=2', 'v IN (1,4)', 'v>=4', "lower(s)='group3'", "lower(s) IN ('group1','group5')"];
  await withStore(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const sql = [...setup, ...queries.map((condition) => 'SELECT id FROM t WHERE ' + condition + ' ORDER BY id FORMAT JSONEachRow')].join(';');
    const reference = spawnSync(binary, ['local', '--multiquery', '--query', sql], { encoding: 'utf8', timeout: 30000 });
    assert.equal(reference.status, 0, reference.stderr);
    const expected = reference.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).id);
    const actual = [];
    for (const condition of queries) {
      const result = await engine.execute('SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
      actual.push(...result.rows.map((row) => row.id));
    }
    assert.deepEqual(actual, expected);
  });
});

test('array indexes prune has predicates and keep array equality safe', async () => {
  await withStore(async (engine) => {
    for (const type of ['minmax', 'set(4)', 'bloom_filter(0.0001)']) {
      await engine.execute('CREATE TABLE t (id UInt32, arr Array(UInt32), INDEX ix arr TYPE ' + type +
        ' GRANULARITY 1) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
      await engine.execute('INSERT INTO t VALUES (1,[1,1]),(2,[]),(3,[2,3]),(4,[3]),(5,[4]),(6,[])');
      const select = (condition) => engine.execute('SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
      const found = await select('has(arr,3)');
      assert.deepEqual(found.rows, [{ id: 3 }, { id: 4 }], type);
      assert.ok(found.statistics.rowsRead < 6, type);
      assert.deepEqual((await select('has(arr,42)')).rows, [], type);
      assert.deepEqual((await select('arr=[2,3]')).rows, [{ id: 3 }], type);
      assert.deepEqual((await select('arr=[]')).rows, [{ id: 2 }, { id: 6 }], type);
      await engine.execute('ALTER TABLE t ADD INDEX extra arr TYPE set(0) GRANULARITY 2');
      assert.deepEqual((await select('has(arr,4)')).rows, [{ id: 5 }], type);
      await engine.execute('OPTIMIZE TABLE t FINAL');
      await engine.execute('DROP TABLE t');
    }
  });
});

test('tuple indexes prune individual components and tuple equality', async () => {
  await withStore(async (engine, root) => {
    for (const type of ['minmax', 'set(8)', 'bloom_filter(0.0001)']) {
      await engine.execute('CREATE TABLE t (id UInt32,a UInt32,s String, INDEX ix (a,lower(s)) TYPE ' + type +
        ' GRANULARITY 1) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
      await engine.execute("INSERT INTO t VALUES (1,10,'A'),(2,10,'A'),(3,20,'B'),(4,20,'B'),(5,30,'C'),(6,30,'C')");
      const select = (condition) => engine.execute('SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
      const found = await select("lower(s)='b'");
      assert.deepEqual(found.rows, [{ id: 3 }, { id: 4 }], type);
      assert.ok(found.statistics.rowsRead < 6, type);
      assert.deepEqual((await select("(a,lower(s))=(20,'b')")).rows, [{ id: 3 }, { id: 4 }], type);
      assert.deepEqual((await select('a IN (10,30)')).rows, [{ id: 1 }, { id: 2 }, { id: 5 }, { id: 6 }], type);
      await engine.execute('ALTER TABLE t RENAME COLUMN s TO label');
      assert.deepEqual((await select("lower(label)='b'")).rows, [{ id: 3 }, { id: 4 }], type);
      const reopened = new MergeTreeStore(root, { mergeAfterParts: 100 });
      await reopened.open();
      const other = new ClickHouseEngine(reopened);
      assert.deepEqual((await other.execute("SELECT id FROM t WHERE lower(label)='b' ORDER BY id")).rows,
        [{ id: 3 }, { id: 4 }], type);
      await other.execute('ALTER TABLE t DROP INDEX ix');
      await other.execute('DROP TABLE t');
    }
  });
});

test('added indexes are materialized and cleared per partition', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt32,p UInt32,v UInt32) ' +
      'ENGINE=MergeTree PARTITION BY p ORDER BY id SETTINGS index_granularity=2');
    await engine.execute('INSERT INTO t VALUES (1,1,1),(2,1,2),(3,1,3),(4,1,4),' +
      '(5,2,11),(6,2,12),(7,2,13),(8,2,14)');
    await engine.execute('ALTER TABLE t ADD INDEX ix v TYPE set(0) GRANULARITY 1');
    const select = () => engine.execute('SELECT id FROM t WHERE v=2 ORDER BY id');
    assert.deepEqual((await select()).rows, [{ id: 2 }]);
    assert.equal((await select()).statistics.rowsRead, 8);
    await engine.execute('ALTER TABLE t MATERIALIZE INDEX ix IN PARTITION 1 SETTINGS mutations_sync=2');
    assert.equal((await select()).statistics.rowsRead, 6);
    await engine.execute('ALTER TABLE t MATERIALIZE INDEX ix');
    assert.equal((await select()).statistics.rowsRead, 2);
    await engine.execute("ALTER TABLE t CLEAR INDEX ix IN PARTITION ID '1' SETTINGS mutations_sync=2");
    assert.equal((await select()).statistics.rowsRead, 4);
    await engine.execute('ALTER TABLE t CLEAR INDEX ix');
    assert.equal((await select()).statistics.rowsRead, 8);
    await engine.execute('ALTER TABLE t MATERIALIZE INDEX IF EXISTS missing');
    await engine.execute('ALTER TABLE t CLEAR INDEX IF EXISTS missing');
    await engine.execute('ALTER TABLE t MATERIALIZE INDEX ix');
    assert.equal((await select()).statistics.rowsRead, 2);
  });
});

test('disjunctions combine candidate granules and preserve unindexed branches', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt32,a UInt32,b UInt32,c UInt32,' +
      'INDEX ai a TYPE set(0) GRANULARITY 1,INDEX bi b TYPE bloom_filter(0.0001) GRANULARITY 1) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
    await engine.execute('INSERT INTO t SELECT number,intDiv(number,2),intDiv(number,2)+10,number%2 FROM numbers(12)');
    const select = (condition) => engine.execute('SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
    for (const condition of [
      'a=1 OR a=4', '(a=1 AND c=0) OR b=14', '(a=1 OR b=14) AND c=1',
      'a=1 OR c=1', '(a=1 AND c=0) OR (b=14 AND c=1)', 'a=1 OR (a=4 OR a=5)',
    ]) {
      const indexed = await select(condition);
      await engine.execute('ALTER TABLE t CLEAR INDEX ai');
      await engine.execute('ALTER TABLE t CLEAR INDEX bi');
      const unindexed = await select(condition);
      assert.deepEqual(indexed.rows, unindexed.rows, condition);
      await engine.execute('ALTER TABLE t MATERIALIZE INDEX ai');
      await engine.execute('ALTER TABLE t MATERIALIZE INDEX bi');
    }
    assert.ok((await select('a=1 OR b=14')).statistics.rowsRead < 12);
    assert.equal((await select('a=1 OR c=1')).statistics.rowsRead, 12);
    const plan = await engine.execute('EXPLAIN PLAN json=1,indexes=1 SELECT * FROM t WHERE a=1 OR a=4');
    assert.match(plan.rows[0].explain, /OR/);
  });
});
