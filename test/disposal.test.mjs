import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MergeTreeStore, ZooKeeperClient } from 'clickhouse-typescript';

test('MergeTreeStore forwards close failures on disposal', async () => {
  const resource = Object.create(MergeTreeStore.prototype);
  const failure = new Error('Cleanup failed');
  let calls = 0;
  resource.close = async () => {
    calls++;
    throw failure;
  };
  await assert.rejects(resource[Symbol.asyncDispose](), error => error === failure);
  assert.equal(calls, 1);
});

test('ZooKeeperClient forwards close failures on disposal', () => {
  const resource = Object.create(ZooKeeperClient.prototype);
  const failure = new Error('Cleanup failed');
  let calls = 0;
  resource.close = () => {
    calls++;
    throw failure;
  };
  assert.throws(() => resource[Symbol.dispose](), error => error === failure);
  assert.equal(calls, 1);
});
