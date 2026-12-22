import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withStore(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-key-bounds-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await run(new ClickHouseEngine(store), store, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('integer part bounds prune impossible reads across inserts and merges', async () => {
  await withStore(async (engine, store, root) => {
    await engine.execute('CREATE TABLE t (id UInt8,v UInt8) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
    await engine.execute('INSERT INTO t VALUES (0,0),(1,0),(3,0),(7,0)');
    await engine.execute('INSERT INTO t VALUES (7,0),(9,0),(255,0)');
    const select = (condition) => engine.execute('SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
    for (const condition of ['id=256', 'id>255', 'id>=256', 'id<0']) {
      const result = await select(condition);
      assert.deepEqual(result.rows, [], condition);
      assert.equal(result.statistics.rowsRead, 0, condition);
    }
    assert.deepEqual((await select('id<256')).rows.map((row) => row.id), [0,1,3,7,7,9,255]);
    assert.deepEqual((await select('id>-1')).rows.map((row) => row.id), [0,1,3,7,7,9,255]);
    assert.deepEqual((await select('id>=7')).rows.map((row) => row.id), [7,7,9,255]);
    assert.deepEqual((await select('id=255')).rows.map((row) => row.id), [255]);
    const parts = await store.getTableParts('default', 't');
    assert.deepEqual(parts.filter((part) => part.active).map((part) => part.metadata.primaryKeyMax.value).sort(), ['255','7']);

    const legacy = parts.find((part) => part.active && part.metadata.primaryKeyMax.value === '7');
    const path = join(legacy.path, 'part.json');
    const metadata = JSON.parse(await readFile(path, 'utf8'));
    delete metadata.primaryKeyMax;
    await writeFile(path, JSON.stringify(metadata));
    const reopened = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopened.open();
    const restored = new ClickHouseEngine(reopened);
    const fallback = await restored.execute('SELECT id FROM t WHERE id=256');
    assert.deepEqual(fallback.rows, []);
    assert.ok(fallback.statistics.rowsRead > 0);
    await restored.execute('OPTIMIZE TABLE t FINAL');
    const merged = await restored.execute('SELECT id FROM t WHERE id=256');
    assert.deepEqual(merged.rows, []);
    assert.equal(merged.statistics.rowsRead, 0);
    assert.deepEqual((await restored.execute('SELECT id FROM t WHERE id=7 ORDER BY id')).rows, [{ id: 7 }, { id: 7 }]);
  });
});

test('wide and signed integer bounds retain exact values', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE u (id UInt64) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1');
    await engine.execute('INSERT INTO u VALUES (0),(9223372036854775808),(18446744073709551615)');
    const max = await engine.execute('SELECT id FROM u WHERE id=18446744073709551615');
    assert.deepEqual(max.rows, [{ id: 18446744073709551615n }]);
    assert.deepEqual((await engine.execute('SELECT id FROM u WHERE id IN (0,9223372036854775808,18446744073709551615) ORDER BY id')).rows,
      [{ id: 0n }, { id: 9223372036854775808n }, { id: 18446744073709551615n }]);
    for (const condition of ['id>18446744073709551615', 'id>=18446744073709551616', 'id=-1']) {
      const result = await engine.execute('SELECT id FROM u WHERE ' + condition);
      assert.deepEqual(result.rows, [], condition);
    }
    await engine.execute('CREATE TABLE s (id Int64) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1');
    await engine.execute('INSERT INTO s VALUES (-9223372036854775808),(-1),(0),(9223372036854775807)');
    assert.deepEqual((await engine.execute('SELECT id FROM s WHERE id>=-1 ORDER BY id')).rows,
      [{ id: -1n }, { id: 0n }, { id: 9223372036854775807n }]);
    const result = await engine.execute('SELECT id FROM s WHERE id>9223372036854775807');
    assert.deepEqual(result.rows, []);
    assert.equal(result.statistics.rowsRead, 0);
  });
});

test('invalid stored bounds are rejected', async () => {
  await withStore(async (engine, store) => {
    await engine.execute('CREATE TABLE t (id UInt8) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO t VALUES (1),(2)');
    const part = (await store.getTableParts('default', 't')).find((item) => item.active);
    const path = join(part.path, 'part.json');
    const metadata = JSON.parse(await readFile(path, 'utf8'));
    metadata.primaryKeyMax.value = '256';
    await writeFile(path, JSON.stringify(metadata));
    await assert.rejects(engine.execute('SELECT id FROM t WHERE id=2'), /Invalid primary key maximum/);
  });
});

test('floating point predicates avoid lossy index comparisons', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id Float32) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1');
    await engine.execute('INSERT INTO t VALUES (0.1),(0.1),(0.1),(1)');
    assert.deepEqual((await engine.execute('SELECT count() AS n FROM t WHERE id>0.1')).rows, [{ n: 4n }]);
    assert.deepEqual((await engine.execute('SELECT count() AS n FROM t WHERE id<0.100000002')).rows, [{ n: 3n }]);
  });
});

test('floating point keys keep NaNs last and safely read legacy parts', async () => {
  await withStore(async (engine, store) => {
    await engine.execute('CREATE TABLE t (id Float64) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1');
    await engine.execute("INSERT INTO t VALUES (0.9),('nan'),(0.1),('nan'),(0.8),(0.2)");
    const read = async (condition) => engine.execute('SELECT toString(id) AS value FROM t WHERE ' + condition);
    for (const [operator, limit] of [['<','0.5'],['<=','0.2'],['>','0.5'],['>=','0.9'],['=','0.1']]) {
      const indexed = await read('id' + operator + limit);
      const scanned = await read('toFloat64(id)' + operator + limit);
      assert.deepEqual(indexed.rows.map((row) => row.value).sort(), scanned.rows.map((row) => row.value).sort());
    }
    assert.equal((await read('id<0.5')).statistics.rowsRead, 2);
    const part = (await store.getTableParts('default', 't')).find((item) => item.active);
    assert.equal(part.metadata.primaryKeyFloatOrder.type, 'Float64');
    const path = join(part.path, 'part.json');
    const metadata = JSON.parse(await readFile(path, 'utf8'));
    delete metadata.primaryKeyFloatOrder;
    await writeFile(path, JSON.stringify(metadata));
    const legacy = await read('id<0.5');
    assert.deepEqual(legacy.rows.map((row) => row.value).sort(), ['0.1','0.2']);
    assert.equal(legacy.statistics.rowsRead, 6);

    await engine.execute('CREATE TABLE s (id Float64,v UInt8,INDEX ix v TYPE minmax GRANULARITY 1) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1');
    await engine.execute("INSERT INTO s VALUES (0.9,1),('nan',1),(0.1,1)");
    const nonNative = await engine.execute('SELECT toString(id) AS value FROM s WHERE id<0.5');
    assert.deepEqual(nonNative.rows, [{ value: '0.1' }]);
    assert.equal(nonNative.statistics.rowsRead, 1);
  });
});

test('binary and UTF-8 String keys share byte ordering', async () => {
  await withStore(async (engine, store) => {
    await engine.execute('CREATE TABLE t (id String) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1');
    await store.insert('default', 't', [
      { id: 'a' }, { id: Buffer.from([255]) }, { id: 'b' }, { id: Buffer.from([0,255]) }, { id: 'é' },
    ]);
    const result = await engine.execute("SELECT hex(id) AS value FROM t WHERE id>'a' ORDER BY value");
    assert.deepEqual(result.rows, [{ value: '62' }, { value: 'C3A9' }, { value: 'FF' }]);
    const exact = await engine.execute("SELECT hex(id) AS value FROM t WHERE id='a' OR id>'b' ORDER BY value");
    assert.deepEqual(exact.rows, [{ value: '61' }, { value: 'C3A9' }, { value: 'FF' }]);
    const inList = await engine.execute("SELECT hex(id) AS value FROM t WHERE id IN ('a','é') ORDER BY value");
    assert.deepEqual(inList.rows, [{ value: '61' }, { value: 'C3A9' }]);
  });
});

test('nonfinite secondary keys survive JSON indexes and legacy indexes fall back safely', async () => {
  await withStore(async (engine, store) => {
    await engine.execute('CREATE TABLE t (a UInt8,b Float64,v UInt8,INDEX ix v TYPE minmax GRANULARITY 1) ' +
      'ENGINE=MergeTree ORDER BY (a,b) SETTINGS index_granularity=1');
    await engine.execute("INSERT INTO t VALUES (1,'nan',1),(2,'inf',2),(3,'-inf',3),(4,0.5,4)");
    const read = () => engine.execute('SELECT a FROM t WHERE a=1');
    const indexed = await read();
    assert.deepEqual(indexed.rows, [{ a: 1 }]);
    assert.ok(indexed.statistics.rowsRead < 4);
    const part = (await store.getTableParts('default', 't')).find((item) => item.active);
    const path = join(part.path, 'primary.idx');
    const index = JSON.parse(await readFile(path, 'utf8'));
    for (const entry of index) if (entry.key[1]?.$float !== undefined) entry.key[1] = null;
    await writeFile(path, JSON.stringify(index));
    const legacy = await read();
    assert.deepEqual(legacy.rows, [{ a: 1 }]);
    assert.equal(legacy.statistics.rowsRead, 4);

    await engine.execute('CREATE TABLE nested (a UInt8,b Tuple(Float64,UInt8),v UInt8,INDEX ix v TYPE minmax GRANULARITY 1) ' +
      'ENGINE=MergeTree ORDER BY (a,b) SETTINGS index_granularity=1');
    await engine.execute("INSERT INTO nested VALUES (1,('nan',1),1),(2,(0.5,2),2)");
    const nestedPart = (await store.getTableParts('default', 'nested')).find((item) => item.active);
    const nestedPath = join(nestedPart.path, 'primary.idx');
    const nestedIndex = JSON.parse(await readFile(nestedPath, 'utf8'));
    nestedIndex[0].key[1][0] = null;
    await writeFile(nestedPath, JSON.stringify(nestedIndex));
    const nested = await engine.execute('SELECT a FROM nested WHERE a=1');
    assert.deepEqual(nested.rows, [{ a: 1 }]);
    assert.equal(nested.statistics.rowsRead, 2);
  });
});

test('nonfinite minmax bounds survive reopening and legacy bounds fall back safely', async () => {
  await withStore(async (engine, store, root) => {
    await engine.execute('CREATE TABLE t (id UInt8,v Float64,INDEX ix v TYPE minmax GRANULARITY 1) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1');
    await engine.execute("INSERT INTO t VALUES (0,'-inf'),(1,'inf'),(2,'nan'),(3,1),(4,-1)");
    const reopened = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopened.open();
    const read = (source) => source.execute('SELECT id FROM t WHERE v>0 ORDER BY id');
    assert.deepEqual((await read(new ClickHouseEngine(reopened))).rows, [{ id: 1 }, { id: 3 }]);
    const part = (await store.getTableParts('default', 't')).find((item) => item.active);
    const path = join(part.path, 'indexes', 'ix.idx');
    const index = JSON.parse(await readFile(path, 'utf8'));
    for (const entry of index) for (const field of ['min','max']) {
      if (entry[field]?.$float !== undefined) entry[field] = null;
    }
    await writeFile(path, JSON.stringify(index));
    const legacy = await read(engine);
    assert.deepEqual(legacy.rows, [{ id: 1 }, { id: 3 }]);
    assert.equal(legacy.statistics.rowsRead, 5);
  });
});
