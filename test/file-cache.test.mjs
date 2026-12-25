import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileCache, FileWrites } from '../dist/storage/file-cache.js';

const settle = () => new Promise((resolve) => { setTimeout(resolve, 80); });

async function withFolder(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-file-cache-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('a file is read again after every kind of change', () => withFolder(async (root) => {
  const cache = new FileCache();
  const path = join(root, 'a');
  await assert.rejects(cache.read(path), { code: 'ENOENT' });
  await writeFile(path, 'one');
  assert.equal(await cache.text(path), 'one');
  // Too fresh to be kept, because the file system could give another change the same time.
  await writeFile(path, 'two');
  assert.equal(await cache.text(path), 'two');
  await settle();
  const first = await cache.read(path);
  assert.equal(await cache.read(path), first);
  await writeFile(path, 'six');
  assert.equal(await cache.text(path), 'six');
  await settle();
  await cache.read(path);
  // Another file with the same size and time takes its place.
  const { atime, mtime } = await stat(path);
  await writeFile(join(root, 'b'), 'ten');
  await utimes(join(root, 'b'), atime, mtime);
  await rename(join(root, 'b'), path);
  assert.equal(await cache.text(path), 'ten');
  await rm(path);
  await assert.rejects(cache.read(path), { code: 'ENOENT' });
}));

test('the entries of a folder are read again when one is added or removed', () => withFolder(async (root) => {
  const cache = new FileCache();
  const names = async () => (await cache.list(root)).map((entry) => entry.name).sort();
  await settle();
  assert.deepEqual(await names(), []);
  await mkdir(join(root, 'x'));
  assert.deepEqual(await names(), ['x']);
  await settle();
  assert.equal(await cache.list(root), await cache.list(root));
  await rm(join(root, 'x'), { recursive: true });
  assert.deepEqual(await names(), []);
}));

test('ranges of small and large files are the same', () => withFolder(async (root) => {
  const cache = new FileCache();
  for (const size of [1000, 1_000_000]) {
    const data = Buffer.from(Array.from({ length: size }, (_, index) => index * 7 & 255));
    const path = join(root, String(size));
    await writeFile(path, data);
    const file = await cache.open(path);
    assert.equal(file.size, size);
    assert.deepEqual(await file.read(10, 900), data.subarray(10, 900));
    assert.equal((await file.read(5, 5)).length, 0);
    await assert.rejects(file.read(900, size + 1), /ended before/);
    await assert.rejects(file.read(9, 1), /Invalid column byte range/);
    await file.close();
  }
}));

test('writes next to each other report a failure at the end', () => withFolder(async (root) => {
  const writes = new FileWrites();
  for (let index = 0; index < 40; index += 1) await writes.add(join(root, String(index)), Buffer.alloc(index, 1));
  await writes.finish();
  assert.equal((await stat(join(root, '39'))).size, 39);
  await writes.add(join(root, 'missing', 'a'), Buffer.from('x'));
  await writes.add(join(root, 'ok'), Buffer.from('x'));
  await assert.rejects(writes.finish(), { code: 'ENOENT' });
  assert.equal((await stat(join(root, 'ok'))).size, 1);
  await writes.finish();
}));
