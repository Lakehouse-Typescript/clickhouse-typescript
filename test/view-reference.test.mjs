import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const executeFile = promisify(execFile);

test('Set and Join inserts pass the full input block to materialized views', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-view-input-block-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const setup = [
    'CREATE TABLE s (x UInt64) ENGINE=Set',
    'CREATE TABLE j (x UInt64, y UInt64) ENGINE=Join(ANY,LEFT,x)',
    'CREATE TABLE dst (kind String, x UInt64) ENGINE=Memory',
    "CREATE MATERIALIZED VIEW sv TO dst AS SELECT 'set' AS kind, x FROM s",
    "CREATE MATERIALIZED VIEW jv TO dst AS SELECT 'join' AS kind, x FROM j",
    'INSERT INTO s VALUES (1),(1),(2)',
    'INSERT INTO s VALUES (1)',
    'INSERT INTO s VALUES (1)',
    'INSERT INTO j VALUES (1,10),(1,11),(2,20)',
    'INSERT INTO j VALUES (1,12)',
  ];
  const query = 'SELECT kind,x,toUInt32(count()) AS n FROM dst GROUP BY kind,x ORDER BY kind,x';
  const expected = [
    { kind: 'join', x: 1, n: 3 }, { kind: 'join', x: 2, n: 1 },
    { kind: 'set', x: 1, n: 4 }, { kind: 'set', x: 2, n: 1 },
  ];
  try {
    for (const sql of setup) await engine.execute(sql);
    const rows = (await engine.execute(query)).rows.map((row) => ({ ...row, x: Number(row.x) }));
    assert.deepEqual(rows, expected);
    if (binary) {
      const reference = executeFile(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4', '--multiquery',
        '--output_format_json_quote_64bit_integers', '0', '--query', [...setup, query + ' FORMAT JSONEachRow'].join('; ')],
      { timeout: 60_000 });
      reference.child.stdin.end();
      const { stdout } = await reference;
      assert.deepEqual(stdout.trim().split('\n').map((line) => JSON.parse(line)), expected);
    }
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('inferred view schemas agree with ClickHouse', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-view-reference-'));
  const store = new MergeTreeStore(join(root, 'typescript'));
  await store.open();
  const engine = new ClickHouseEngine(store);
  const schema = 'CREATE TABLE src (x UInt8, n Nullable(Int16), s String, a Array(UInt16), t Tuple(UInt8,String)) ENGINE=Memory';
  const expressions = [
    '1', '-1', '256', '1.5', 'NULL', 'true', "'abc'", 'x', 'n', 'a', 't', 'x+1', 'x-1', 'x/2',
    'toString(x)', 'toUInt64(x)', 'coalesce(n,0)', 'arrayMap(z -> z+1,a)', 'arrayJoin(a)',
    'tuple(1,2)', 'map(1,2)', 'CAST(x AS Nullable(UInt16))', 'toDate(1)', 'toDecimal32(x,2)',
    'sum(x)', 'count()', 'avg(x)', 'uniq(x)', '(SELECT 42)', '(SELECT [1])', 'x IN (1,2)',
  ];
  const queries = expressions.map((expression) => `SELECT ${expression} AS y FROM src`);
  queries.push('SELECT x AS y FROM src UNION ALL SELECT toUInt16(1) AS y');
  try {
    const sql = [schema, ...queries.map((query, index) => `CREATE VIEW v${index} AS ${query}`),
      "SELECT table,name,type FROM system.columns WHERE database='default' AND table LIKE 'v%' ORDER BY table,position FORMAT JSONEachRow"].join(';');
    const { stdout } = await executeFile(binary, ['local', '--path', join(root, 'native'), '--multiquery', '--query', sql],
      { timeout: 60000, maxBuffer: 1024 * 1024 });
    const expected = new Map();
    for (const line of stdout.trim().split('\n')) {
      const { table, name, type } = JSON.parse(line);
      if (!expected.has(table)) expected.set(table, []);
      expected.get(table).push([name, type]);
    }
    await engine.execute(schema);
    for (const [index, query] of queries.entries()) {
      const name = `v${index}`;
      await engine.execute(`CREATE VIEW ${name} AS ${query}`);
      const columns = (await engine.execute(`DESCRIBE TABLE ${name}`)).rows.map((row) => [row.name, row.type]);
      assert.deepEqual(columns, expected.get(name), query);
    }
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});
