import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, RemoteClusterRegistry, closeHttpServer, createHttpServer } from '../dist/index.js';
import { KeeperServer } from './helpers/keeper-server.mjs';

const PATH = '/tables/t';
const CONTENT = 'SELECT count() AS rows, uniqExact(k) AS keys, sum(cityHash64(k, v)) AS hash FROM t';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => { server.close(resolve); });
  return port;
}

async function waitFor(check, message, milliseconds = 30_000, pause = 20) {
  const deadline = Date.now() + milliseconds;
  while (!await check()) {
    if (Date.now() > deadline) assert.fail(`Timed out: ${message}`);
    await delay(pause);
  }
}

/** A server in this process that can be stopped and started again with the same data. */
class Replica {
  constructor(cluster, name) {
    this.cluster = cluster;
    this.name = name;
  }

  async start() {
    this.port ??= await freePort();
    this.store = new MergeTreeStore(join(this.cluster.root, this.name), { oldPartsLifetimeSeconds: 0 });
    await this.store.open();
    this.engine = new ClickHouseEngine(this.store, {
      configuration: {
        clusters: new RemoteClusterRegistry(), keeperNodes: [this.cluster.keeper.endpoint],
        macros: { replica: this.name }, defaultReplicaPath: '/tables/{table}', defaultReplicaName: '{replica}',
      },
      replicationHost: '127.0.0.1', replicationPort: this.port,
    });
    this.server = createHttpServer(this.engine);
    this.server.listen(this.port, '127.0.0.1');
    await once(this.server, 'listening');
    await this.engine.startReplication();
    return this;
  }

  async stop() {
    if (this.server === undefined) return;
    const { server } = this;
    this.server = undefined;
    await Promise.all([closeHttpServer(server), this.engine.closeReplication()]);
  }

  async rows(sql) { return (await this.engine.execute(sql)).rows; }
  run(sql) { return this.engine.execute(sql); }
  create() { return this.run(`CREATE TABLE t (k UInt64, v UInt64) ENGINE = ReplicatedMergeTree('${PATH}', '${this.name}') ORDER BY k`); }
  async count() { return Number((await this.rows('SELECT count() AS n FROM t'))[0].n); }
  async insert(key, rows = 1) { await this.run(`INSERT INTO t SELECT ${key} * 1000 + number, 0 FROM numbers(${rows})`); }
}

/** A server in a process of its own, which can be killed. */
function server(cluster, name, { http, tcp, configuration }) {
  const query = async (sql) => {
    const response = await fetch(`http://127.0.0.1:${http}/`, { method: 'POST', body: sql });
    const answer = await response.text();
    if (!response.ok) throw new Error(answer);
    return answer.trim();
  };
  const start = async () => {
    const child = spawn(process.execPath, [new URL('../dist/main.js', import.meta.url).pathname], { stdio: 'ignore', env: {
      ...process.env, CLICKHOUSE_HTTP_PORT: String(http), CLICKHOUSE_TCP_PORT: String(tcp), CLICKHOUSE_CONFIG: configuration,
      CLICKHOUSE_DATA_DIR: join(cluster.root, name), CLICKHOUSE_REPLICATION_HOST: '127.0.0.1',
    } });
    await waitFor(() => query('SELECT 1').then(() => true, () => false), 'the server answers');
    return child;
  };
  return { query, start };
}

async function withCluster(run, keeperOptions) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-recovery-'));
  const keeper = await new KeeperServer(keeperOptions).start();
  const replicas = [];
  const warnings = [];
  const onWarning = (warning) => { warnings.push(warning); };
  process.on('warning', onWarning);
  const cluster = {
    root, keeper, warnings,
    async add(name) {
      const replica = new Replica(cluster, name);
      replicas.push(replica);
      return replica.start();
    },
    async waitForEqual(first, second, timeout = 60_000) {
      const contents = async (member) => JSON.stringify(await member.rows(CONTENT),
        (_, value) => typeof value === 'bigint' ? String(value) : value);
      await waitFor(async () => {
        // Avoid scanning and hashing a thousand parts on each poll while a replica is catching up.
        const [a, b] = await Promise.all([first.count(), second.count()]);
        if (a !== b) return false;
        const [left, right] = await Promise.all([contents(first), contents(second)]);
        return left === right;
      }, 'replicas have the same rows', timeout, 200);
    },
  };
  try {
    await run(cluster);
  } finally {
    await Promise.all(replicas.map((replica) => replica.stop()));
    await keeper.stop();
    process.off('warning', onWarning);
    await rm(root, { recursive: true, force: true });
  }
}

test('a replica that joins late gets rows whose first parts are gone', () => withCluster(async (cluster) => {
  const a = await cluster.add('a');
  await a.create();
  for (let key = 0; key < 5; key += 1) await a.insert(key, 10);
  await a.run('OPTIMIZE TABLE t FINAL');
  await a.insert(5, 10);
  await a.run('ALTER TABLE t UPDATE v = 7 WHERE k % 2 = 0 SETTINGS mutations_sync = 1');
  await a.run('OPTIMIZE TABLE t FINAL');
  await waitFor(async () => Number((await a.rows("SELECT count() AS n FROM system.parts WHERE table = 't'"))[0].n) === 1, 'old parts are removed');
  const b = await cluster.add('b');
  await b.create();
  await cluster.waitForEqual(a, b);
  assert.equal(await b.count(), 60);
  assert.equal(Number((await b.rows('SELECT sum(v) AS n FROM t'))[0].n), 210);
}));

test('a replica that was off catches up, also when the log was cut in the meantime', { timeout: 300_000 }, () => withCluster(async (cluster) => {
  const [a, b] = [await cluster.add('a'), await cluster.add('b')];
  await a.create();
  await b.create();
  await b.insert(0);
  await cluster.waitForEqual(a, b);
  await b.stop();
  for (let key = 1; key <= 1_050; key += 1) await a.insert(key);
  await waitFor(() => cluster.keeper.children(`${PATH}/log`).length <= 1_000, 'the log is cut');
  await b.start();
  await cluster.waitForEqual(a, b, 180_000);
  assert.equal(await b.count(), 1_051);
  await b.insert(9_999);
  await cluster.waitForEqual(a, b);
  await waitFor(() => cluster.keeper.children(`${PATH}/log`).length <= 200, 'the log is cut further');
  const late = await cluster.add('late');
  await late.create();
  await cluster.waitForEqual(a, late, 180_000);
  assert.equal(await late.count(), 1_052);
}));

test('inserts go on when Keeper restarts or ends the session, and no row is lost or doubled', () => withCluster(async (cluster) => {
  const [a, b] = [await cluster.add('a'), await cluster.add('b')];
  await a.create();
  await b.create();
  const acknowledged = [];
  let isDone = false;
  const writer = async (replica, first) => {
    for (let key = first; !isDone; key += 2) {
      for (;;) {
        try {
          await replica.run(`INSERT INTO t SETTINGS insert_deduplication_token = 'n${key}' VALUES (${key}, 0)`);
          break;
        } catch (error) {
          assert.ok([242, 999].includes(error.code), `${error.code} ${error.message}`);
          await delay(20);
        }
      }
      acknowledged.push(key);
    }
  };
  const writers = Promise.all([writer(a, 0), writer(b, 1)]);
  const progress = async () => {
    const before = acknowledged.length;
    await waitFor(() => acknowledged.length > before + 10, 'inserts go on');
  };
  await progress();
  cluster.keeper.expireSessions();
  await progress();
  for (let count = 0; count < 5; count += 1) {
    cluster.keeper.loseAnswer('multi');
    await progress();
  }
  await cluster.keeper.stop();
  await delay(100);
  assert.equal(typeof await a.count(), 'number');
  await cluster.keeper.start();
  await progress();
  cluster.keeper.loseConnections();
  await progress();
  isDone = true;
  await writers;
  await cluster.waitForEqual(a, b);
  const [{ keys }] = await a.rows('SELECT arraySort(groupArray(k)) AS keys FROM t');
  assert.deepEqual(keys.map(Number), acknowledged.toSorted((left, right) => left - right));
}));

test('DROP TABLE takes the replica out of Keeper, and the last one takes the table', () => withCluster(async (cluster) => {
  const [a, b] = [await cluster.add('a'), await cluster.add('b')];
  await a.create();
  await b.create();
  await a.insert(1);
  await cluster.waitForEqual(a, b);
  await a.run('DROP TABLE t SYNC');
  assert.deepEqual(cluster.keeper.children(`${PATH}/replicas`), ['b']);
  await a.create();
  await cluster.waitForEqual(a, b);
  assert.equal(await a.count(), 1);
  await a.run('DROP TABLE t SYNC');
  await b.run('DROP TABLE t SYNC');
  assert.equal(cluster.keeper.nodes.has(PATH), false);
  await b.create();
  assert.equal(await b.count(), 0);
}));

test('a table that is dropped without Keeper is taken out later', () => withCluster(async (cluster) => {
  const [a, b] = [await cluster.add('a'), await cluster.add('b')];
  await a.create();
  await b.create();
  cluster.keeper.loseAnswer('multi');
  cluster.keeper.loseAnswer('delete');
  await a.run('DROP TABLE t SYNC');
  await waitFor(() => cluster.keeper.children(`${PATH}/replicas`).length === 1, 'the replica is removed');
  assert.deepEqual(cluster.keeper.children(`${PATH}/replicas`), ['b']);
}));

test('SYSTEM DROP REPLICA removes only replicas that are gone', () => withCluster(async (cluster) => {
  const [a, b] = [await cluster.add('a'), await cluster.add('b')];
  await a.create();
  await b.create();
  await a.insert(1);
  await cluster.waitForEqual(a, b);
  await assert.rejects(a.run("SYSTEM DROP REPLICA 'b' FROM TABLE t"), { code: 305, message: /because it's active/ });
  await assert.rejects(a.run("SYSTEM DROP REPLICA 'a' FROM TABLE t"), { code: 305, message: /local replica/ });
  await assert.rejects(a.run("SYSTEM DROP REPLICA 'b' FROM ZKPATH '/tables'"), { code: 305, message: /does not look like a table path/ });
  await a.run("SYSTEM DROP REPLICA 'nobody' FROM TABLE t");
  await assert.rejects(cluster.add('c').then((replica) =>
    replica.run(`CREATE TABLE t (k UInt64, v UInt64) ENGINE = ReplicatedMergeTree('${PATH}', 'b') ORDER BY k`)), { code: 253, message: /already exists/ });
  await b.stop();
  assert.deepEqual(cluster.keeper.children(`${PATH}/replicas`).toSorted(), ['a', 'b']);
  await a.run("SYSTEM DROP REPLICA 'b'");
  assert.deepEqual(cluster.keeper.children(`${PATH}/replicas`), ['a']);
  // The server that was thought to be gone comes back. Its rows can be read.
  await b.start();
  assert.equal(await b.count(), 1);
  await assert.rejects(b.insert(2), { code: 242 });
}));

test('SYSTEM RESTORE REPLICA writes the metadata of Keeper again', () => withCluster(async (cluster) => {
  const [a, b] = [await cluster.add('a'), await cluster.add('b')];
  await a.create();
  await b.create();
  for (let key = 0; key < 3; key += 1) await a.insert(key, 5);
  await cluster.waitForEqual(a, b);
  await assert.rejects(a.run('SYSTEM RESTORE REPLICA t'), { code: 36, message: /must be readonly/ });
  await cluster.keeper.stop();
  cluster.keeper.forget();
  cluster.keeper.expireSessions();
  await cluster.keeper.start();
  await waitFor(() => a.insert(100).then(() => false, (error) => error.code === 242), 'the table is read-only');
  assert.equal(await a.count(), 15);
  await a.run('SYSTEM RESTART REPLICA t');
  await a.run('SYSTEM RESTORE REPLICA t');
  await a.insert(200, 5);
  assert.equal(await a.count(), 20);
  await b.run('SYSTEM RESTART REPLICA t');
  await b.run('SYSTEM RESTORE REPLICA t');
  await cluster.waitForEqual(a, b);
  await b.insert(300, 5);
  await cluster.waitForEqual(a, b);
  assert.equal(await a.count(), 25);
}));

test('SYSTEM RESTART REPLICA keeps the table usable', () => withCluster(async (cluster) => {
  const [a, b] = [await cluster.add('a'), await cluster.add('b')];
  await a.create();
  await b.create();
  await a.insert(1);
  await Promise.all([a.run('SYSTEM RESTART REPLICA t'), b.insert(2), b.insert(3)]);
  await a.run('SYSTEM RESTART REPLICAS');
  await a.insert(4);
  await cluster.waitForEqual(a, b);
  assert.equal(await a.count(), 4);
}));

test('a server starts without Keeper, answers queries and writes as soon as Keeper is there', { timeout: 60_000 }, () => withCluster(async (cluster) => {
  const a = await cluster.add('a');
  await a.create();
  await a.insert(1, 3);
  await a.stop();
  await cluster.keeper.stop();
  await a.start();
  assert.equal(await a.count(), 3);
  await assert.rejects(a.insert(2), { code: 242 });
  assert.equal((await a.rows('SELECT is_readonly FROM system.replicas'))[0].is_readonly, 1);
  await cluster.keeper.start();
  await waitFor(() => a.insert(2).then(() => true, () => false), 'the table can be written');
  assert.equal(await a.count(), 4);
}));

test('one server can hold two replicas of a table, and a replica can be renamed', () => withCluster(async (cluster) => {
  const a = await cluster.add('a');
  await a.create();
  await a.run(`CREATE TABLE other (k UInt64, v UInt64) ENGINE = ReplicatedMergeTree('${PATH}', 'a2') ORDER BY k`);
  await a.insert(1, 5);
  await a.run('SYSTEM SYNC REPLICA other');
  assert.equal(Number((await a.rows('SELECT count() AS n FROM other'))[0].n), 5);
  await a.run('RENAME TABLE other TO renamed');
  await a.insert(2, 5);
  await a.run('SYSTEM SYNC REPLICA renamed');
  assert.equal(Number((await a.rows('SELECT count() AS n FROM renamed'))[0].n), 10);
  await a.run('INSERT INTO renamed VALUES (1, 1)');
  await a.run('SYSTEM SYNC REPLICA t');
  assert.equal(await a.count(), 11);
}));

test('a server that stops answers with codes that let clients try another one', () => withCluster(async (cluster) => {
  const a = await cluster.add('a');
  await a.create();
  const inserts = Promise.all(Array.from({ length: 20 }, (_, key) => a.insert(key).then(() => undefined, (error) => error.code)));
  await delay(20);
  await a.engine.closeReplication();
  for (const code of await inserts) assert.ok([undefined, 236, 242].includes(code), `code ${code}`);
  await assert.rejects(a.insert(99), { code: 242 });
}));

test('a killed server continues where it was', { timeout: 60_000 }, () => withCluster(async (cluster) => {
  const a = await cluster.add('a');
  await a.create();
  const [http, tcp] = [await freePort(), await freePort()];
  const configuration = join(cluster.root, 'server.xml');
  await writeFile(configuration, `<clickhouse><zookeeper><node><host>127.0.0.1</host><port>${cluster.keeper.port}</port></node></zookeeper>` +
    '<macros><replica>b</replica></macros></clickhouse>');
  const { query, start } = server(cluster, 'b', { http, tcp, configuration });
  let child = await start();
  try {
    await query(`CREATE TABLE t (k UInt64, v UInt64) ENGINE = ReplicatedMergeTree('${PATH}', 'b') ORDER BY k`);
    for (let round = 0; round < 3; round += 1) {
      let isKilled = false;
      const inserts = (async () => {
        for (let key = 0; !isKilled; key += 1) await query(`INSERT INTO t VALUES (${(round + 1) * 100_000 + key}, 0)`).catch(() => undefined);
      })();
      await a.insert(round, 10);
      await delay(100);
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      isKilled = true;
      await inserts;
      await a.insert(round + 10, 10);
      child = await start();
      await waitFor(() => query(`INSERT INTO t VALUES (${round + 1}, 0)`).then(() => true, () => false), 'the restarted server writes', 5_000);
    }
    await query('SYSTEM SYNC REPLICA t');
    await waitFor(async () => {
      const [{ rows, keys, hash }] = await a.rows(CONTENT);
      return await query(CONTENT) === `${rows}\t${keys}\t${hash}`;
    }, 'both servers have the same rows');
  } finally {
    child.kill('SIGKILL');
  }
}));

test('statements ON CLUSTER work after Keeper ended the session, and after a kill', { timeout: 60_000 }, () => withCluster(async (cluster) => {
  const [http, tcp] = [await freePort(), await freePort()];
  const configuration = join(cluster.root, 'server.xml');
  await writeFile(configuration, `<clickhouse><zookeeper><node><host>127.0.0.1</host><port>${cluster.keeper.port}</port></node></zookeeper>` +
    `<remote_servers><one><shard><replica><host>127.0.0.1</host><port>${tcp}</port></replica></shard></one></remote_servers></clickhouse>`);
  const { query, start } = server(cluster, 'cluster-server', { http, tcp, configuration });
  let child = await start();
  try {
    const uuid = await query('SELECT serverUUID()');
    await query('CREATE DATABASE first ON CLUSTER one');
    cluster.keeper.expireSessions();
    await query('CREATE DATABASE second ON CLUSTER one');
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    child = await start();
    const begin = Date.now();
    await query('CREATE DATABASE third ON CLUSTER one');
    assert.ok(Date.now() - begin < 10_000);
    assert.equal(await query('SELECT serverUUID()'), uuid);
    assert.equal(await query("SELECT count() FROM system.databases WHERE name IN ('first', 'second', 'third')"), '3');
  } finally {
    child.kill('SIGKILL');
  }
}));

test('commands for replicas need privileges and a replicated table', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-replica-commands-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE plain (k UInt64) ENGINE = MergeTree ORDER BY k');
    for (const command of ['RESTART REPLICA plain', 'RESTORE REPLICA plain', "DROP REPLICA 'x' FROM TABLE plain"]) {
      await assert.rejects(engine.execute(`SYSTEM ${command}`), { code: 36, message: /is not replicated/ });
    }
    await assert.rejects(engine.execute('SYSTEM RESTART REPLICA missing'), { code: 60 });
    await engine.execute('SYSTEM RESTART REPLICAS');
    await engine.execute('CREATE USER operator');
    for (const [command, privilege] of [
      ['RESTART REPLICA plain', 'SYSTEM RESTART REPLICA'], ['RESTORE REPLICA plain', 'SYSTEM RESTORE REPLICA'],
      ["DROP REPLICA 'x' FROM TABLE plain", 'SYSTEM DROP REPLICA'],
    ]) {
      await assert.rejects(engine.execute(`SYSTEM ${command}`, { currentUser: 'operator' }), { code: 497 });
      await engine.execute(`GRANT ${privilege} ON default.plain TO operator`);
      await assert.rejects(engine.execute(`SYSTEM ${command}`, { currentUser: 'operator' }), { code: 36 });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
