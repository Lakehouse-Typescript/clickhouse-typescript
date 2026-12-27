import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const size = Number(process.argv[2] ?? 1_000_000);
assert.ok(Number.isSafeInteger(size) && size > 0 && size % 100 === 0, 'Use a positive multiple of 100');
const root = await mkdtemp(join(tmpdir(), 'merge-tree-benchmark-'));
async function measure(label, run) {
  const start = performance.now();
  const result = await run();
  console.log(label, Math.round(performance.now() - start), 'ms', Math.round(process.resourceUsage().maxRSS / 1024), 'MiB peak');
  return result;
}
try {
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE orders (id UInt64, amount UInt64) ENGINE=MergeTree ORDER BY id');
  await measure('insert', async () => {
    for (let start = 0; start < size; start += size / 10) {
      const rows = Array.from({ length: size / 10 }, (_, i) => ({ id: BigInt(start + i), amount: BigInt((start + i) % 100) }));
      await engine.executeNativeInsert('INSERT INTO orders FORMAT Native', rows);
    }
  });
  const query = 'SELECT count() AS n, sum(amount) AS total FROM orders';
  for (const phase of ['unmasked', 'masked', 'repeat']) {
    if (phase !== 'unmasked') await measure('delete', () => engine.execute('DELETE FROM orders WHERE id % 10 = 0'));
    const { rows } = await measure(phase, () => engine.execute(query));
    const blocks = BigInt(size / 100);
    assert.deepEqual(rows, [{ n: blocks * (phase === 'unmasked' ? 100n : 90n), total: blocks * (phase === 'unmasked' ? 4950n : 4500n) }]);
    const amounts = Array.from({ length: 50 }, (_, i) => BigInt(i + 50))
      .filter((amount) => phase === 'unmasked' || amount % 10n !== 0n);
    const filtered = await measure(phase + ' filtered', () => engine.execute(query + ' WHERE amount >= 50'));
    assert.deepEqual(filtered.rows, [{
      n: blocks * BigInt(amounts.length), total: blocks * amounts.reduce((sum, amount) => sum + amount, 0n),
    }]);
    const conditional = await measure(phase + ' conditional aggregates', () => engine.execute(
      'SELECT countIf(amount >= 50) AS n, sumIf(amount, amount >= 50) AS total, ' +
      'minIf(id, amount >= 50) AS lo, maxIf(id, amount >= 50) AS hi, avgIf(amount, amount >= 50) AS mean FROM orders',
    ));
    const [{ n, total }] = filtered.rows;
    assert.deepEqual(conditional.rows, [{
      n, total, lo: amounts[0], hi: BigInt(size - 1), mean: Number(total) / Number(n),
    }]);
    const top = await measure(phase + ' ordered limit', () => engine.execute(
      'SELECT id, amount FROM orders WHERE amount >= 50 ORDER BY amount DESC, id LIMIT 10 OFFSET 5',
    ));
    assert.equal(top.rowsBeforeLimit, Number(n));
    const expected = amounts.toReversed().flatMap((amount) =>
      Array.from({ length: Math.min(Number(blocks), 15) }, (_, i) => ({ id: amount + 100n * BigInt(i), amount })));
    assert.deepEqual(top.rows, expected.slice(5, 15));
    const grouped = await measure(phase + ' grouped', () => engine.execute(
      'SELECT amount, count() AS n, sum(id) AS total FROM orders WHERE amount >= 50 GROUP BY amount ORDER BY amount',
    ));
    assert.deepEqual(grouped.rows, amounts.map((amount) => ({
      amount, n: blocks, total: blocks * amount + 50n * blocks * (blocks - 1n),
    })));
    const mixed = await measure(phase + ' mixed aggregates', () => engine.execute(
      'SELECT amount, count(id) AS n, min(id) AS lo, max(id) AS hi, avg(id) AS mean ' +
      'FROM orders WHERE amount >= 50 GROUP BY amount ORDER BY amount',
    ));
    assert.deepEqual(mixed.rows, amounts.map((amount) => ({
      amount, n: blocks, lo: amount, hi: amount + 100n * (blocks - 1n), mean: Number(amount + 50n * (blocks - 1n)),
    })));
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
