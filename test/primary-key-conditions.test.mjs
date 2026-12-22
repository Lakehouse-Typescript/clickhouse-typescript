import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withTable(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-key-conditions-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE t (id UInt32,v UInt8,INDEX ix v TYPE minmax GRANULARITY 1) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=4');
    await engine.execute('INSERT INTO t SELECT number,number%3 FROM numbers(100)');
    await run(engine);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('compound key conditions combine granules without dropping matching rows', async () => {
  await withTable(async (engine) => {
    const select = (where) => engine.execute('SELECT id FROM t WHERE ' + where + ' ORDER BY id');
    const cases = [
      ['id<10 OR id>90', (id) => id < 10 || id > 90, 24],
      ['id=1 OR id=2', (id) => id === 1 || id === 2, 4],
      ['id<5 AND id>90', (id) => id < 5 && id > 90, 0],
      ['(id<10 OR id>90) AND id>=3', (id) => (id < 10 || id > 90) && id >= 3],
      ['(id<10 AND v=1) OR (id>90 AND v=2)', (id) => id < 10 && id % 3 === 1 || id > 90 && id % 3 === 2, 24],
      ['id<10 OR v=2', (id) => id < 10 || id % 3 === 2, 100],
      ['(id<10 OR v=2) AND id>=80', (id) => (id < 10 || id % 3 === 2) && id >= 80],
      ['id<10 OR id<20 OR id=1', (id) => id < 10 || id < 20 || id === 1, 20],
      ['id>0.1 OR id=0', () => true, 100],
      ['NOT (id<10 OR id>90)', (id) => !(id < 10 || id > 90), 100],
      ['id IN (1,2,99,1)', (id) => [1,2,99].includes(id), 8],
      ['id IN (1,2,99) AND id<50', (id) => [1,2].includes(id), 4],
      ['id IN (1,2) OR id>90', (id) => id === 1 || id === 2 || id > 90, 16],
      ["id IN ('1',2)", (id) => id === 1 || id === 2, 100],
      ['id IN (1.5,2)', (id) => id === 2, 100],
      ['id NOT IN (1,2)', (id) => id !== 1 && id !== 2, 100],
      ['id BETWEEN 40 AND 45', (id) => id >= 40 && id <= 45, 12],
      ['id BETWEEN 90 AND 10', () => false, 0],
      ['id BETWEEN 1.5 AND 4', (id) => id >= 1.5 && id <= 4, 8],
      ['id BETWEEN v AND 3', (id) => id >= id % 3 && id <= 3, 4],
      ['id NOT BETWEEN 40 AND 45', (id) => id < 40 || id > 45, 100],
    ];
    for (const [condition, matches, rowsRead] of cases) {
      const result = await select(condition);
      const expected = Array.from({ length: 100 }, (_, id) => id).filter(matches).map((id) => ({ id }));
      assert.deepEqual(result.rows, expected, condition);
      if (rowsRead !== undefined) assert.equal(result.statistics.rowsRead, rowsRead, condition);
    }
    const prewhere = await engine.execute('SELECT id FROM t PREWHERE id<10 OR id>90 WHERE id>=3 ORDER BY id');
    assert.deepEqual(prewhere.rows, (await select('(id<10 OR id>90) AND id>=3')).rows);
    const plan = await engine.execute('EXPLAIN PLAN json=1,indexes=1 SELECT id FROM t WHERE id<10 OR id>90');
    assert.match(plan.rows[0].explain, /\(id < 10 OR id > 90\)/);
    const inPlan = await engine.execute('EXPLAIN PLAN json=1,indexes=1 SELECT id FROM t WHERE id IN (1,2,99)');
    assert.match(inPlan.rows[0].explain, /id IN \(1, 2, 99\)/);
    const betweenPlan = await engine.execute('EXPLAIN PLAN json=1,indexes=1 SELECT id FROM t WHERE id BETWEEN 40 AND 45');
    assert.match(betweenPlan.rows[0].explain, /\(id >= 40 AND id <= 45\)/);
  });
});

test('nested key conditions preserve duplicates across parts', async () => {
  await withTable(async (engine) => {
    await engine.execute('INSERT INTO t VALUES (1,1),(95,2),(99,0)');
    const result = await engine.execute('SELECT id FROM t WHERE (id=1 OR id>=95) AND id<=99 ORDER BY id');
    assert.deepEqual(result.rows.map((row) => row.id), [1,1,95,95,96,97,98,99,99]);
    await engine.execute('OPTIMIZE TABLE t FINAL');
    assert.deepEqual((await engine.execute('SELECT id FROM t WHERE (id=1 OR id>=95) AND id<=99 ORDER BY id')).rows, result.rows);
  });
});
