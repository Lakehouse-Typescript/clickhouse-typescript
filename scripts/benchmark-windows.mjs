import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const size = Number(process.argv[2] ?? 4_096);
const width = Number(process.argv[3] ?? 1_024);
for (const value of [size, width]) {
  assert.ok(Number.isInteger(value) && value > 0 && value <= 2 ** 31 - 1, 'Use positive 32-bit row and frame sizes');
}

// Check a sample of frames by scanning them directly, outside the timed queries.
function expected(end) {
  const users = new Set();
  const pairs = new Set();
  let lo, hi, first, last, winner;
  for (let i = Math.max(0, end + 1 - width); i <= end; i += 1) {
    const id = i * 37 % 509;
    const score = i * 73 % 271 - 135;
    pairs.add(id + ',' + score);
    if (i % 3 === 0) { continue; }
    users.add(id);
    first ??= id;
    last = id;
    if (lo === undefined || score < lo) { lo = score; }
    if (hi === undefined || score > hi) {
      hi = score;
      winner = id;
    }
  }
  return { lo: BigInt(lo ?? 0), hi: BigInt(hi ?? 0), winner: winner ?? 0, first: first ?? 0, last: last ?? 0,
    users: BigInt(users.size), pairs: BigInt(pairs.size) };
}

const sample = new Set([0, size - 1, Math.min(width - 1, size - 1), Math.min(width, size - 1)]);
for (let i = 0; i < size; i += Math.ceil(size / 32)) { sample.add(i); }
const checks = [...sample].map((i) => [i, expected(i)]);
const root = await mkdtemp(join(tmpdir(), 'window-benchmark-'));
try {
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const source = ' FROM (SELECT number, toUInt32((number*37)%509) AS id, toInt32((number*73)%271)-135 AS score, ' +
    'toUInt8(number%3) AS active FROM numbers(' + size + ')) ' +
    'WINDOW w AS (ORDER BY number ROWS BETWEEN ' + (width - 1) + ' PRECEDING AND CURRENT ROW) ORDER BY number';
  for (const columns of [
    'minIf(score, active) OVER w AS lo, maxIf(score, active) OVER w AS hi',
    'argMaxIf(id, score, active) OVER w AS winner',
    'anyIf(id, active) OVER w AS first, anyLastIf(id, active) OVER w AS last',
    'uniqExactIf(id, active) OVER w AS users',
    'uniqExact(id, score) OVER w AS pairs',
  ]) {
    const sql = 'SELECT ' + columns + source;
    const times = [];
    for (let run = 0; run < 7; run += 1) {
      const start = performance.now();
      const { rows } = await engine.execute(sql);
      if (run >= 2) { times.push(performance.now() - start); }
      assert.equal(rows.length, size);
      for (const [index, reference] of checks) {
        for (const [name, value] of Object.entries(rows[index])) {
          assert.equal(value, reference[name], name + ' at row ' + index);
        }
      }
    }
    console.log(columns, 'median', times.sort((a, b) => a - b)[2].toFixed(1), 'ms');
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
