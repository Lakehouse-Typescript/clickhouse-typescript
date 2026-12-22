import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { formatResult } from '../dist/protocol/text-formats.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const bits = {
  32: ['0', '2147483648', '2143289344', '2143289345', '4290772992', '2139095041', '2139095040', '4286578688'],
  64: ['0', '9223372036854775808', '9221120237041090560', '9221120237041090561',
    '18444492273895866368', '9218868437227405313', '9218868437227405312', '18442240474082181120'],
};
const parseLines = (text) => text.trim() === '' ? [] : text.trim().split('\n').map((line) => JSON.parse(line));

test('floating keys follow grouping, window and set operation rules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-float-keys-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    for (const width of [32, 64]) {
      const scalar = `reinterpretAsFloat${width}(arrayElement([` +
        bits[width].map((value) => `toUInt${width}('${value}')`).join(',') + '],number+1))';
      for (const key of [scalar, `[${scalar}]`, `tuple(${scalar})`, `map(toUInt8(1),${scalar})`]) {
        const source = `(SELECT toUInt8(number) AS id,${key} AS k FROM numbers(8))`;
        const ids = Array.from({ length: 8 }, (_, id) => [id]);
        const grouped = ids.map(([id]) => [id, 1]);
        const windows = ids.map(([id]) => [id, [2, 2, 4, 4, 4, 4, 1, 1][id]]);
        const group = `SELECT min(id) AS id,count() AS n FROM ${source} GROUP BY k ORDER BY id`;
        const cases = [
          [group, grouped],
          [group + " SETTINGS max_rows_to_group_by=20,group_by_overflow_mode='any'", grouped],
          [`SELECT id,count() OVER (PARTITION BY k) AS n FROM ${source} ORDER BY id`, windows],
          [`SELECT id FROM ${source} ORDER BY id LIMIT 1 BY k`, ids],
          [`SELECT count() FROM (SELECT DISTINCT k FROM ${source})`, [[8]]],
          [`SELECT count() FROM (SELECT k FROM ${source} UNION DISTINCT SELECT k FROM ${source})`, [[8]]],
          [`SELECT count() FROM (SELECT k FROM ${source} INTERSECT DISTINCT SELECT k FROM ${source})`, [[8]]],
          [`SELECT count() FROM (SELECT k FROM ${source} EXCEPT DISTINCT SELECT k FROM ${source})`, [[0]]],
          [`SELECT uniqExact(k),length(groupUniqArray(k)) FROM ${source}`, [[8, 8]]],
          [`SELECT finalizeAggregation(uniqExactState(k)),length(finalizeAggregation(groupUniqArrayState(k))) FROM ${source}`, [[8, 8]]],
        ];
        for (const [sql, expected] of cases) {
          const actual = Buffer.from(formatResult(await engine.execute(sql), 'JSONCompactEachRow', 0).body).toString();
          assert.deepEqual(parseLines(actual), expected, sql);
          if (binary) {
            const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONCompactEachRow'], {
              timeout: 30_000,
            });
            assert.ifError(reference.error);
            assert.equal(reference.status, 0, reference.stderr.toString());
            assert.deepEqual(parseLines(actual), parseLines(reference.stdout.toString()), sql);
          }
        }
      }
    }
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('union distinct folds constant floating keys', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-float-constants-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    const cases = [
      ["SELECT toFloat64('0') AS x UNION DISTINCT SELECT toFloat64('-0') AS x", 1n],
      ["SELECT [toFloat32('0')] AS x UNION DISTINCT SELECT [toFloat32('-0')] AS x", 1n],
      ["SELECT reinterpretAsFloat64(toUInt64('9221120237041090561')) AS x UNION DISTINCT " +
        "SELECT reinterpretAsFloat64(toUInt64('9221120237041090562')) AS x", 1n],
      ["SELECT toFloat64('0') AS x UNION DISTINCT " +
        "SELECT reinterpretAsFloat64(toUInt64('9223372036854775808')+number) AS x FROM numbers(1)", 2n],
      ["SELECT reinterpretAsFloat64(toUInt64(number)) AS x FROM numbers(1) UNION DISTINCT " +
        "SELECT toFloat64('-0') AS x", 2n],
      ["SELECT toFloat64('0') AS x,number AS y FROM numbers(2) UNION DISTINCT " +
        "SELECT toFloat64('-0') AS x,number AS y FROM numbers(2)", 2n],
    ];
    for (const [query, expected] of cases) {
      const sql = 'SELECT count() AS n FROM (' + query + ')';
      assert.deepEqual((await engine.execute(sql)).rows, [{ n: expected }], sql);
      if (binary) {
        const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONCompactEachRow'], {
          timeout: 30_000,
        });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr.toString());
        assert.deepEqual(parseLines(reference.stdout.toString()), [[Number(expected)]], sql);
      }
    }
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});
