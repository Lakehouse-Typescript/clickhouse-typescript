import assert from 'node:assert/strict';
import test from 'node:test';
import { createKeySorter, sortByKeys } from '../dist/sql/sorting.js';

const control = { tick: () => false };
const ascending = (a, b) => a - b;

test('the sorter counts rejected rows without materializing them and keeps earlier ties', async () => {
  const sorter = createKeySorter((row) => [row.key], [ascending], 3, control, ['key']);
  let built = 0;
  const feed = async (keys) => {
    const add = sorter.bindColumns(new Map([['key', keys]]), (index) => ({ key: keys[index], id: built++ }));
    for (let i = 0; i < keys.length; i++) {
      const pending = add(i);
      if (pending) await pending;
    }
  };
  await feed(Array.from({ length: 4096 }, (_, i) => i));
  const before = built;
  await feed(Array(4096).fill(2));
  assert.equal(built, before);
  assert.equal(sorter.bindColumns(new Map(), () => assert.fail()), undefined);
  await sorter.add({ key: -1, id: -1 });
  assert.equal(sorter.count, 8193);
  assert.deepEqual(await sorter.finish(), [{ key: -1, id: -1 }, { key: 0, id: 0 }, { key: 1, id: 1 }]);
});

test('limited sorts preserve ties across batches and a partial final run', async () => {
  const rows = Array.from({ length: 31_117 }, (_, i) => i);
  const keys = (i) => [i % 13, i % 7];
  const expected = [...rows].sort((a, b) => a % 13 - b % 13 || b % 7 - a % 7);
  for (const keep of [0, 1, 2047, 2048, 2049, 6000, 8192, 8193, 14_000, 16_500, rows.length, rows.length + 1, undefined]) {
    const result = await sortByKeys(rows, keys, [ascending, (a, b) => b - a], keep, control);
    assert.deepEqual(result, expected.slice(0, keep), `keep=${keep}`);
  }
});

test('reversing two sorted runs must not swap their equal boundary keys', async () => {
  const rows = Array.from({ length: 4096 }, (_, i) => i);
  const key = (i) => i < 2048 ? i : i - 4095;
  const result = await sortByKeys(rows, (i) => [key(i)], [ascending], 2049, control);
  assert.deepEqual(result, [...rows].sort((a, b) => key(a) - key(b)).slice(0, 2049));
});

test('large limits do not repeatedly scan an expanding prefix', async () => {
  const rows = Array.from({ length: 65_536 }, (_, i) => i);
  // Already ordered runs can be joined directly. Interleaved runs need five merge levels.
  for (const [key, budget] of [[(i) => i, 3], [(i) => i % 2048, 8]]) {
    let comparisons = 0;
    const result = await sortByKeys(rows, (i) => [key(i)], [(a, b) => {
      comparisons += 1;
      return a - b;
    }], rows.length, control);
    assert.deepEqual(result, [...rows].sort((a, b) => key(a) - key(b)));
    assert.ok(comparisons < rows.length * budget, `used ${comparisons} comparisons`);
  }
});
