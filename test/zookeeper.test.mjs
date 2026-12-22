import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ZooKeeperClient } from '../dist/index.js';

test('multi operations preserve version zero', async () => {
  const client = new ZooKeeperClient([{ host: '127.0.0.1', port: 1 }]);
  const nativeTransaction = client.client.transaction.bind(client.client);
  let versions;
  client.connect = async () => {};
  client.client.transaction = () => {
    const transaction = nativeTransaction();
    transaction.commit = (callback) => {
      versions = transaction.ops.map((operation) => operation.version);
      callback(null, []);
    };
    return transaction;
  };
  try {
    await client.transaction([
      { kind: 'check', path: '/a', version: 0 },
      { kind: 'setData', path: '/b', data: Buffer.from('value'), version: 0 },
      { kind: 'delete', path: '/c', version: 0 },
      { kind: 'check', path: '/d', version: 2 },
      { kind: 'delete', path: '/e' },
    ]);
    assert.deepEqual(versions, [0, 0, 0, 2, -1]);
  } finally {
    client.close();
  }
});

test('closing cancels a pending connection', async () => {
  for (const wait of [0, 50]) {
    const client = new ZooKeeperClient([{ host: '127.0.0.1', port: 1 }], {
      sessionTimeoutMs: 1000, connectTimeoutMs: 1000,
    });
    const rejected = assert.rejects(client.connect(), /closed/);
    if (wait > 0) await delay(wait);
    client.close();
    await rejected;
    await assert.rejects(client.connect(), /closed/);
  }
});
