import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const size = Number(process.argv[2] ?? 500_000);
assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 2 ** 32, 'Use a positive row count that fits UInt32 IDs');
const root = await mkdtemp(join(tmpdir(), 'group-by-benchmark-'));
const channels = ['web', 'app', 'pos', 'store', 'test'];
const median = (times) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
try {
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE events (id UInt32, region Nullable(String), bucket UInt32, channel String, ' +
    'amount Int32, price Float64) ENGINE=MergeTree ORDER BY id');
  for (let start = 0; start < size; start += 50_000) {
    const rows = Array.from({ length: Math.min(50_000, size - start) }, (_, i) => {
      const id = start + i;
      return { id, region: id % 7 === 0 ? null : 'region' + id % 12, bucket: id % 17,
        channel: channels[id % channels.length], amount: id % 123 - 61, price: (id % 4096) / 4 };
    });
    await engine.executeNativeInsert('INSERT INTO events FORMAT Native', rows);
  }
  async function benchmark(keys, aggregates, label = keys, filter = 'id >= 0', expectedRows = size) {
    const sql = 'SELECT ' + keys + ', count() AS n, ' + aggregates + ' FROM events WHERE (' + filter + ')';
    const suffix = ' GROUP BY ' + keys + ' ORDER BY ' + keys;
    // The modulo predicate forces row evaluation without changing the result.
    const reference = await engine.execute(sql + ' AND id % 1 = 0' + suffix);
    assert.equal(reference.rows.reduce((sum, row) => sum + row.n, 0n), BigInt(expectedRows));
    const times = [];
    for (let i = 0; i < 7; i += 1) {
      const start = performance.now();
      const actual = await engine.execute(sql + suffix);
      if (i >= 2) times.push(performance.now() - start);
      assert.deepEqual(actual.rows, reference.rows);
      assert.deepEqual(actual.columnTypes, reference.columnTypes);
    }
    console.log(label, reference.rows.length, 'groups, median', Math.round(median(times)), 'ms');
  }
  for (const keys of ['region, bucket', 'region, bucket, channel', 'region', 'bucket', 'channel']) {
    await benchmark(keys, 'sum(amount) AS total, min(id) AS lo, max(id) AS hi');
  }
  await benchmark('bucket', 'argMax(amount, id) AS latest', 'latest amount by bucket');
  await benchmark('region, bucket', 'argMin(amount, id) AS earliest, argMax(amount, id) AS latest, ' +
    'any(channel) AS a, anyLast(channel) AS b', 'value selection by region, bucket');
  await benchmark('bucket', 'argMaxIf(amount, id, amount >= 0) AS latest', 'latest non-negative amount by bucket');
  await benchmark('bucket', 'anyIf(channel, amount > 0) AS first, anyLastIf(channel, amount > 0) AS last, ' +
    'countIf(region, amount > 0) AS matches', 'channels and known regions for positive sales by bucket');
  await benchmark('region, bucket', 'argMinIf(amount, id, amount > 0) AS earliest, argMaxIf(amount, id, amount > 0) AS latest, ' +
    'uniqExactIf(channel, amount > 0) AS channels', 'positive amounts by region, bucket');
  await benchmark('bucket', 'uniqExact(region, channel) AS pairs, uniqExactIf(region, channel, amount > 0) AS positive',
    'distinct region and channel pairs by bucket');
  await benchmark('bucket', 'uniqExact(price) AS prices, uniqExactIf(price, amount > 0) AS positive',
    'distinct prices by bucket');
  await benchmark('bucket', 'count(DISTINCT region) AS regions, countIf(DISTINCT channel, amount > 0) AS positive',
    'distinct regions and positive sale channels by bucket');
  await benchmark('bucket', 'sum(amount) AS total', 'web sales by bucket',
    "channel = 'web'", Math.ceil(size / channels.length));
  await benchmark('bucket', "sumIf(amount, channel = 'web') AS web, countIf(region IS NULL) AS missing",
    'web sales and missing regions by bucket');
  await benchmark('bucket', 'sum(price * amount) AS total', 'price times amount by bucket');
  await benchmark('bucket', 'sumIf(price * amount, amount > 0) AS total, avg(amount - 2) AS mean',
    'conditional product and adjusted average by bucket');
  await benchmark('id % 17', 'sum(amount) AS total', 'amount by computed bucket');
} finally {
  await rm(root, { recursive: true, force: true });
}
