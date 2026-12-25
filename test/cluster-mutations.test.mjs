import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  ClickHouseEngine, MergeTreeStore, RemoteClusterRegistry, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { queryNativeRemote } from '../dist/protocol/native-client.js';

const run = promisify(execFile);
const replica = (port) => ({ host: '127.0.0.1', port, user: 'default', password: '', secure: false, compression: false });

async function openEngine(root, options = {}) {
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  return new ClickHouseEngine(store, options);
}

async function pending(engine) {
  return (await engine.execute("SELECT count() AS n FROM system.mutations WHERE table='t' AND is_done=0")).rows[0].n;
}

test('cluster cancellation targets members and forwards query parameters', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-cluster-mutations-'));
  const remote = await openEngine(join(root, 'remote'));
  const server = createNativeTcpServer(remote);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const remotePort = server.address().port;
  const localPort = remotePort === 9000 ? 9001 : 9000;
  const clusters = new RemoteClusterRegistry([
    { name: 'remote_only', shards: [{ weight: 1, internalReplication: false, replicas: [replica(remotePort)] }] },
    { name: 'both', shards: [{ weight: 1, internalReplication: false, replicas: [replica(localPort), replica(remotePort)] }] },
  ]);
  const local = await openEngine(join(root, 'local'), { clusters, localNativePort: localPort });
  try {
    for (const engine of [local, remote]) {
      await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
      await engine.execute('SYSTEM STOP MERGES t');
      await engine.execute('INSERT INTO t VALUES (1,10)');
      await engine.execute('ALTER TABLE t UPDATE v=v+1 WHERE 1');
    }
    const options = { queryParameters: { target: 't', db: 'default', unused: 'private' },
      querySettings: [{ name: 'kill_throw_if_noop', value: '1', important: true }] };
    const preview = await local.execute(
      'KILL MUTATION ON CLUSTER remote_only WHERE table={target:String} AND database={db:String} AND is_done=0 TEST', options,
    );
    assert.deepEqual(preview.columnTypes, ['String', 'UInt16', 'Int64', 'String', 'UInt64', 'UInt64']);
    assert.deepEqual(preview.rows, [{ host: '127.0.0.1', port: remotePort, status: 0n, error: '',
      num_hosts_remaining: 0n, num_hosts_active: 0n }]);
    assert.equal(await pending(local), 1n);
    assert.equal(await pending(remote), 1n);
    await local.execute('KILL MUTATION ON CLUSTER remote_only WHERE table={target:String} AND is_done=0', options);
    assert.equal(await pending(local), 1n);
    assert.equal(await pending(remote), 0n);
    const both = await local.execute('KILL MUTATION ON CLUSTER both WHERE table={target:String} AND is_done=0', options);
    assert.deepEqual(both.rows.map((row) => row.port).sort((a, b) => a - b), [localPort, remotePort].sort((a, b) => a - b));
    assert.equal(await pending(local), 0n);
    assert.equal(await pending(remote), 0n);
  } finally {
    for (const engine of [local, remote]) {
      await engine.execute('SYSTEM STOP MERGES');
      await engine.closeReplication();
    }
    await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

test('cluster cancellation checks global privileges before contacting hosts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-cluster-access-'));
  const clusters = new RemoteClusterRegistry([
    { name: 'local', shards: [{ weight: 1, internalReplication: false, replicas: [replica(9000)] }] },
  ]);
  const engine = await openEngine(root, { clusters, localNativePort: 9000 });
  try {
    await engine.execute('CREATE USER operator');
    await engine.execute('GRANT SELECT ON system.mutations TO operator');
    await engine.execute('GRANT ALTER ON default.t TO operator');
    const options = { currentUser: 'operator' };
    const sql = "KILL MUTATION ON CLUSTER local WHERE table='t' TEST";
    await assert.rejects(engine.execute(sql, options), /ALTER/);
    await engine.execute('GRANT ALTER ON *.* TO operator');
    await assert.rejects(engine.execute(sql, options), /CLUSTER/);
    await engine.execute('GRANT CLUSTER ON *.* TO operator');
    assert.equal((await engine.execute(sql, options)).rows[0].status, 0n);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('cluster DDL returns host statuses and forwards query settings', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-cluster-ddl-'));
  const remote = await openEngine(join(root, 'remote'));
  const server = createNativeTcpServer(remote);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const remotePort = server.address().port;
  const localPort = remotePort === 9000 ? 9001 : 9000;
  const clusters = new RemoteClusterRegistry([
    { name: 'both', shards: [{ weight: 1, internalReplication: false, replicas: [replica(localPort), replica(remotePort)] }] },
  ]);
  const local = await openEngine(join(root, 'local'), { clusters, localNativePort: localPort });
  const executeRemote = remote.execute.bind(remote);
  const received = [];
  remote.execute = async (sql, options) => {
    received.push(options);
    return executeRemote(sql, options);
  };
  const options = { querySettings: [{ name: 'session_timezone', value: 'Asia/Tokyo', important: true }] };
  const check = (result) => {
    assert.deepEqual(result.columns, ['host', 'port', 'status', 'error', 'num_hosts_remaining', 'num_hosts_active']);
    assert.deepEqual(result.rows.map((row) => row.port).sort((a, b) => a - b), [localPort, remotePort].sort((a, b) => a - b));
    assert.ok(result.rows.every((row) => row.status === 0n && row.error === ''));
  };
  try {
    const database = await local.execute(
      "CREATE DATABASE demo ON CLUSTER both FORMAT TSV SETTINGS distributed_ddl_output_mode='throw'", options,
    );
    check(database);
    assert.equal(database.format, 'TSV');
    assert.ok(received.some((entry) => entry.querySettings?.some((setting) =>
      setting.name === 'session_timezone' && setting.value === 'Asia/Tokyo')));
    check(await local.execute('CREATE TABLE demo.t ON CLUSTER both (id UInt64) ENGINE=MergeTree ORDER BY id'));
    const inline = await local.execute(
      'CREATE TABLE demo.inline ON CLUSTER both (id UInt64) ENGINE=MergeTree ORDER BY id ' +
      'SETTINGS index_granularity=1024, distributed_ddl_output_mode={mode:String} FORMAT TSV',
      { queryParameters: { mode: 'none' } },
    );
    assert.equal(inline.kind, 'command');
    assert.equal(inline.format, 'TSV');
    for (const engine of [local, remote]) {
      assert.match((await engine.execute('SHOW CREATE TABLE demo.inline')).rows[0].statement, /index_granularity = 1024/);
    }
    assert.equal((await local.execute("DROP TABLE demo.inline ON CLUSTER both SETTINGS distributed_ddl_output_mode='none'")).kind,
      'command');
    check(await local.execute('SYSTEM STOP MERGES ON CLUSTER both'));
    check(await local.execute('TRUNCATE TABLE demo.t ON CLUSTER both'));
    check(await local.execute('RENAME TABLE demo.t TO demo.u ON CLUSTER both'));
    check(await local.execute('DROP TABLE demo.u ON CLUSTER both'));
    const result = await local.execute("DROP DATABASE demo ON CLUSTER both SETTINGS distributed_ddl_output_mode='none'");
    assert.equal(result.kind, 'command');
    assert.deepEqual(result.rows, []);
  } finally {
    await local.closeReplication();
    await remote.closeReplication();
    await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

test('Native query parameters preserve values and names across connections', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-native-parameters-'));
  const engine = await openEngine(root);
  const server = createNativeTcpServer(engine);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const remote = replica(server.address().port);
    const result = await queryNativeRemote(remote, 'SELECT {n:UInt64} AS n, {s:String} AS s, {a:Array(UInt8)} AS a', [], {
      n: '42', s: "a'b\\nline", a: '[1,2]', unused: 'private',
    });
    assert.deepEqual(result.rows, [{ n: 42n, s: "a'b\nline", a: [1, 2] }]);
    // ClickHouse reads integers without an overflow check.
    const wrapped = await queryNativeRemote(remote, 'SELECT {x:UInt8} AS x', [], { x: '999' });
    assert.deepEqual(wrapped.rows, [{ x: 231 }]);
    await assert.rejects(queryNativeRemote(remote, 'SELECT {x:UInt8}', [], { x: '9x' }), /cannot be parsed/);
  } finally {
    await closeNativeTcpServer(server);
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('cluster DDL reports errors and honors output settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-cluster-output-'));
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const unavailablePort = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const clusters = new RemoteClusterRegistry([
    { name: 'local', shards: [{ weight: 1, internalReplication: false, replicas: [replica(9000)] }] },
    { name: 'unavailable', shards: [{ weight: 1, internalReplication: false, replicas: [replica(unavailablePort)] }] },
  ]);
  const engine = await openEngine(root, { clusters, localNativePort: 9000 });
  const settings = (name, value) => ({ querySettings: [{ name, value, important: true }] });
  try {
    const sql = "KILL MUTATION ON CLUSTER unavailable WHERE table='t'";
    await assert.rejects(engine.execute(sql), /failed on 127\.0\.0\.1/);
    const result = await engine.execute(sql, settings('distributed_ddl_output_mode', 'never_throw'));
    assert.deepEqual(result.columnTypes, ['String', 'UInt16', 'Nullable(Int64)', 'Nullable(String)', 'UInt64', 'UInt64']);
    assert.notEqual(result.rows[0].status, 0n);
    assert.match(result.rows[0].error, /failed on 127\.0\.0\.1/);
    await assert.rejects(engine.execute(sql, settings('allow_distributed_ddl', '0')), /prohibited/);
    await assert.rejects(engine.execute(sql, settings('distributed_ddl_output_mode', 'invalid')), { code: 36, message: /Must be one of \['never_throw'/ });
    const empty = await engine.execute("KILL MUTATION ON CLUSTER local WHERE table='t'",
      settings('distributed_ddl_output_mode', 'none'));
    assert.equal(empty.kind, 'command');
    assert.deepEqual(empty.rows, []);
    const inline = await engine.execute(
      "KILL MUTATION ON CLUSTER local WHERE table='t' SETTINGS distributed_ddl_output_mode={mode:String} FORMAT TSV",
      { queryParameters: { mode: 'none' } },
    );
    assert.equal(inline.kind, 'command');
    assert.equal(inline.format, 'TSV');
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('cluster DDL continues after asynchronous and timed-out responses', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-cluster-timeout-'));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const clusters = new RemoteClusterRegistry([
    { name: 'local', shards: [{ weight: 1, internalReplication: false, replicas: [replica(9000)] }] },
  ]);
  const engine = new ClickHouseEngine(store, { clusters, localNativePort: 9000 });
  const remove = store.removeTableMutation.bind(store);
  let release;
  try {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('INSERT INTO t VALUES (1,10)');
    for (const timeout of ['0', '1']) {
      await engine.execute('ALTER TABLE t UPDATE v=v+1 WHERE 1');
      const gate = new Promise((resolve) => { release = resolve; });
      let finished;
      const completion = new Promise((resolve) => { finished = resolve; });
      store.removeTableMutation = async (...args) => {
        await gate;
        const result = await remove(...args);
        finished();
        return result;
      };
      const result = await engine.execute("KILL MUTATION ON CLUSTER local WHERE table='t'", { querySettings: [
        { name: 'distributed_ddl_task_timeout', value: timeout, important: true },
        { name: 'distributed_ddl_output_mode', value: 'null_status_on_timeout', important: true },
      ] });
      if (timeout === '0') assert.equal(result.kind, 'command');
      else assert.deepEqual(result.rows, [{ host: '127.0.0.1', port: 9000, status: null, error: null,
        num_hosts_remaining: 1n, num_hosts_active: 1n }]);
      assert.equal(await pending(engine), 1n);
      release();
      await completion;
      assert.equal(await pending(engine), 0n);
    }
  } finally {
    release?.();
    store.removeTableMutation = remove;
    await engine.execute('SYSTEM STOP MERGES');
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('ClickHouse Native client sends query parameters to the server', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY, timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-native-parameter-reference-'));
  const engine = await openEngine(root);
  const server = createNativeTcpServer(engine);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const client = run(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'client', '--host', '127.0.0.1', '--port', String(server.address().port), '--param_n=42', '--param_s=hello',
      '--query', 'SELECT {n:UInt64} AS n, {s:String} AS s FORMAT JSONEachRow',
    ], { timeout: 25_000 });
    client.child.stdin.end();
    assert.deepEqual(JSON.parse((await client).stdout), { n: 42, s: 'hello' });
  } finally {
    await closeNativeTcpServer(server);
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});
