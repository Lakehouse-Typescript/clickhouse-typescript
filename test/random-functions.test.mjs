import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-random-functions-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('random functions retain values for identical expressions and vary by row', async () => {
  await withEngine(async (engine) => {
    const { rows } = await engine.execute(
      'SELECT rand() AS a,rand() AS b,rand32() AS alias,rand(1) AS c,rand(number) AS d,' +
      'randConstant() AS k,randConstant(number) AS m,randCanonical() AS f,rand64() AS u ' +
      'FROM numbers(100) SETTINGS max_block_size=10',
    );
    assert.equal(rows.length, 100);
    for (const row of rows) {
      assert.equal(row.a, row.b);
      assert.equal(row.a, row.alias);
      for (const value of [row.a, row.c, row.d, row.k, row.m]) {
        assert.ok(Number.isInteger(value) && value >= 0 && value <= 0xffffffff);
      }
      assert.ok(row.f >= 0 && row.f < 1);
      assert.ok(typeof row.u === 'bigint' && row.u >= 0n && row.u <= 0xffffffffffffffffn);
      assert.equal(row.k, rows[0].k);
      assert.equal(row.m, rows[0].m);
    }
    assert.ok(new Set(rows.map((row) => row.a)).size > 1);
    assert.ok(new Set(rows.map((row) => row.d)).size > 1);
  });
});

test('random functions validate argument counts and report their types', async () => {
  await withEngine(async (engine) => {
    const { rows } = await engine.execute(
      'SELECT toTypeName(rand()) AS a,toTypeName(rand32()) AS b,toTypeName(rand64()) AS c,' +
      'toTypeName(randCanonical()) AS d,toTypeName(randConstant()) AS e,toTypeName(rand(NULL)) AS f',
    );
    assert.deepEqual(rows, [{ a: 'UInt32', b: 'UInt32', c: 'UInt64', d: 'Float64', e: 'UInt32', f: 'UInt32' }]);
    for (const name of ['rand', 'rand32', 'rand64', 'randCanonical', 'randConstant']) {
      await assert.rejects(engine.execute('SELECT ' + name + '(1,2)'), /passed 2, should be 0 or 1/);
    }
  });
});

test('UUID generators reuse identical expressions within each row', async () => {
  await withEngine(async (engine) => {
    const { rows } = await engine.execute(
      'SELECT generateUUIDv4() AS a,generateUUIDv4() AS b,' +
      'generateUUIDv4(number) AS c,generateUUIDv4(number) AS d,generateUUIDv4(NULL) AS e,' +
      'toTypeName(generateUUIDv4(NULL)) AS type FROM numbers(30) SETTINGS max_block_size=5',
    );
    for (const row of rows) {
      assert.equal(row.a, row.b);
      assert.equal(row.c, row.d);
      assert.equal(row.type, 'UUID');
      for (const value of [row.a, row.c, row.e]) {
        assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      }
    }
    assert.equal(new Set(rows.map((row) => row.a)).size, rows.length);
    assert.equal(new Set(rows.map((row) => row.c)).size, rows.length);
    await assert.rejects(engine.execute('SELECT generateUUIDv4(1,2)'), /passed 2, should be 0 or 1/);
  });
});

test('random function types and expression reuse agree with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT rand()=rand32() AS same,rand(1)=rand(1) AS same_arg,' +
      'generateUUIDv4()=generateUUIDv4() AS uuid_same,' +
      'generateUUIDv4(1)=generateUUIDv4(1) AS uuid_same_arg,' +
      'toTypeName(generateUUIDv4(NULL)) AS uuid_type,' +
      'toTypeName(rand()) AS a,toTypeName(rand32()) AS b,toTypeName(rand64()) AS c,' +
      'toTypeName(randCanonical()) AS d,toTypeName(randConstant()) AS e,toTypeName(rand(NULL)) AS f';
    const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', query + ' FORMAT JSONEachRow'], {
      encoding: 'utf8', timeout: 60_000,
    });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual((await engine.execute(query)).rows, [JSON.parse(reference.stdout)]);
  });
});
