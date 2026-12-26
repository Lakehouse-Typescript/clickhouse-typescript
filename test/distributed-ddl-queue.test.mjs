import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, RemoteClusterRegistry, ZooKeeperClient, loadClickHouseConfiguration } from '../dist/index.js';
import { ddlHostId, DistributedDdlQueue } from '../dist/distributed/ddl-queue.js';
import { queryNativeRemote } from '../dist/protocol/native-client.js';
import { KeeperServer } from './helpers/keeper-server.mjs';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(check) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail('Timed out waiting for distributed DDL');
}

async function startKeeper(root) {
  const port = await freePort();
  const raft = await freePort();
  const config = join(root, 'keeper.xml');
  await writeFile(config, `<clickhouse><logger><level>error</level><console>1</console></logger>
    <listen_host>127.0.0.1</listen_host><keeper_server><tcp_port>${port}</tcp_port><server_id>1</server_id>
    <log_storage_path>${root}/logs</log_storage_path><snapshot_storage_path>${root}/snapshots</snapshot_storage_path>
    <raft_configuration><server><id>1</id><hostname>127.0.0.1</hostname><port>${raft}</port></server></raft_configuration>
    </keeper_server></clickhouse>`);
  const child = spawn(process.env.CLICKHOUSE_KEEPER_BINARY, ['keeper', '--config-file', config], { stdio: 'ignore' });
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error('Keeper exited with ' + child.exitCode);
    return new Promise((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
  });
  return { child, port };
}

const replica = (port) => ({ host: '127.0.0.1', port, user: 'default', password: '', secure: false, compression: false });
const timeout = (value) => ({ querySettings: [{ name: 'distributed_ddl_task_timeout', value, important: true }] });

test('distributed DDL configuration reads worker identity and retention settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ddl-config-'));
  try {
    const config = join(root, 'config.xml');
    await writeFile(config, `<clickhouse><distributed_ddl><path>/ddl/tasks</path><replicas_path>/ddl/replicas</replicas_path>
      <host_name>127.0.0.1</host_name><task_max_lifetime>3600</task_max_lifetime>
      <max_tasks_in_queue>20</max_tasks_in_queue><cleanup_delay_period>5</cleanup_delay_period></distributed_ddl></clickhouse>`);
    assert.deepEqual((await loadClickHouseConfiguration(config)).distributedDdl, {
      path: '/ddl/tasks', replicasPath: '/ddl/replicas', hostName: '127.0.0.1',
      taskMaxLifetimeSeconds: 3600, maxTasksInQueue: 20, cleanupDelaySeconds: 5,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a replica reads the shared DDL result when the winner releases the lock before the owner lookup', async () => {
  const keeper = await new KeeperServer().start();
  const winner = new ZooKeeperClient([keeper.endpoint]);
  const host = replica(9000);
  const clusters = new RemoteClusterRegistry([
    { name: 'both', shards: [{ weight: 1, internalReplication: false, replicas: [host, replica(9001)] }] },
  ]);
  let executions = 0;
  let caughtUp = 0;
  const queue = new DistributedDdlQueue({
    endpoints: [keeper.endpoint], clusters, initiator: host, isLocal: async (_, port) => port === host.port,
    execute: async () => { executions++; },
    sharedTable: async () => ({ path: '/tables/t', catchUp: async () => { caughtUp++; } }),
  });
  try {
    const claim = queue.keeper.tryCreateEphemeral.bind(queue.keeper);
    queue.keeper.tryCreateEphemeral = async (path, data) => {
      if (!path.endsWith('/lock')) return claim(path, data);
      await winner.createEphemeral(path, Buffer.from('other'));
      const acquired = await claim(path, data);
      await winner.transaction([
        { kind: 'delete', path },
        { kind: 'create', path: path.replace(/\/lock$/, '/executed'), data: Buffer.from('0\n') },
      ]);
      return acquired;
    };
    const entry = await queue.enqueue('ALTER TABLE t ON CLUSTER both DROP PARTITION 1', [host], '');
    assert.equal(await queue.waitForHost(entry, host, AbortSignal.timeout(10_000), false, [host]), true);
    assert.equal(caughtUp, 1);
    assert.equal(executions, 0);
  } finally {
    await queue.close();
    winner.close();
    await keeper.stop();
  }
});

test('Keeper retains cluster DDL for a restarted host', {
  skip: !process.env.CLICKHOUSE_KEEPER_BINARY, timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ddl-queue-'));
  let keeper;
  let observer;
  let first;
  let second;
  let third;
  try {
    keeper = await startKeeper(root);
    const a = await freePort();
    const b = await freePort();
    const c = await freePort();
    const clusters = new RemoteClusterRegistry([
      { name: 'both', shards: [{ weight: 1, internalReplication: false, replicas: [replica(a), replica(b)] }] },
      { name: 'partial', shards: [{ weight: 1, internalReplication: false, replicas: [replica(a), replica(c)] }] },
      { name: 'aliases', shards: [{ weight: 1, internalReplication: false,
        replicas: [replica(a), { ...replica(a), host: 'localhost' }] }] },
    ]);
    const configuration = {
      clusters, keeperNodes: [{ host: '127.0.0.1', port: keeper.port }], macros: {},
      defaultReplicaPath: '/tables/{database}/{table}', defaultReplicaName: 'default',
      distributedDdl: { path: '/test-ddl/queue', replicasPath: '/test-ddl/replicas', hostName: '127.0.0.1' },
    };
    const open = async (name, port) => {
      const store = new MergeTreeStore(join(root, name), { mergeAfterParts: 100 });
      await store.open();
      const engine = new ClickHouseEngine(store, { configuration, localNativePort: port });
      await engine.startReplication();
      return engine;
    };
    first = await open('a', a);
    second = await open('b', b);
    observer = new ZooKeeperClient(configuration.keeperNodes);
    await waitFor(async () => await observer.exists('/test-ddl/replicas/' + ddlHostId(replica(a)) + '/active') !== undefined);
    await waitFor(async () => await observer.exists('/test-ddl/replicas/' + ddlHostId(replica(b)) + '/active') !== undefined);
    const created = await first.execute('CREATE DATABASE demo ON CLUSTER both', timeout('10'));
    assert.deepEqual(created.rows.map((row) => row.port).sort((x, y) => x - y), [a, b].sort((x, y) => x - y));
    assert.ok(created.rows.every((row) => row.status === 0n));
    const catalog = await first.execute("SELECT * FROM system.distributed_ddl_queue WHERE cluster='both' ORDER BY port");
    assert.equal(catalog.rows.length, 2);
    assert.ok(catalog.rows.every((row) => row.entry_version === 4 && row.initiator_port === a &&
      row.status === 'Finished' && row.exception_code === 0 && /^\d{4}-\d\d-\d\d /.test(row.query_create_time) &&
      row.query_finish_time >= row.query_create_time && row.query_duration_ms >= 0n));
    assert.deepEqual(catalog.rows[0].settings, [['distributed_ddl_task_timeout', '10']]);
    const failed = await first.execute('CREATE DATABASE demo ON CLUSTER both', {
      querySettings: [...timeout('10').querySettings, { name: 'distributed_ddl_output_mode', value: 'never_throw', important: true }],
    });
    assert.ok(failed.rows.every((row) => row.status === 82n && /Code: 82/.test(row.error)));
    const partial = await first.execute('CREATE DATABASE partialdb ON CLUSTER partial', {
      querySettings: [...timeout('10').querySettings, { name: 'distributed_ddl_output_mode', value: 'throw_only_active', important: true }],
    });
    assert.equal(partial.rows.find((row) => row.port === a).status, 0n);
    assert.equal(partial.rows.find((row) => row.port === c).status, null);
    const aliases = await first.execute('CREATE DATABASE aliasdb ON CLUSTER aliases', {
      querySettings: [...timeout('10').querySettings, { name: 'distributed_ddl_output_mode', value: 'throw_only_active', important: true }],
    });
    assert.equal(aliases.rows.find((row) => row.host === '127.0.0.1').status, 0n);
    assert.equal(aliases.rows.find((row) => row.host === 'localhost').status, null);
    third = await open('c', c);
    await waitFor(async () => (await third.execute('SHOW DATABASES')).rows.some((row) => row.name === 'partialdb'));
    await first.execute('CREATE TABLE demo.t ON CLUSTER both (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id', timeout('10'));
    for (const engine of [first, second]) {
      await engine.execute('SYSTEM STOP MERGES demo.t');
      await engine.execute('INSERT INTO demo.t VALUES (1, 10)');
      await engine.execute('ALTER TABLE demo.t UPDATE v=v+1 WHERE id=1');
    }
    const killed = await first.execute(
      'KILL MUTATION ON CLUSTER both WHERE database={db:String} AND table={table:String} AND is_done=0',
      { ...timeout('10'), queryParameters: { db: 'demo', table: 't' } },
    );
    assert.equal(killed.rows.length, 2);
    for (const engine of [first, second]) {
      assert.equal((await engine.execute("SELECT count() AS n FROM system.mutations WHERE database='demo'")).rows[0].n, 0n);
    }
    await first.execute('CREATE DATABASE viewdb ON CLUSTER both', timeout('10'));
    await first.execute('CREATE TABLE demo.out ON CLUSTER both (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id', timeout('10'));
    const viewOptions = { ...timeout('10'), defaultDatabase: 'demo' };
    await first.execute('CREATE VIEW viewdb.v ON CLUSTER both AS WITH c AS (SELECT id FROM t) SELECT id FROM c', viewOptions);
    await first.execute('CREATE OR REPLACE VIEW viewdb.v ON CLUSTER both AS SELECT id + 1 AS id FROM t', viewOptions);
    await first.execute('CREATE MATERIALIZED VIEW viewdb.mv ON CLUSTER both TO out AS SELECT id,v FROM t', viewOptions);
    for (const engine of [first, second]) {
      assert.equal((await engine.execute('SELECT id FROM viewdb.v')).rows[0].id, 2n);
      await engine.execute('INSERT INTO demo.t VALUES (2, 20)');
      assert.deepEqual((await engine.execute('SELECT id,v FROM demo.out')).rows, [{ id: 2n, v: 20n }]);
    }
    await first.execute('DROP VIEW viewdb.mv ON CLUSTER both SYNC', timeout('10'));
    await first.execute('DROP VIEW viewdb.v ON CLUSTER both', timeout('10'));
    await first.execute('DROP DATABASE viewdb ON CLUSTER both', timeout('10'));
    await second.closeReplication();
    second = undefined;
    const queued = await first.execute('DROP TABLE demo.t ON CLUSTER both', timeout('0'));
    assert.equal(queued.kind, 'command');
    assert.ok((await observer.getChildren('/test-ddl/queue')).length >= 3);
    second = await open('b', b);
    await waitFor(async () => !(await second.execute('SHOW TABLES FROM demo')).rows.some((row) => row.name === 't'));
    await first.execute('DROP DATABASE demo ON CLUSTER both', timeout('10'));
  } finally {
    await Promise.all([first?.closeReplication(), second?.closeReplication(), third?.closeReplication()]);
    observer?.close();
    if (keeper !== undefined && keeper.child.exitCode === null) {
      keeper.child.kill();
      await once(keeper.child, 'exit');
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('Keeper removes old DDL entries after active workers release them', {
  skip: !process.env.CLICKHOUSE_KEEPER_BINARY, timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ddl-cleanup-'));
  let keeper;
  let engine;
  let observer;
  try {
    keeper = await startKeeper(root);
    const port = await freePort();
    const clusters = new RemoteClusterRegistry([
      { name: 'local', shards: [{ weight: 1, internalReplication: false, replicas: [replica(port)] }] },
    ]);
    const keeperNodes = [{ host: '127.0.0.1', port: keeper.port }];
    const store = new MergeTreeStore(join(root, 'data'));
    await store.open();
    engine = new ClickHouseEngine(store, { localNativePort: port, configuration: {
      clusters, keeperNodes, macros: {}, defaultReplicaPath: '/tables/{database}/{table}', defaultReplicaName: 'default',
      distributedDdl: { path: '/cleanup/queue', replicasPath: '/cleanup/replicas', maxTasksInQueue: 1, cleanupDelaySeconds: 1 },
    } });
    await engine.startReplication();
    observer = new ZooKeeperClient(keeperNodes);
    await engine.execute('CREATE DATABASE first ON CLUSTER local', timeout('10'));
    const first = '/cleanup/queue/' + (await observer.getChildren('/cleanup/queue'))[0];
    await observer.createPersistent(first + '/active/inuse');
    await engine.execute('CREATE DATABASE second ON CLUSTER local', timeout('10'));
    await engine.execute('CREATE DATABASE third ON CLUSTER local', timeout('10'));
    await delay(1500);
    assert.notEqual(await observer.exists(first), undefined);
    await observer.delete(first + '/active/inuse');
    await waitFor(async () => await observer.exists(first) === undefined);
    assert.equal((await engine.execute("SELECT count() AS n FROM system.distributed_ddl_queue WHERE cluster='local'")).rows[0].n, 2n);
  } finally {
    await engine?.closeReplication();
    observer?.close();
    if (keeper !== undefined && keeper.child.exitCode === null) {
      keeper.child.kill();
      await once(keeper.child, 'exit');
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('closing the DDL worker publishes an in-flight result', {
  skip: !process.env.CLICKHOUSE_KEEPER_BINARY, timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ddl-close-'));
  let keeper;
  let queue;
  let observer;
  let release;
  try {
    keeper = await startKeeper(root);
    const host = replica(await freePort());
    const clusters = new RemoteClusterRegistry([
      { name: 'local', shards: [{ weight: 1, internalReplication: false, replicas: [host] }] },
    ]);
    const endpoints = [{ host: '127.0.0.1', port: keeper.port }];
    let entered = false;
    const execution = new Promise((resolve) => { release = resolve; });
    queue = new DistributedDdlQueue({ endpoints, clusters, initiator: host, path: '/close/queue', replicasPath: '/close/replicas',
      isLocal: async () => true, execute: async () => { entered = true; await execution; } });
    observer = new ZooKeeperClient(endpoints);
    const path = await queue.enqueue('CREATE DATABASE demo ON CLUSTER local', [host], '');
    await waitFor(() => entered);
    let closed = false;
    const closing = queue.close().then(() => { closed = true; });
    await delay(100);
    assert.equal(closed, false);
    release();
    await closing;
    assert.equal((await observer.getData(path + '/finished/' + ddlHostId(host))).data.toString(), '0\n');
  } finally {
    release?.();
    await queue?.close();
    observer?.close();
    if (keeper !== undefined && keeper.child.exitCode === null) {
      keeper.child.kill();
      await once(keeper.child, 'exit');
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('distributed DDL interoperates with a native ClickHouse server', {
  skip: !process.env.CLICKHOUSE_KEEPER_BINARY || !process.env.CLICKHOUSE_REFERENCE_BINARY, timeout: 90_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-native-ddl-'));
  let keeper;
  let native;
  let engine;
  let log = '';
  try {
    keeper = await startKeeper(root);
    const nativePort = await freePort();
    const localPort = await freePort();
    const httpPort = await freePort();
    const config = join(root, 'server.xml');
    await writeFile(config, `<clickhouse>
      <logger><level>error</level><console>1</console></logger>
      <path>${root}/native/</path><tmp_path>${root}/tmp/</tmp_path>
      <user_files_path>${root}/user_files/</user_files_path><format_schema_path>${root}/schemas/</format_schema_path>
      <listen_host>127.0.0.1</listen_host><tcp_port>${nativePort}</tcp_port><http_port>${httpPort}</http_port>
      <max_thread_pool_size>256</max_thread_pool_size><background_pool_size>16</background_pool_size>
      <background_schedule_pool_size>8</background_schedule_pool_size>
      <background_message_broker_schedule_pool_size>2</background_message_broker_schedule_pool_size>
      <background_distributed_schedule_pool_size>2</background_distributed_schedule_pool_size>
      <profiles><default><max_threads>2</max_threads></default></profiles>
      <users><default><password></password><networks><ip>127.0.0.1</ip></networks><profile>default</profile>
      <quota>default</quota><access_management>1</access_management></default></users>
      <quotas><default><interval><duration>3600</duration></interval></default></quotas>
      <zookeeper><node><host>127.0.0.1</host><port>${keeper.port}</port></node></zookeeper>
      <remote_servers><mixed><shard>
      <replica><host>127.0.0.1</host><port>${localPort}</port></replica>
      <replica><host>127.0.0.1</host><port>${nativePort}</port></replica>
      </shard></mixed></remote_servers><distributed_ddl><host_name>127.0.0.1</host_name></distributed_ddl>
      </clickhouse>`);
    native = spawn(process.env.CLICKHOUSE_REFERENCE_BINARY, ['server', '--config-file', config], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    native.stderr.on('data', (chunk) => { log = (log + chunk).slice(-8000); });
    await waitFor(async () => {
      if (native.exitCode !== null) throw new Error(`ClickHouse exited with ${native.exitCode}: ${log}`);
      return new Promise((resolve) => {
        const socket = createConnection({ host: '127.0.0.1', port: nativePort });
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', () => resolve(false));
      });
    });
    const clusters = new RemoteClusterRegistry([
      { name: 'mixed', shards: [{ weight: 1, internalReplication: false, replicas: [replica(localPort), replica(nativePort)] }] },
    ]);
    const store = new MergeTreeStore(join(root, 'typescript'));
    await store.open();
    engine = new ClickHouseEngine(store, { localNativePort: localPort, localNativeHost: '127.0.0.1', configuration: {
      clusters, keeperNodes: [{ host: '127.0.0.1', port: keeper.port }], macros: {},
      defaultReplicaPath: '/tables/{database}/{table}', defaultReplicaName: 'default',
    } });
    await engine.startReplication();
    const created = await engine.execute('CREATE DATABASE ts_demo ON CLUSTER mixed', timeout('10'));
    assert.ok(created.rows.length === 2 && created.rows.every((row) => row.status === 0n));
    const remote = await queryNativeRemote(replica(nativePort), 'CREATE DATABASE native_demo ON CLUSTER mixed', timeout('10').querySettings);
    assert.ok(remote.rows.length === 2 && remote.rows.every((row) => row.status === 0n));
    await queryNativeRemote(replica(nativePort), 'CREATE TABLE native_demo.t ON CLUSTER mixed (id UInt64) ENGINE=MergeTree ORDER BY id', timeout('10').querySettings);
    assert.equal((await engine.execute('SELECT count() AS n FROM native_demo.t')).rows[0].n, 0n);
    await engine.execute('CREATE TABLE ts_demo.t ON CLUSTER mixed (id UInt64) ENGINE=MergeTree ORDER BY id', timeout('10'));
    await queryNativeRemote(replica(nativePort), 'SELECT count() AS n FROM ts_demo.t');
    await queryNativeRemote(replica(nativePort), 'CREATE VIEW native_demo.v ON CLUSTER mixed AS SELECT id FROM native_demo.t', timeout('10').querySettings);
    await engine.execute('CREATE TABLE native_demo.out ON CLUSTER mixed (id UInt64) ENGINE=MergeTree ORDER BY id', timeout('10'));
    await queryNativeRemote(replica(nativePort), 'CREATE MATERIALIZED VIEW native_demo.mv ON CLUSTER mixed TO native_demo.out AS SELECT id FROM native_demo.t', timeout('10').querySettings);
    await queryNativeRemote(replica(nativePort), 'CREATE MATERIALIZED VIEW native_demo.owned ON CLUSTER mixed ENGINE=MergeTree ORDER BY id AS SELECT id FROM native_demo.t', timeout('10').querySettings);
    await engine.execute('CREATE VIEW ts_demo.v ON CLUSTER mixed (id String) AS SELECT id FROM ts_demo.t', timeout('10'));
    await engine.execute('CREATE TABLE ts_demo.out ON CLUSTER mixed (id String) ENGINE=MergeTree ORDER BY id', timeout('10'));
    await engine.execute('CREATE MATERIALIZED VIEW ts_demo.mv ON CLUSTER mixed TO ts_demo.out (id String) AS SELECT id FROM ts_demo.t', timeout('10'));
    await engine.execute('CREATE MATERIALIZED VIEW ts_demo.owned ON CLUSTER mixed (id String) ENGINE=MergeTree ORDER BY id AS SELECT id FROM ts_demo.t', timeout('10'));
    await queryNativeRemote(replica(nativePort), 'INSERT INTO ts_demo.t VALUES (9)');
    assert.deepEqual((await queryNativeRemote(replica(nativePort), 'SELECT id, toTypeName(id) AS type FROM ts_demo.v')).rows, [{ id: '9', type: 'String' }]);
    assert.deepEqual((await queryNativeRemote(replica(nativePort), 'SELECT id FROM ts_demo.out')).rows, [{ id: '9' }]);
    assert.deepEqual((await queryNativeRemote(replica(nativePort), 'SELECT id FROM ts_demo.mv')).rows, [{ id: '9' }]);
    assert.deepEqual((await queryNativeRemote(replica(nativePort), 'SELECT id FROM ts_demo.owned')).rows, [{ id: '9' }]);
    await engine.execute('INSERT INTO native_demo.t VALUES (7)');
    assert.deepEqual((await engine.execute('SELECT id FROM native_demo.v')).rows, [{ id: 7n }]);
    assert.deepEqual((await engine.execute('SELECT id FROM native_demo.out')).rows, [{ id: 7n }]);
    assert.deepEqual((await engine.execute('SELECT id FROM native_demo.mv')).rows, [{ id: 7n }]);
    assert.deepEqual((await engine.execute('SELECT id FROM native_demo.owned')).rows, [{ id: 7n }]);
    await engine.execute('CREATE MATERIALIZED VIEW ts_demo.pop ON CLUSTER mixed ENGINE=MergeTree ORDER BY id POPULATE AS SELECT id FROM ts_demo.t', timeout('10'));
    assert.deepEqual((await queryNativeRemote(replica(nativePort), 'SELECT id FROM ts_demo.pop')).rows, [{ id: 9n }]);
    await queryNativeRemote(replica(nativePort), 'CREATE MATERIALIZED VIEW native_demo.pop ON CLUSTER mixed ENGINE=MergeTree ORDER BY id POPULATE AS SELECT id FROM native_demo.t', timeout('10').querySettings);
    assert.deepEqual((await engine.execute('SELECT id FROM native_demo.pop')).rows, [{ id: 7n }]);
    await engine.execute('CREATE MATERIALIZED VIEW ts_demo.cte ON CLUSTER mixed AS WITH c AS (SELECT id FROM ts_demo.t) SELECT id FROM c UNION ALL SELECT id FROM ts_demo.t', timeout('10'));
    await queryNativeRemote(replica(nativePort), 'INSERT INTO ts_demo.t VALUES (10)');
    assert.deepEqual((await queryNativeRemote(replica(nativePort), 'SELECT id FROM ts_demo.cte')).rows, [{ id: 10n }]);
    await queryNativeRemote(replica(nativePort), 'CREATE MATERIALIZED VIEW native_demo.nested ON CLUSTER mixed AS SELECT id FROM (SELECT id FROM native_demo.t) q', timeout('10').querySettings);
    await engine.execute('INSERT INTO native_demo.t VALUES (8)');
    assert.deepEqual((await engine.execute('SELECT id FROM native_demo.nested')).rows, [{ id: 8n }]);
    await engine.execute('DROP VIEW native_demo.mv ON CLUSTER mixed', timeout('10'));
    await queryNativeRemote(replica(nativePort), 'DROP VIEW native_demo.v ON CLUSTER mixed', timeout('10').querySettings);
    const duplicate = await engine.execute('CREATE DATABASE native_demo ON CLUSTER mixed', {
      querySettings: [...timeout('10').querySettings, { name: 'distributed_ddl_output_mode', value: 'never_throw', important: true }],
    });
    assert.ok(duplicate.rows.length === 2 && duplicate.rows.every((row) => row.status === 82n));
    const catalog = await queryNativeRemote(replica(nativePort), "SELECT count() AS n FROM system.distributed_ddl_queue WHERE cluster='mixed' AND status='Finished'");
    assert.ok(catalog.rows[0].n >= 10n);
    assert.ok((await engine.execute("SELECT count() AS n FROM system.distributed_ddl_queue WHERE cluster='mixed' AND status='Finished'")).rows[0].n >= 10n);
    await engine.execute('DROP DATABASE ts_demo ON CLUSTER mixed', timeout('10'));
    await queryNativeRemote(replica(nativePort), 'DROP DATABASE native_demo ON CLUSTER mixed', timeout('10').querySettings);
  } finally {
    await engine?.closeReplication();
    for (const child of [native, keeper?.child]) {
      if (child === undefined || child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});
