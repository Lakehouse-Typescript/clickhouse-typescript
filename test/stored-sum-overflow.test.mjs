import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const cases = [
  ['SummingMergeTree', 'UInt8', ['255', '2'], '1'],
  ['SummingMergeTree', 'Int8', ['127', '1'], '-128'],
  ['SummingMergeTree', 'UInt64', ['18446744073709551615', '2'], '1'],
  ['SummingMergeTree', 'Decimal(9, 2)', ['9999999.99', '9999999.99', '9999999.99'], '-12949672.99'],
  ['SummingMergeTree', 'Decimal(38, 2)', Array(3).fill('999999999999999999999999999999999999.99'),
    '-402823669209384634633746074317682114.59'],
  ['AggregatingMergeTree', 'SimpleAggregateFunction(sum, UInt64)', ['18446744073709551615', '2'], '1'],
  ['AggregatingMergeTree', 'SimpleAggregateFunction(sumWithOverflow, Decimal(9, 2))',
    ['9999999.99', '9999999.99', '9999999.99'], '-12949672.99'],
  ['AggregatingMergeTree', 'SimpleAggregateFunction(sum, Decimal(38, 2))',
    Array(3).fill('999999999999999999999999999999999999.99'), '-402823669209384634633746074317682114.59'],
];

function statements(engine, type, values) {
  return [
    'CREATE TABLE sums (id UInt8, v ' + type + ') ENGINE = ' + engine + ' ORDER BY id',
    ...values.map((value) => 'INSERT INTO sums VALUES (1,' + (type.includes('Decimal') ? "'" + value + "'" : value) + ')'),
    'SELECT toString(v) AS s FROM sums FINAL',
    'OPTIMIZE TABLE sums FINAL',
    'SELECT toString(v) AS s FROM sums',
  ];
}

test('stored sums wrap at their physical width before and after merging', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-stored-sums-'));
  try {
    for (const [index, [engineName, type, values, expected]] of cases.entries()) {
      const path = join(root, String(index));
      const store = new MergeTreeStore(path);
      await store.open();
      const engine = new ClickHouseEngine(store);
      const sql = statements(engineName, type, values);
      for (const statement of sql) {
        const result = await engine.execute(statement);
        if (statement.startsWith('SELECT')) assert.deepEqual(result.rows, [{ s: expected }], type);
      }
      const reopened = new MergeTreeStore(path);
      await reopened.open();
      const result = await new ClickHouseEngine(reopened).execute('SELECT toString(v) AS s FROM sums');
      assert.deepEqual(result.rows, [{ s: expected }], type);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stored sum widths agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, () => {
  for (const [engine, type, values, expected] of cases) {
    const sql = ['SET optimize_on_insert = 0', ...statements(engine, type, values)
      .map((statement) => statement.startsWith('SELECT') ? statement + ' FORMAT JSONEachRow' : statement)].join('; ');
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '2', '--multiquery', '--query', sql,
    ], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    const rows = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(rows, [{ s: expected }, { s: expected }], type);
  }
});
