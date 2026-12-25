import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import {
  ClickHouseEngine, MergeTreeStore, RemoteClusterRegistry, ZooKeeperClient, closeHttpServer, createHttpServer,
} from '../dist/index.js';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForPort(port, child) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (child.exitCode !== null) throw new Error(`Keeper exited with ${child.exitCode}`);
    const connected = await new Promise((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (connected) return;
    await delay(100);
  }
  throw new Error('Keeper did not start');
}

async function waitFor(check) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail('Timed out waiting for replica work');
}

const timeout = (seconds) => ({ querySettings: [{ name: 'receive_timeout', value: String(seconds), important: true }] });

test('replica commands validate tables, syntax, and privileges', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-sync-replica-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE t (x UInt64) ENGINE=MergeTree ORDER BY x');
    await engine.execute('CREATE USER operator');
    await assert.rejects(engine.execute('SYSTEM SYNC REPLICA t', { currentUser: 'operator' }), /SYSTEM SYNC REPLICA/);
    await engine.execute('GRANT SYSTEM SYNC REPLICA ON default.t TO operator');
    await assert.rejects(engine.execute('SYSTEM SYNC REPLICA t LIGHTWEIGHT', { currentUser: 'operator' }), /not replicated/);
    await engine.execute('SYSTEM SYNC REPLICA missing IF EXISTS PULL');
    await assert.rejects(engine.execute('SYSTEM SYNC REPLICA t PULL STRICT'), /Unexpected|Expected/);
    assert.equal((await engine.execute('SELECT count() AS n FROM system.replicas')).rows[0].n, 0n);
    assert.equal((await engine.execute('SELECT count() AS n FROM system.replication_queue')).rows[0].n, 0n);
    assert.ok((await engine.execute('DESCRIBE TABLE system.replicas')).rows.some((row) => row.name === 'log_pointer'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('replica queues, log pulls, fetches, and sends can be controlled independently', {
  skip: !process.env.CLICKHOUSE_KEEPER_BINARY, timeout: 240_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-keeper-controls-'));
  const keeperPort = await freePort();
  const raftPort = await freePort();
  const portA = await freePort();
  const portB = await freePort();
  const config = join(root, 'keeper.xml');
  await writeFile(config, `<clickhouse>
    <logger><level>warning</level><console>1</console></logger><listen_host>127.0.0.1</listen_host>
    <keeper_server><tcp_port>${keeperPort}</tcp_port><server_id>1</server_id>
      <log_storage_path>${root}/logs</log_storage_path><snapshot_storage_path>${root}/snapshots</snapshot_storage_path>
      <coordination_settings><operation_timeout_ms>10000</operation_timeout_ms></coordination_settings>
      <raft_configuration><server><id>1</id><hostname>127.0.0.1</hostname><port>${raftPort}</port></server></raft_configuration>
    </keeper_server></clickhouse>`);
  const keeper = spawn(process.env.CLICKHOUSE_KEEPER_BINARY, ['keeper', '--config-file', config], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let keeperLog = '';
  keeper.stderr.on('data', (chunk) => { keeperLog = (keeperLog + chunk).slice(-8000); });
  const replicas = [];
  let observer;
  try {
    await waitForPort(keeperPort, keeper);
    observer = new ZooKeeperClient([{ host: '127.0.0.1', port: keeperPort }]);
    await observer.ensurePath('/controls-test');
    const versionPath = '/controls-test/version-check';
    await observer.createPersistent(versionPath, Buffer.from('initial'));
    assert.equal((await observer.getData(versionPath)).stat.version, 0);
    await observer.transaction([{ kind: 'check', path: versionPath, version: 0 }]);
    await observer.setData(versionPath, Buffer.from('updated'), 0);
    await assert.rejects(observer.transaction([
      { kind: 'create', path: '/controls-test/version-rollback' },
      { kind: 'check', path: versionPath, version: 0 },
    ]), /version/i);
    assert.equal(await observer.exists('/controls-test/version-rollback'), undefined);
    await assert.rejects(observer.transaction([
      { kind: 'setData', path: versionPath, data: Buffer.from('stale'), version: 0 },
    ]), /version/i);
    await assert.rejects(observer.transaction([{ kind: 'delete', path: versionPath, version: 0 }]), /version/i);
    assert.equal((await observer.getData(versionPath)).data.toString(), 'updated');
    await observer.createPersistent('/controls-test/version-zero');
    await observer.transaction([{ kind: 'setData', path: '/controls-test/version-zero', data: Buffer.from('valid'), version: 0 }]);
    await observer.createPersistent('/controls-test/version-delete');
    await observer.transaction([{ kind: 'delete', path: '/controls-test/version-delete', version: 0 }]);
    assert.equal(await observer.exists('/controls-test/version-delete'), undefined);
    const configuration = {
      clusters: new RemoteClusterRegistry(), keeperNodes: [{ host: '127.0.0.1', port: keeperPort }],
      macros: {}, defaultReplicaPath: '/controls-test/default', defaultReplicaName: 'default',
    };
    async function startReplica(name, port, prepare) {
      const store = new MergeTreeStore(join(root, name), { mergeAfterParts: 100 });
      await store.open();
      const engine = new ClickHouseEngine(store, {
        configuration, replicationHost: '127.0.0.1', replicationPort: port,
      });
      if (prepare !== undefined) await prepare(engine);
      const server = createHttpServer(engine);
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      const replica = { engine, server, store };
      replicas.push(replica);
      await engine.startReplication();
      return replica;
    }
    const a = await startReplica('a', portA);
    const b = await startReplica('b', portB);
    for (const [name, replica] of [['a', a], ['b', b]]) {
      await replica.engine.execute(`CREATE TABLE t (x UInt64) ENGINE=ReplicatedMergeTree('/controls-test/table','${name}') ORDER BY x`);
    }
    const count = async () => (await a.engine.execute('SELECT count() AS n FROM t')).rows[0].n;
    await a.engine.execute('SYSTEM STOP REPLICATION QUEUES t');
    await b.engine.execute('INSERT INTO t VALUES (1)');
    await a.engine.execute('SYSTEM SYNC REPLICA t PULL');
    assert.equal(await count(), 0n);
    assert.deepEqual((await a.engine.execute(
      'SELECT replica_name,queue_size,inserts_in_queue,total_replicas,active_replicas FROM system.replicas',
    )).rows, [{ replica_name: 'a', queue_size: 1, inserts_in_queue: 1, total_replicas: 2, active_replicas: 2 }]);
    const queue = (await a.engine.execute(
      'SELECT type,source_replica,position,create_time,new_part_name FROM system.replication_queue',
    )).rows;
    assert.equal(queue.length, 1);
    assert.equal(queue[0].type, 'GET_PART');
    assert.equal(queue[0].source_replica, 'b');
    assert.equal(queue[0].position, 0);
    assert.match(queue[0].create_time, /^\d{4}-\d{2}-\d{2} /);
    assert.notEqual(queue[0].create_time, '1970-01-01 00:00:00');
    assert.ok(queue[0].new_part_name);
    await a.engine.execute('CREATE USER observer');
    await a.engine.execute('GRANT SELECT ON system.replicas TO observer');
    await a.engine.execute('GRANT SELECT ON system.replication_queue TO observer');
    const observerOptions = { currentUser: 'observer' };
    assert.equal((await a.engine.execute('SELECT count() AS n FROM system.replicas', observerOptions)).rows[0].n, 0n);
    assert.equal((await a.engine.execute('SELECT count() AS n FROM system.replication_queue', observerOptions)).rows[0].n, 0n);
    await a.engine.execute('GRANT SHOW TABLES ON default.t TO observer');
    assert.equal((await a.engine.execute('SELECT count() AS n FROM system.replicas', observerOptions)).rows[0].n, 1n);
    assert.equal((await a.engine.execute('SELECT count() AS n FROM system.replication_queue', observerOptions)).rows[0].n, 1n);
    await a.engine.execute("SYSTEM SYNC REPLICA t LIGHTWEIGHT FROM 'a'", timeout(0));
    await assert.rejects(a.engine.execute("SYSTEM SYNC REPLICA t LIGHTWEIGHT FROM 'b'", timeout(0)), /timed out/);
    await assert.rejects(a.engine.execute("SYSTEM SYNC REPLICA t LIGHTWEIGHT FROM 'missing'"), /does not exist/);
    await assert.rejects(a.engine.execute('SYSTEM SYNC REPLICA t STRICT', timeout(0)), /timed out/);
    await a.engine.execute('SYSTEM START REPLICATION QUEUES t');
    await a.engine.execute('SYSTEM SYNC REPLICA t', timeout(10));
    assert.equal(await count(), 1n);

    await a.engine.execute('SYSTEM STOP PULLING REPLICATION LOG t');
    await b.engine.execute('INSERT INTO t VALUES (2)');
    await assert.rejects(a.engine.execute('SYSTEM SYNC REPLICA t PULL'), /Log pulling is cancelled/);
    await a.engine.execute('SYSTEM STOP FETCHES t');
    await a.engine.execute('SYSTEM START PULLING REPLICATION LOG t');
    await a.engine.execute('SYSTEM SYNC REPLICA t PULL');
    await assert.rejects(a.engine.execute('SYSTEM SYNC REPLICA t LIGHTWEIGHT', timeout(0)), /timed out/);
    await b.engine.execute('SYSTEM STOP REPLICATED SENDS t');
    await a.engine.execute('SYSTEM START FETCHES t');
    await assert.rejects(a.engine.execute('SYSTEM SYNC REPLICA t', timeout(1)), /timed out/);
    assert.equal(await count(), 1n);
    const failed = (await a.engine.execute(
      'SELECT num_tries,last_exception FROM system.replication_queue',
    )).rows[0];
    assert.ok(failed.num_tries > 0);
    assert.match(failed.last_exception, /fetch replicated part/);
    await b.engine.execute('SYSTEM START REPLICATED SENDS t');
    await a.engine.execute('SYSTEM SYNC REPLICA t', timeout(10));
    assert.equal(await count(), 2n);

    for (const [name, replica] of [['a', a], ['b', b]]) {
      await replica.engine.execute(`CREATE TABLE ttl_table (id UInt64, p UInt8, d Date) ` +
        `ENGINE=ReplicatedMergeTree('/controls-test/ttl_table','${name}') PARTITION BY p ORDER BY id ` +
        'TTL d SETTINGS merge_with_ttl_timeout=0');
      await replica.engine.execute('SYSTEM STOP TTL MERGES ttl_table');
    }
    await b.engine.execute("INSERT INTO ttl_table VALUES (1,1,'2000-01-01'),(2,1,'2100-01-01'),(3,2,'2000-01-01')");
    await a.engine.execute('SYSTEM SYNC REPLICA ttl_table', timeout(10));
    const ttlIds = async (replica) => (await replica.engine.execute(
      'SELECT id FROM ttl_table ORDER BY id',
    )).rows.map((row) => row.id);
    assert.deepEqual(await ttlIds(a), [1n, 2n, 3n]);
    await b.engine.execute('SYSTEM START TTL MERGES ttl_table');
    for (let attempt = 0; (await ttlIds(b)).length !== 1; attempt++) {
      if (attempt >= 150) throw new Error('Replicated TTL did not complete');
      await delay(100);
    }
    await a.engine.execute('SYSTEM SYNC REPLICA ttl_table', timeout(10));
    assert.deepEqual(await ttlIds(a), [2n]);
    await b.engine.execute('SYSTEM STOP TTL MERGES ttl_table');

    await a.engine.execute("CREATE TABLE settings_table (id UInt64, d Date) " +
      "ENGINE=ReplicatedMergeTree('/controls-test/settings_table','a') ORDER BY id TTL d " +
      'SETTINGS merge_with_ttl_timeout=11, ttl_only_drop_parts=1');
    const settingsPath = '/controls-test/settings_table/metadata';
    const oldSignature = JSON.parse((await observer.getData(settingsPath)).data.toString('utf8'));
    oldSignature.mergeWithTtlTimeout = 11;
    oldSignature.ttlOnlyDropParts = true;
    await observer.setData(settingsPath, Buffer.from(JSON.stringify(oldSignature)));
    await b.engine.execute("CREATE TABLE settings_table (id UInt64, d Date) " +
      "ENGINE=ReplicatedMergeTree('/controls-test/settings_table','b') ORDER BY id TTL d " +
      'SETTINGS merge_with_ttl_timeout=22, ttl_only_drop_parts=0');
    await a.engine.execute('ALTER TABLE settings_table MODIFY SETTING merge_with_ttl_timeout=5, ' +
      'materialize_ttl_recalculate_only=1');
    assert.match((await a.engine.execute('SHOW CREATE TABLE settings_table')).rows[0].statement,
      /merge_with_ttl_timeout = 5/);
    assert.match((await b.engine.execute('SHOW CREATE TABLE settings_table')).rows[0].statement,
      /merge_with_ttl_timeout = 22/);
    await assert.rejects(a.engine.execute('ALTER TABLE settings_table MODIFY SETTING non_replicated_deduplication_window=1'),
      /non-replicated/);
    await a.engine.execute('ALTER TABLE settings_table RESET SETTING merge_with_ttl_timeout, materialize_ttl_recalculate_only');
    assert.doesNotMatch((await a.engine.execute('SHOW CREATE TABLE settings_table')).rows[0].statement,
      /merge_with_ttl_timeout|materialize_ttl_recalculate_only/);
    await assert.rejects(b.engine.execute("CREATE TABLE mismatch (id UInt64, d Date) " +
      "ENGINE=ReplicatedMergeTree('/controls-test/settings_table','c') ORDER BY id TTL d + INTERVAL 1 DAY"),
    /schema.*does not match/);

    await a.engine.execute('SYSTEM STOP REPLICATION QUEUES t');
    await b.engine.execute('INSERT INTO t VALUES (3)');
    await a.engine.execute('SYSTEM SYNC REPLICA t PULL');
    assert.equal((await observer.getChildren('/controls-test/table/replicas/a/queue')).length, 1);

    for (const [name, replica] of [['a', a], ['b', b]]) {
      await replica.engine.execute('CREATE TABLE materialized_ttl (id UInt64, p UInt8, d Date) ' +
        `ENGINE=ReplicatedMergeTree('/controls-test/materialized_ttl','${name}') PARTITION BY p ORDER BY id TTL d`);
      await replica.engine.execute('SYSTEM STOP TTL MERGES materialized_ttl');
      await replica.engine.execute('SYSTEM STOP MERGES materialized_ttl');
    }
    await a.engine.execute("INSERT INTO materialized_ttl VALUES (1,1,'2000-01-01'),(2,2,'2000-01-01')");
    await b.engine.execute('SYSTEM SYNC REPLICA materialized_ttl', timeout(10));
    await a.engine.execute("ALTER TABLE materialized_ttl MATERIALIZE TTL IN PARTITION ID '1'");
    await a.engine.execute("INSERT INTO materialized_ttl VALUES (3,1,'2000-01-01')");
    await b.engine.execute('SYSTEM SYNC REPLICA materialized_ttl', timeout(10));
    const ttlMutations = async (replica) => (await replica.engine.execute(
      "SELECT is_done FROM system.mutations WHERE table='materialized_ttl'",
    )).rows;
    await waitFor(async () => (await ttlMutations(b))[0]?.is_done === 0);

    for (const [name, replica] of [['a', a], ['b', b]]) {
      await replica.engine.execute('CREATE TABLE altered_ttl (id UInt64, d Date) ' +
        `ENGINE=ReplicatedMergeTree('/controls-test/altered_ttl','${name}') ORDER BY id`);
      await replica.engine.execute('SYSTEM STOP TTL MERGES altered_ttl');
      await replica.engine.execute('SYSTEM STOP MERGES altered_ttl');
    }
    await a.engine.execute("INSERT INTO altered_ttl VALUES (1,'2000-01-01'),(2,'2100-01-01')");
    await b.engine.execute('SYSTEM SYNC REPLICA altered_ttl', timeout(10));
    await b.engine.execute('SYSTEM STOP REPLICATION QUEUES altered_ttl');
    await a.engine.execute('ALTER TABLE altered_ttl MODIFY TTL d + INTERVAL 1 YEAR ' +
      'SETTINGS materialize_ttl_after_modify=0');
    await b.engine.execute('SYSTEM SYNC REPLICA altered_ttl PULL');
    assert.doesNotMatch((await b.engine.execute('SHOW CREATE TABLE altered_ttl')).rows[0].statement, / TTL /);
    assert.equal((await b.engine.execute("SELECT type FROM system.replication_queue WHERE table='altered_ttl'"))
      .rows[0].type, 'ALTER_METADATA');
    await assert.rejects(b.engine.execute('SYSTEM SYNC REPLICA altered_ttl', timeout(0)), /timed out/);
    await b.engine.execute('SYSTEM START REPLICATION QUEUES altered_ttl');
    await b.engine.execute('SYSTEM SYNC REPLICA altered_ttl', timeout(10));
    assert.match((await b.engine.execute('SHOW CREATE TABLE altered_ttl')).rows[0].statement, /TTL d \+ toIntervalYear\(1\)/);
    const alteredMutations = async (replica) => (await replica.engine.execute(
      "SELECT is_done FROM system.mutations WHERE table='altered_ttl'",
    )).rows;
    await b.engine.execute('SYSTEM STOP REPLICATION QUEUES altered_ttl');
    await a.engine.execute('ALTER TABLE altered_ttl MODIFY TTL d');
    await b.engine.execute('SYSTEM SYNC REPLICA altered_ttl PULL');
    await delay(750);
    assert.deepEqual(await alteredMutations(b), []);
    await b.engine.execute('SYSTEM START REPLICATION QUEUES altered_ttl');
    await b.engine.execute('SYSTEM SYNC REPLICA altered_ttl', timeout(10));
    assert.match((await b.engine.execute('SHOW CREATE TABLE altered_ttl')).rows[0].statement, /TTL d\n/);
    await waitFor(async () => (await alteredMutations(b))[0]?.is_done === 0);

    for (const [name, replica] of [['a', a], ['b', b]]) {
      await replica.engine.execute('CREATE TABLE sync_ttl (id UInt64, d Date) ' +
        `ENGINE=ReplicatedMergeTree('/controls-test/sync_ttl','${name}') ORDER BY id TTL d`);
      await replica.engine.execute('SYSTEM STOP TTL MERGES sync_ttl');
      await replica.engine.execute('SYSTEM STOP MERGES sync_ttl');
    }
    await a.engine.execute("INSERT INTO sync_ttl VALUES (1,'2000-01-01'),(2,'2100-01-01')");
    await b.engine.execute('SYSTEM SYNC REPLICA sync_ttl', timeout(10));
    await a.engine.execute('SYSTEM START MERGES sync_ttl');
    let syncSettled = false;
    const waitingForBoth = a.engine.execute('ALTER TABLE sync_ttl MATERIALIZE TTL SETTINGS mutations_sync=2')
      .then(() => { syncSettled = true; }, (error) => { syncSettled = true; return error; });
    await waitFor(async () => (await a.engine.execute(
      "SELECT is_done FROM system.mutations WHERE table='sync_ttl'",
    )).rows[0]?.is_done === 1);
    await delay(750);
    assert.equal(syncSettled, false);
    await b.engine.execute('SYSTEM START MERGES sync_ttl');
    assert.equal(await waitingForBoth, undefined);

    for (const [name, replica] of [['a', a], ['b', b]]) {
      await replica.engine.execute('CREATE TABLE sync_rows (id UInt64, v UInt64) ' +
        `ENGINE=ReplicatedMergeTree('/controls-test/sync_rows','${name}') ORDER BY id`);
    }
    await a.engine.execute('INSERT INTO sync_rows VALUES (1,0),(2,0)');
    await b.engine.execute('SYSTEM SYNC REPLICA sync_rows', timeout(10));
    await b.engine.execute('SYSTEM STOP REPLICATION QUEUES sync_rows');
    let rowSyncSettled = false;
    const rowSync = a.engine.execute('ALTER TABLE sync_rows UPDATE v=5 WHERE id=1 SETTINGS mutations_sync=2')
      .then(() => { rowSyncSettled = true; }, (error) => { rowSyncSettled = true; return error; });
    await waitFor(async () => (await a.engine.execute('SELECT v FROM sync_rows WHERE id=1')).rows[0]?.v === 5n);
    await delay(750);
    assert.equal(rowSyncSettled, false);
    await b.engine.execute('SYSTEM START REPLICATION QUEUES sync_rows');
    assert.equal(await rowSync, undefined);
    assert.equal((await b.engine.execute('SELECT v FROM sync_rows WHERE id=1')).rows[0].v, 5n);

    for (const replica of [a, b]) await replica.engine.execute('SYSTEM STOP MERGES sync_rows');
    await a.engine.execute('ALTER TABLE sync_rows UPDATE v=v+1 WHERE id=1');
    await a.engine.execute('INSERT INTO sync_rows VALUES (3,30)');
    await a.engine.execute('ALTER TABLE sync_rows DELETE WHERE id=2');
    const rowMutations = async (replica) => (await replica.engine.execute(
      "SELECT is_done FROM system.mutations WHERE table='sync_rows' ORDER BY mutation_id",
    )).rows;
    await waitFor(async () => (await rowMutations(b)).length === 3);
    assert.deepEqual((await rowMutations(b)).map((row) => row.is_done), [1, 0, 0]);
    for (const replica of [a, b]) await replica.engine.execute('SYSTEM START MERGES sync_rows');
    await a.engine.execute('ALTER TABLE sync_rows UPDATE v=v WHERE 0 SETTINGS mutations_sync=2');
    for (const replica of [a, b]) {
      assert.deepEqual((await replica.engine.execute('SELECT id,v FROM sync_rows ORDER BY id')).rows,
        [{ id: 1n, v: 6n }, { id: 3n, v: 30n }]);
    }

    for (const replica of [a, b]) await replica.engine.execute('SYSTEM STOP MERGES sync_rows');
    await a.engine.execute('ALTER TABLE sync_rows UPDATE v=999 WHERE id=1');
    await waitFor(async () => (await rowMutations(b)).some((row) => row.is_done === 0));
    const pendingId = (await b.engine.execute(
      "SELECT mutation_id FROM system.mutations WHERE table='sync_rows' AND is_done=0",
    )).rows[0].mutation_id;
    const killed = await b.engine.execute(`KILL MUTATION WHERE table='sync_rows' AND mutation_id='${pendingId}'`);
    assert.equal(killed.rows[0].kill_status, 'waiting');
    await waitFor(async () => (await rowMutations(a)).length === 4);
    for (const replica of [a, b]) await replica.engine.execute('SYSTEM START MERGES sync_rows');
    await a.engine.execute('ALTER TABLE sync_rows UPDATE v=v WHERE 0 SETTINGS mutations_sync=2');
    for (const replica of [a, b]) {
      assert.deepEqual((await replica.engine.execute('SELECT id,v FROM sync_rows ORDER BY id')).rows,
        [{ id: 1n, v: 6n }, { id: 3n, v: 30n }]);
    }

    for (const replica of [a, b]) await replica.engine.execute('SYSTEM STOP MERGES sync_rows');
    await assert.rejects(a.engine.execute('ALTER TABLE sync_rows UPDATE v=rand() WHERE id=1'), /Function 'rand'/);
    await assert.rejects(a.engine.execute('ALTER TABLE sync_rows DELETE WHERE id IN (SELECT id FROM sync_rows) ' +
      'SETTINGS mutations_execute_subqueries_on_initiator=1'), /subquery.*nondeterministic/);
    await assert.rejects(a.engine.execute('ALTER TABLE sync_rows UPDATE v=rand() WHERE id=1 ' +
      'SETTINGS mutations_execute_nondeterministic_on_initiator=1'), /Function 'rand'/);
    await assert.rejects(a.engine.execute("ALTER TABLE sync_rows UPDATE v=1 WHERE _disk_name='default'"), /Virtual column '_disk_name'/);
    await a.engine.execute('ALTER TABLE sync_rows UPDATE v=(SELECT max(v) FROM sync_rows) WHERE 0 ' +
      'SETTINGS mutations_execute_subqueries_on_initiator=1');
    await a.engine.execute('ALTER TABLE sync_rows UPDATE v=toUInt64(now()) WHERE 0 ' +
      'SETTINGS mutations_execute_nondeterministic_on_initiator=1');
    await a.engine.execute('ALTER TABLE sync_rows UPDATE v=rand() WHERE 0 SETTINGS allow_nondeterministic_mutations=1');
    for (const replica of [a, b]) await replica.engine.execute('SYSTEM START MERGES sync_rows');
    await a.engine.execute('ALTER TABLE sync_rows UPDATE v=v WHERE 0 SETTINGS mutations_sync=2');
    await a.engine.execute('ALTER TABLE sync_rows UPDATE v=v+1 WHERE _part_index=0 AND _part_offset>=0 SETTINGS mutations_sync=2');
    for (const replica of [a, b]) {
      assert.deepEqual((await replica.engine.execute('SELECT id,v FROM sync_rows ORDER BY id')).rows,
        [{ id: 1n, v: 7n }, { id: 3n, v: 31n }]);
    }

    for (const [name, replica] of [['a', a], ['b', b]]) {
      await replica.engine.execute('CREATE TABLE partial_rows (id UInt64, v UInt64) ' +
        `ENGINE=ReplicatedMergeTree('/controls-test/partial_rows','${name}') ORDER BY id`);
      await replica.engine.execute('SYSTEM STOP MERGES partial_rows');
    }
    for (const id of [1, 2, 3]) await a.engine.execute(`INSERT INTO partial_rows VALUES (${id},10)`);
    for (const replica of [a, b]) await replica.engine.execute('SYSTEM SYNC REPLICA partial_rows', timeout(10));
    const writeActiveParts = a.store.writeActiveParts.bind(a.store);
    // As if the parts were large: small ones are rewritten in one step.
    a.store.mutationBatch = async (_metadata, names) => names.slice(0, 1);
    let paused = false;
    a.store.writeActiveParts = async (...args) => {
      await writeActiveParts(...args);
      if (!paused) {
        paused = true;
        a.store.setBackgroundAction('default', 'partial_rows', 'MERGES', false);
      }
    };
    try {
      await a.engine.execute('ALTER TABLE partial_rows UPDATE v=v+1 WHERE 1');
      await a.engine.execute('SYSTEM START MERGES partial_rows');
      await waitFor(() => paused && !a.store.tableMutationRunning.has('default.partial_rows'));
      await b.engine.execute('SYSTEM SYNC REPLICA partial_rows', timeout(10));
      assert.deepEqual((await b.engine.execute('SELECT id,v FROM partial_rows ORDER BY id')).rows,
        [{ id: 1n, v: 11n }, { id: 2n, v: 10n }, { id: 3n, v: 10n }]);
      await waitFor(async () => (await b.engine.execute(
        "SELECT count() AS n FROM system.mutations WHERE table='partial_rows' AND is_done=0",
      )).rows[0].n === 1n);
      const [pending] = (await b.engine.execute(
        "SELECT mutation_id, is_done, parts_to_do FROM system.mutations WHERE table='partial_rows'",
      )).rows;
      assert.equal(pending.is_done, 0);
      assert.equal(pending.parts_to_do, 2n);
      await b.engine.execute(`KILL MUTATION WHERE table='partial_rows' AND mutation_id='${pending.mutation_id}'`);
      await waitFor(async () => (await a.engine.execute(
        "SELECT count() AS n FROM system.mutations WHERE table='partial_rows'",
      )).rows[0].n === 0n);
      for (const replica of [a, b]) await replica.engine.execute('SYSTEM START MERGES partial_rows');
      for (const replica of [a, b]) {
        assert.deepEqual((await replica.engine.execute('SELECT id,v FROM partial_rows ORDER BY id')).rows,
          [{ id: 1n, v: 11n }, { id: 2n, v: 10n }, { id: 3n, v: 10n }]);
      }
    } finally {
      a.store.writeActiveParts = writeActiveParts;
      delete a.store.mutationBatch;
    }

    for (const [name, replica] of [['a', a], ['b', b]]) {
      await replica.engine.execute('CREATE TABLE batched_rows (id UInt64, v UInt64) ' +
        `ENGINE=ReplicatedMergeTree('/controls-test/batched_rows','${name}') ORDER BY id`);
      await replica.engine.execute('SYSTEM STOP MERGES batched_rows');
    }
    await b.engine.execute('SYSTEM STOP REPLICATION QUEUES batched_rows');
    for (const id of [1, 2, 3, 4, 5]) await a.engine.execute(`INSERT INTO batched_rows VALUES (${id},10)`);
    // An insert does not wait for the parts of other replicas.
    await b.engine.execute('INSERT INTO batched_rows VALUES (6,10)');
    assert.equal((await b.engine.execute('SELECT count() AS n FROM batched_rows')).rows[0].n, 1n);
    await b.engine.execute('SYSTEM START REPLICATION QUEUES batched_rows');
    await a.engine.execute('ALTER TABLE batched_rows UPDATE v=v+id WHERE 1');
    for (const replica of [a, b]) await replica.engine.execute('SYSTEM START MERGES batched_rows');
    await b.engine.execute('ALTER TABLE batched_rows UPDATE v=v WHERE 0 SETTINGS mutations_sync=2');
    for (const replica of [a, b]) {
      assert.deepEqual((await replica.engine.execute('SELECT id,v FROM batched_rows ORDER BY id')).rows.map((row) => row.v),
        [11n, 12n, 13n, 14n, 15n, 16n]);
    }
    const batchedLog = await Promise.all((await observer.getChildren('/controls-test/batched_rows/log')).map(async (name) =>
      JSON.parse((await observer.getData(`/controls-test/batched_rows/log/${name}`)).data.toString('utf8'))));
    const rewritten = batchedLog.filter((entry) => entry.kind === 'mutation').map((entry) => entry.replacedParts.length);
    assert.ok(rewritten.length <= 4 && rewritten[0] >= 5, `parts per step: ${rewritten.join()}`);

    for (const [name, replica] of [['a', a], ['b', b]]) {
      await replica.engine.execute('CREATE TABLE shutdown_fetch (id UInt64) ' +
        `ENGINE=ReplicatedMergeTree('/controls-test/shutdown_fetch','${name}') ORDER BY id`);
    }
    await a.engine.execute('SYSTEM STOP REPLICATION QUEUES shutdown_fetch');
    await b.engine.execute('INSERT INTO shutdown_fetch VALUES (1)');
    const originalFetch = globalThis.fetch;
    let fetchStarted = false;
    let fetchCancelled = false;
    globalThis.fetch = (input, options) => {
      const url = new URL(input);
      if (url.searchParams.get('table') !== 'shutdown_fetch' || url.port !== String(portB)) {
        return originalFetch(input, options);
      }
      fetchStarted = true;
      return new Promise((_resolve, reject) => {
        const cancel = () => { fetchCancelled = true; reject(options.signal.reason); };
        if (options.signal.aborted) cancel();
        else options.signal.addEventListener('abort', cancel, { once: true });
      });
    };
    try {
      await a.engine.execute('SYSTEM START REPLICATION QUEUES shutdown_fetch');
      await waitFor(() => fetchStarted);
      await closeHttpServer(a.server);
      await Promise.all([a.engine.closeReplication(), a.engine.closeReplication()]);
      assert.equal(fetchCancelled, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
    await b.engine.execute('SYSTEM START MERGES materialized_ttl');
    await b.engine.execute('SYSTEM START MERGES altered_ttl');
    await waitFor(async () => (await ttlMutations(b))[0]?.is_done === 1);
    await waitFor(async () => (await alteredMutations(b))[0]?.is_done === 1);
    const alteredIds = async (replica) => (await replica.engine.execute('SELECT id FROM altered_ttl ORDER BY id'))
      .rows.map((row) => row.id);
    assert.deepEqual(await alteredIds(b), [2n]);
    await b.engine.execute('ALTER TABLE altered_ttl REMOVE TTL');
    const materializedIds = async (replica) => (await replica.engine.execute(
      'SELECT id FROM materialized_ttl ORDER BY id',
    )).rows.map((row) => row.id);
    assert.deepEqual(await materializedIds(b), [2n, 3n]);
    for (let attempt = 0; await observer.exists('/controls-test/table/replicas/a/is_active'); attempt++) {
      if (attempt >= 100) throw new Error('Replica did not release its session');
      await delay(50);
    }
    const reopened = await startReplica('a', portA, (engine) =>
      engine.execute('SYSTEM STOP TTL MERGES materialized_ttl'));
    await reopened.engine.execute('SYSTEM SYNC REPLICA shutdown_fetch', timeout(10));
    assert.equal((await reopened.engine.execute('SELECT count() AS n FROM shutdown_fetch')).rows[0].n, 1n);
    await reopened.engine.execute('SYSTEM SYNC REPLICA t', timeout(10));
    assert.equal((await reopened.engine.execute('SELECT count() AS n FROM t')).rows[0].n, 3n);
    assert.match((await reopened.engine.execute('SHOW CREATE TABLE settings_table')).rows[0].statement,
      /ttl_only_drop_parts = 1/);
    await reopened.engine.execute('SYSTEM SYNC REPLICA materialized_ttl', timeout(10));
    await waitFor(async () => (await ttlMutations(reopened))[0]?.is_done === 1);
    assert.deepEqual(await materializedIds(reopened), [2n, 3n]);
    await reopened.engine.execute('SYSTEM SYNC REPLICA altered_ttl', timeout(10));
    assert.doesNotMatch((await reopened.engine.execute('SHOW CREATE TABLE altered_ttl')).rows[0].statement, / TTL /);
    assert.deepEqual(await alteredIds(reopened), [2n]);
    await reopened.engine.execute('ALTER TABLE altered_ttl MODIFY TTL d + INTERVAL 1 YEAR SETTINGS mutations_sync=1');
    await b.engine.execute('SYSTEM SYNC REPLICA altered_ttl', timeout(10));
    assert.match((await b.engine.execute('SHOW CREATE TABLE altered_ttl')).rows[0].statement, /TTL d \+ toIntervalYear\(1\)/);
    assert.equal((await observer.getChildren('/controls-test/table/replicas/a/queue')).length, 0);
    await closeHttpServer(b.server);
    await b.engine.closeReplication();
    for (let attempt = 0; await observer.exists('/controls-test/sync_ttl/replicas/b/is_active'); attempt++) {
      if (attempt >= 100) throw new Error('Replica did not release its session');
      await delay(50);
    }
    await assert.rejects(reopened.engine.execute('ALTER TABLE sync_ttl MATERIALIZE TTL SETTINGS mutations_sync=2'),
      /inactive.*b|inactive: b/);
    await reopened.engine.execute('ALTER TABLE sync_ttl MATERIALIZE TTL SETTINGS mutations_sync=3');
    await assert.rejects(reopened.engine.execute('ALTER TABLE sync_rows DELETE WHERE id=2 SETTINGS mutations_sync=2'),
      /inactive.*b|inactive: b/);
    await reopened.engine.execute('ALTER TABLE sync_rows UPDATE v=6 WHERE id=1 SETTINGS mutations_sync=3');
    assert.equal((await reopened.engine.execute('SELECT v FROM sync_rows WHERE id=1')).rows[0].v, 6n);
  } catch (error) {
    throw new Error(`${error.stack ?? error}\nKeeper log:\n${keeperLog}`, { cause: error });
  } finally {
    for (const replica of replicas) {
      if (replica.server.listening) await closeHttpServer(replica.server);
      await replica.engine.closeReplication();
    }
    observer?.close();
    if (keeper.exitCode === null) {
      keeper.kill('SIGTERM');
      const killTimer = setTimeout(() => keeper.kill('SIGKILL'), 5000);
      try { await once(keeper, 'exit'); } finally { clearTimeout(killTimer); }
    }
    await rm(root, { recursive: true, force: true });
  }
});
