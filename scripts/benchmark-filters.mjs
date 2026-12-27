import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const size = Number(process.argv[2] ?? 1_000_000);
assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 2 ** 32, 'Use a positive row count that fits UInt32 IDs');
const root = await mkdtemp(join(tmpdir(), 'filter-benchmark-'));
try {
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE events (id UInt32, bucket UInt32, amount Int32, channel Nullable(String), ' +
    'price Float64, source String) ENGINE=MergeTree ORDER BY id');
  const channels = ['web', 'app', 'pos', 'store', 'test'];
  for (let start = 0; start < size; start += 50_000) {
    const rows = Array.from({ length: Math.min(size - start, 50_000) }, (_, i) => {
      const id = start + i;
      return { id, bucket: id % 17, amount: id % 100, channel: id % 7 === 0 ? null : channels[id % channels.length],
        price: (id % 4096) / 4, source: channels[Math.floor(id / 31) % channels.length] };
    });
    await engine.executeNativeInsert('INSERT INTO events FORMAT Native', rows);
  }

  async function measure(label, sql, rowSql) {
    const reference = await engine.execute(rowSql);
    const times = [];
    for (let i = 0; i < 9; i += 1) {
      const start = performance.now();
      const result = await engine.execute(sql);
      if (i >= 2) times.push(performance.now() - start);
      assert.deepEqual(result.rows, reference.rows, label);
      assert.deepEqual(result.columnTypes, reference.columnTypes, label);
      assert.deepEqual(result.statistics, reference.statistics, label);
    }
    times.sort((a, b) => a - b);
    console.log(label, 'median', times[Math.floor(times.length / 2)].toFixed(1), 'ms');
  }

  const grouped = 'SELECT bucket, count() AS n, sum(id) AS total FROM events ';
  const suffix = ' GROUP BY bucket ORDER BY bucket';
  // Force row evaluation without changing the matches or the columns read in each stage.
  for (const filter of ['PREWHERE amount >= 50', 'PREWHERE amount >= 100', 'PREWHERE amount >= 0',
    'WHERE amount BETWEEN 10 AND 34', 'WHERE price >= 512.5', 'WHERE amount >= 50',
    'WHERE amount < bucket', 'PREWHERE amount >= bucket', 'WHERE channel = source',
    'WHERE amount IN (1, 3, 5, 7, 9)', "WHERE channel IN ('web', 'app')",
    "WHERE channel LIKE 'st%'", "WHERE channel ILIKE 'ST_R%'"]) {
    const sql = grouped + filter;
    const column = filter.startsWith('PREWHERE') ? 'amount' : 'id';
    await measure(filter, sql + suffix, sql + ' AND ' + column + ' % 1 = 0' + suffix);
  }
  const early = grouped + "PREWHERE (channel = 'web' OR channel IS NULL)";
  const late = ' WHERE amount >= 50' + suffix;
  await measure('nullable channel', early + late, early + " AND length(ifNull(channel, '')) >= 0" + late);
  const excluded = grouped + "PREWHERE channel NOT IN ('web', 'app')";
  await measure('excluded channels', excluded + late, excluded + " AND length(ifNull(channel, '')) >= 0" + late);
  const conditional = "SELECT bucket, sumIf(id, channel IN ('web', 'app')) AS sales, " +
    "countIf(channel ILIKE 'ST_R%') AS stores FROM events";
  await measure('conditional IN and ILIKE', conditional + suffix, conditional + ' WHERE id % 1 = 0' + suffix);
  const comparisons = 'SELECT bucket, sumIf(id, amount >= bucket) AS sales, countIf(price < amount) AS n FROM events';
  await measure('conditional comparisons', comparisons + suffix, comparisons + ' WHERE id % 1 = 0' + suffix);
  const projection = 'SELECT id, bucket, amount FROM events WHERE amount = 99';
  await measure('1% projection', projection, projection + ' AND id % 1 = 0');
  const computed = 'SELECT bucket, sum(amount + 1) AS total FROM events WHERE amount >= 95';
  await measure('computed sum', computed + suffix, computed + ' AND amount % 1 = 0' + suffix);
} finally {
  await rm(root, { recursive: true, force: true });
}
