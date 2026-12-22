import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const missing = 'CAST(NULL AS Nullable(Int64))';
const expressions = [
  ...['<', '<=', '>', '>=', '=', '!='].flatMap((operator) => [
    `${missing} ${operator} 1`, `1 ${operator} ${missing}`, `NULL ${operator} 1`,
  ]),
  'NULL BETWEEN 1 AND 2', '1 BETWEEN NULL AND 0', '1 BETWEEN NULL AND 2',
  '1 NOT BETWEEN NULL AND 0', 'NOT (NULL < 1)',
  "CAST(NULL AS Nullable(Decimal(9,2))) < CAST('1.25' AS Decimal(9,2))",
  "CAST(NULL AS Nullable(Date)) >= toDate('2020-01-01')",
  "toFloat64('nan') < 1", "1 >= toFloat64('nan')",
];
const sql = 'SELECT ' + expressions.flatMap((expression, index) => [
  `(${expression}) AS v${index}`, `toTypeName(${expression}) AS t${index}`,
]).join(',');
const filter = 'SELECT toString(number) AS n FROM numbers(4) WHERE NOT (NULL < number) ORDER BY number';
const compositeExpressions = [
  ...['=', '!=', '<', '<=', '>', '>='].flatMap((operator) => [
    `tuple(NULL,1) ${operator} tuple(NULL,2)`, `tuple(1,NULL) ${operator} tuple(2,NULL)`,
    `[NULL,1] ${operator} [NULL,2]`, `[1,NULL] ${operator} [1,2]`,
  ]),
  'tuple(NULL)=tuple(1)', 'tuple(1,NULL)=tuple(1,NULL)',
  'tuple(tuple(NULL),1)=tuple(tuple(2),2)', 'tuple(NULL) BETWEEN tuple(0) AND tuple(2)',
  'tuple([NULL])<tuple([1])', '[tuple(NULL)]>[tuple(1)]', '[NULL]=[NULL,NULL]',
  "[toFloat64('nan')]=[toFloat64('nan')]", "[toFloat64('nan')]>[toFloat64('inf')]",
  "tuple(toFloat64('nan'))<=tuple(toFloat64('nan'))",
  '[toDecimal64(1,1)]=[toDecimal64(1,2)]', 'tuple(toDecimal64(1,1))=tuple(toDecimal64(1,2))',
  "[toDate('2020-01-01')]=[toDateTime('2020-01-01 00:00:00')]",
  "tuple(toDate('2020-01-01'))=tuple(toDateTime('2020-01-01 00:00:00'))",
];
const compositeSql = 'SELECT ' + compositeExpressions.flatMap((expression, index) => [
  `(${expression}) AS v${index}`, `toTypeName(${expression}) AS t${index}`,
]).join(',');

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-null-comparisons-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('ordered comparisons propagate NULL through negation and ranges', async () => {
  await withEngine(async (engine) => {
    const [row] = (await engine.execute(sql)).rows;
    for (let index = 0; index < 18; index += 1) assert.equal(row[`v${index}`], null);
    assert.equal(row.v19, 0);
    assert.equal(row.v20, null);
    assert.equal(row.v21, 1);
    assert.deepEqual((await engine.execute(filter)).rows, []);
  });
});

test('nullable comparisons and ranges agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withEngine(async (engine) => {
    for (const query of [sql, filter, compositeSql]) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '2', '--query', query + ' FORMAT JSONEachRow',
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const rows = reference.stdout.trim() ? reference.stdout.trim().split('\n').map(JSON.parse) : [];
      assert.deepEqual((await engine.execute(query)).rows, rows);
    }
  });
});

test('tuple comparisons use nullable logic and arrays order nulls last', async () => {
  await withEngine(async (engine) => {
    const [row] = (await engine.execute(compositeSql)).rows;
    assert.equal(row.v0, 0);
    assert.equal(row.v1, 0);
    assert.equal(row.v2, 0);
    assert.equal(row.v3, 0);
    assert.equal(row.t0, 'Nullable(UInt8)');
    assert.equal(row.t2, 'UInt8');
    assert.equal(row.v8, null);
    assert.equal(row.v9, 1);
    assert.equal(row.v11, 0);
  });
});
