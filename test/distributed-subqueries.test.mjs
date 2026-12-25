import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ClickHouseEngine, MergeTreeStore, RemoteClusterRegistry, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';

test('distributed subqueries use shard-local and global sets', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-distributed-subqueries-'));
  const servers = [];
  try {
    const shards = [0, 1].map(() => ({
      weight: 1, internalReplication: false,
      replicas: [{ host: '127.0.0.1', port: 1, user: 'default', password: '', secure: false, compression: false }],
    }));
    const clusters = new RemoteClusterRegistry([{ name: 'audit', shards }]);
    const engines = [];
    for (let index = 0; index < 3; index += 1) {
      const store = new MergeTreeStore(join(root, String(index)));
      await store.open();
      engines.push(new ClickHouseEngine(store, { clusters }));
    }
    for (let index = 0; index < 2; index += 1) {
      const server = createNativeTcpServer(engines[index]);
      servers.push(server);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      shards[index].replicas[0].port = server.address().port;
    }
    for (const [index, engine] of engines.entries()) {
      await engine.execute('CREATE TABLE lefts (n UInt64) ENGINE = Memory');
      await engine.execute('CREATE TABLE rights (n UInt64) ENGINE = Memory');
      await engine.execute('CREATE TABLE all_lefts (n UInt64) ENGINE = Distributed(audit,default,lefts)');
      await engine.execute('CREATE TABLE all_rights (n UInt64) ENGINE = Distributed(audit,default,rights)');
      await engine.execute(`INSERT INTO lefts VALUES ${index === 1 ? '(3),(4)' : '(1),(2)'}`);
      await engine.execute(`INSERT INTO rights VALUES ${index === 1 ? '(1),(4)' : '(2),(3)'}`);
      if (index < 2) {
        await engine.execute('CREATE TABLE shard_only (n UInt64) ENGINE = Memory');
        await engine.execute(`INSERT INTO shard_only VALUES ${index === 1 ? '(4)' : '(2)'}`);
      }
    }
    const coordinator = engines[2];
    const values = async (sql) => (await coordinator.execute(sql)).rows.map((row) => row.n);
    const local = 'SELECT n FROM all_lefts WHERE n IN (SELECT n FROM rights) ORDER BY n';
    const distributed = 'SELECT n FROM all_lefts WHERE n IN (SELECT n FROM all_rights) ORDER BY n';
    assert.deepEqual(await values(local), [2n, 4n]);
    assert.deepEqual(await values(local.replace('(SELECT n FROM rights)', 'rights')), [2n, 4n]);
    assert.deepEqual(await values(local.replace('IN (SELECT n FROM rights)', 'GLOBAL IN rights')), [2n, 3n]);
    assert.deepEqual(await values(local.replace('rights)', 'shard_only)')), [2n, 4n]);
    assert.deepEqual(await values(local.replace('IN (', 'GLOBAL IN (')), [2n, 3n]);
    assert.deepEqual(await values(local.replace('n IN (SELECT n FROM rights)', 'globalIn(n,(SELECT n FROM rights))')), [2n, 3n]);
    assert.deepEqual(await values(local.replace('n IN (SELECT n FROM rights)', 'in(n,(SELECT n FROM rights))')), [2n, 4n]);
    await assert.rejects(values(distributed), /Double-distributed IN\/JOIN/);
    await assert.rejects(values(distributed.replace('(SELECT n FROM all_rights)', 'all_rights')), /Double-distributed IN\/JOIN/);
    assert.deepEqual(await values(distributed + " SETTINGS distributed_product_mode = 'local'"), [2n, 4n]);
    for (const mode of ['global', 'allow']) {
      assert.deepEqual(await values(distributed + ` SETTINGS distributed_product_mode = '${mode}'`), [1n, 2n, 3n, 4n]);
    }
    assert.deepEqual(await values(distributed.replace('IN (', 'GLOBAL IN (')), [1n, 2n, 3n, 4n]);
    assert.deepEqual(await values(
      'SELECT n FROM (SELECT n FROM all_lefts) AS q WHERE q.n IN (SELECT n FROM rights) ORDER BY n',
    ), [2n]);
    assert.deepEqual(await values(
      'SELECT n FROM (SELECT n FROM all_lefts) AS q WHERE q.n IN rights ORDER BY n',
    ), [2n]);
    assert.deepEqual(await values(
      'SELECT n FROM (SELECT n FROM all_lefts) AS q WHERE q.n IN all_rights ORDER BY n',
    ), [1n, 2n, 3n, 4n]);
    assert.deepEqual(await values(
      'WITH q AS (SELECT n AS x FROM all_lefts) SELECT x AS n FROM q WHERE x IN (SELECT n FROM rights) ORDER BY n',
    ), [2n]);
    assert.deepEqual(await values(
      'SELECT n FROM (SELECT n FROM all_lefts ORDER BY n LIMIT 3) AS q WHERE n IN (SELECT n FROM rights) ORDER BY n',
    ), [2n, 3n]);
    const cte = 'WITH q AS (SELECT n FROM all_rights) SELECT n FROM all_lefts WHERE n IN (SELECT n FROM q) ORDER BY n';
    await assert.rejects(values(cte), /Double-distributed IN\/JOIN/);
    assert.deepEqual(await values(cte + " SETTINGS distributed_product_mode = 'local'"), [2n, 4n]);
    const nested = 'SELECT n FROM all_lefts WHERE n IN (SELECT n FROM rights WHERE n IN (SELECT n FROM all_rights)) ORDER BY n';
    await assert.rejects(values(nested), /Double-distributed IN\/JOIN/);
    for (const mode of ['local', 'global', 'allow']) {
      assert.deepEqual(await values(nested + ` SETTINGS distributed_product_mode = '${mode}'`), [2n, 4n]);
    }
    const joinQuery = 'SELECT l.n AS n FROM all_lefts AS l INNER JOIN rights AS r ON l.n=r.n ORDER BY n';
    const distributedJoin = joinQuery.replace('JOIN rights', 'JOIN all_rights');
    assert.deepEqual(await values(joinQuery), [2n, 4n]);
    assert.deepEqual(await values(joinQuery.replace('INNER JOIN', 'GLOBAL INNER JOIN')), [2n, 3n]);
    assert.deepEqual(await values(joinQuery.replace('JOIN rights', 'JOIN shard_only')), [2n, 4n]);
    await assert.rejects(values(distributedJoin), /Double-distributed IN\/JOIN/);
    assert.deepEqual(await values(distributedJoin + " SETTINGS distributed_product_mode = 'local'"), [2n, 4n]);
    for (const mode of ['global', 'allow']) {
      assert.deepEqual(await values(distributedJoin + ` SETTINGS distributed_product_mode = '${mode}'`), [1n, 2n, 3n, 4n]);
    }
    assert.deepEqual(await values(distributedJoin.replace('INNER JOIN', 'GLOBAL INNER JOIN')), [1n, 2n, 3n, 4n]);
    assert.deepEqual(await values(
      'WITH q AS (SELECT n FROM all_rights) SELECT l.n AS n FROM all_lefts AS l JOIN q AS r ON l.n=r.n ORDER BY n ' +
      "SETTINGS distributed_product_mode = 'local'",
    ), [2n, 4n]);
    assert.deepEqual((await coordinator.execute(
      'SELECT count() AS c FROM all_lefts AS l LEFT JOIN rights AS r ON l.n=r.n',
    )).rows, [{ c: 4n }]);
    const rightJoin = 'SELECT l.n AS l,r.n AS r FROM all_lefts AS l RIGHT JOIN rights AS r ON l.n=r.n ORDER BY l,r';
    assert.deepEqual((await coordinator.execute(rightJoin)).rows, [
      { l: 0n, r: 1n }, { l: 0n, r: 3n }, { l: 2n, r: 2n }, { l: 4n, r: 4n },
    ]);
    for (const sql of [
      rightJoin.replace('RIGHT JOIN', 'GLOBAL RIGHT JOIN'),
      rightJoin + " SETTINGS distributed_product_mode = 'global'",
    ]) {
      assert.deepEqual((await coordinator.execute(sql)).rows, [{ l: 2n, r: 2n }, { l: 3n, r: 3n }]);
    }
    assert.deepEqual((await coordinator.execute(rightJoin.replace('RIGHT JOIN', 'GLOBAL FULL JOIN'))).rows, [
      { l: 1n, r: 0n }, { l: 2n, r: 2n }, { l: 3n, r: 3n }, { l: 4n, r: 0n },
    ]);
    assert.deepEqual((await coordinator.execute(
      'SELECT n, (SELECT max(n) FROM rights) AS m FROM all_lefts ORDER BY n',
    )).rows, [{ n: 1n, m: 3n }, { n: 2n, m: 3n }, { n: 3n, m: 3n }, { n: 4n, m: 3n }]);
    await assert.rejects(values(distributed + " SETTINGS distributed_product_mode = 'invalid'"), { code: 283, message: /Must be one of \['allow'/ });
  } finally {
    await Promise.all(servers.map((server) => closeNativeTcpServer(server)));
    await rm(root, { recursive: true, force: true });
  }
});
