import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ZooKeeperClient } from '../dist/index.js';
import { KeeperServer } from './helpers/keeper-server.mjs';

const text = (value) => Buffer.from(value, 'utf8');

async function withKeeper(run, options = {}) {
  const keeper = await new KeeperServer(options).start();
  const clients = [];
  const connect = (clientOptions = {}) => {
    const client = new ZooKeeperClient([keeper.endpoint], clientOptions);
    clients.push(client);
    return client;
  };
  try {
    await run({ keeper, connect, client: connect() });
  } finally {
    for (const client of clients) client.close();
    await keeper.stop();
  }
}

test('nodes are created, read, changed and deleted', () => withKeeper(async ({ client }) => {
  await client.ensurePath('/a/b/c');
  await client.createPersistent('/a/b/c', text('ignored, since the node exists'));
  assert.equal((await client.getData('/a/b/c')).data.length, 0);
  assert.equal((await client.setData('/a/b/c', text('één'))).version, 1);
  const { data, stat } = await client.getData('/a/b/c');
  assert.equal(data.toString('utf8'), 'één');
  assert.equal(stat.version, 1);
  assert.equal(stat.dataLength, 5);
  assert.ok(Math.abs(stat.createdAt - Date.now()) < 60_000);
  assert.equal(await client.exists('/a/x'), undefined);
  assert.match(await client.createSequential('/a/b/entry-', text('1')), /^\/a\/b\/entry-\d{10}$/);
  assert.deepEqual((await client.getChildren('/a/b')).map((name) => name.slice(0, 6)).sort(), ['c', 'entry-']);
  assert.equal(await client.tryCreateEphemeral('/a/lock'), true);
  assert.equal(await client.tryCreateEphemeral('/a/lock'), false);
  assert.equal((await client.exists('/a/lock')).ephemeralOwner, client.sessionId);
  await assert.rejects(client.delete('/a/b'), { code: 999, keeperCode: -111 });
  await client.deleteTree('/a');
  assert.equal(await client.exists('/a'), undefined);
  await client.deleteTree('/a');
  await assert.rejects(client.getData('/a'), { code: 999, keeperCode: -101, path: '/a', message: 'Coordination error: No node, path /a' });
}));

test('a transaction does everything or nothing, and version zero is a version', () => withKeeper(async ({ client }) => {
  await client.createPersistent('/a', text('0'));
  const results = await client.transaction([
    { kind: 'check', path: '/a', version: 0 },
    { kind: 'create', path: '/a/n-', mode: 'persistentSequential' },
    { kind: 'setData', path: '/a', data: text('1'), version: 0 },
  ]);
  assert.equal(results[1].path, '/a/n-0000000000');
  assert.equal(results[2].stat.version, 1);
  await assert.rejects(client.transaction([
    { kind: 'create', path: '/b' }, { kind: 'setData', path: '/a', data: text('2'), version: 0 }, { kind: 'delete', path: '/a/n-0000000000' },
  ]), { keeperCode: -103, path: '/a' });
  assert.equal(await client.exists('/b'), undefined);
  assert.equal((await client.getData('/a')).data.toString(), '1');
  await assert.rejects(client.transaction([{ kind: 'delete', path: '/a/n-0000000000', version: 1 }]), { keeperCode: -103 });
  assert.deepEqual(await client.transaction([]), []);
}));

test('counters reserve numbers for several clients', () => withKeeper(async ({ client, connect }) => {
  const other = connect();
  const numbers = await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 === 0 ? client : other).incrementCounter('/counter', 5, 2)));
  assert.deepEqual(numbers.toSorted((left, right) => left - right), Array.from({ length: 20 }, (_, index) => 5 + index * 2));
}));

test('a watcher is told once about a change of the children', () => withKeeper(async ({ client, connect }) => {
  await client.createPersistent('/a');
  let calls = 0;
  await client.getChildren('/a', () => { calls += 1; });
  const other = connect();
  await other.createPersistent('/a/1');
  await other.createPersistent('/a/2');
  await client.exists('/a');
  assert.equal(calls, 1);
}));

test('after a lost connection the session goes on and reads are repeated', () => withKeeper(async ({ keeper, client }) => {
  const sessions = [];
  client.onSession((isNew) => sessions.push(isNew));
  await client.createEphemeral('/mine', text('x'));
  const { sessionId } = client;
  let isWatcherTold = false;
  await client.getChildren('/', () => { isWatcherTold = true; }).catch(() => undefined);
  await client.createPersistent('/dir');
  await client.getChildren('/dir', () => { isWatcherTold = true; });
  keeper.loseAnswer('getData');
  assert.equal((await client.getData('/mine')).data.toString(), 'x');
  assert.equal(isWatcherTold, true);
  assert.equal(client.sessionId, sessionId);
  assert.deepEqual(sessions, [false]);
  assert.equal((await client.exists('/mine')).ephemeralOwner, sessionId);
}));

test('a write without an answer is reported and not repeated', () => withKeeper(async ({ keeper, client }) => {
  await client.createPersistent('/a', text('0'));
  keeper.loseAnswer('setData');
  await assert.rejects(client.setData('/a', text('1')), { code: 999, keeperCode: -4 });
  assert.equal((await client.getData('/a')).stat.version, 1);
  keeper.loseAnswer('create');
  await client.createPersistent('/b');
  assert.equal(keeper.operations.filter(({ path }) => path === '/b').length, 1);
  keeper.loseAnswer('setData', (path) => path === '/counter');
  assert.equal(await client.incrementCounter('/counter'), 1);
}));

test('an expired session is replaced by a new one', () => withKeeper(async ({ keeper, client }) => {
  const sessions = [];
  client.onSession((isNew) => sessions.push(isNew));
  await client.createEphemeral('/mine');
  const { sessionId } = client;
  keeper.expireSessions();
  while (sessions.length === 0) await delay(5);
  assert.deepEqual(sessions, [true]);
  assert.notEqual(client.sessionId, sessionId);
  assert.equal(await client.exists('/mine'), undefined);
}));

test('a server that stops answering is given up, and operations wait for the next one', () => withKeeper(async ({ keeper, connect }) => {
  const client = connect({ sessionTimeoutMs: 600 });
  await client.createPersistent('/a');
  keeper.isSilent = true;
  const start = Date.now();
  const read = client.exists('/a');
  await assert.rejects(client.setData('/a', text('1')), { keeperCode: -4 });
  keeper.isSilent = false;
  assert.notEqual(await read, undefined);
  assert.ok(Date.now() - start < 5_000);
}, { sessionTimeoutMs: 600 }));

test('the client finds the server again after a restart', () => withKeeper(async ({ keeper, connect }) => {
  const client = connect({ connectTimeoutMs: 5_000 });
  await client.createPersistent('/a', text('kept'));
  await keeper.stop();
  await delay(20);
  assert.equal(client.isConnected, false);
  const read = client.getData('/a');
  await delay(100);
  await keeper.start();
  assert.equal((await read).data.toString(), 'kept');
}));

test('operations fail in time when no server is there', async () => {
  const client = new ZooKeeperClient([{ host: '127.0.0.1', port: 1 }], { connectTimeoutMs: 100 });
  try {
    await assert.rejects(client.getData('/a'), { code: 999, message: /All connection tries failed .*127\.0\.0\.1:1/ });
  } finally {
    client.close();
  }
});

test('closing ends the session and cancels what is pending', () => withKeeper(async ({ keeper, client, connect }) => {
  await client.createEphemeral('/mine');
  const pending = assert.rejects(client.getData('/mine'), { code: 236, message: /closed/ });
  client.close();
  await pending;
  const other = connect();
  while (await other.exists('/mine') !== undefined) await delay(5);
  assert.equal(keeper.sessions.size, 1);
  for (const wait of [0, 50]) {
    const unconnected = new ZooKeeperClient([{ host: '127.0.0.1', port: 1 }], { sessionTimeoutMs: 1000, connectTimeoutMs: 1000 });
    const rejected = assert.rejects(unconnected.connect(), /closed/);
    if (wait > 0) await delay(wait);
    unconnected.close();
    await rejected;
    await assert.rejects(unconnected.connect(), /closed/);
  }
}));

test('failed and retried child reads install a watch only on success', () => withKeeper(async ({ keeper, client }) => {
  const calls = [];
  await assert.rejects(client.getChildren('/parent', () => calls.push('missing')), { keeperCode: -101 });
  await client.createPersistent('/parent');
  keeper.loseAnswer('getChildren');
  assert.deepEqual(await client.getChildren('/parent', () => calls.push('ready')), []);
  assert.deepEqual(calls, []);
  await client.createPersistent('/parent/child');
  await client.exists('/parent');
  assert.deepEqual(calls, ['ready']);
}));

test('closing a connected client rejects writes between connect and dispatch', () => withKeeper(async ({ client }) => {
  await client.connect();
  const write = client.createEphemeral('/late');
  client.close();
  assert.equal(client.isConnected, false);
  await assert.rejects(write, { code: 236, message: /closed/ });
}));
