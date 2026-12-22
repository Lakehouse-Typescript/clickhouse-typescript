import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
const inspection = 'SELECT id,JSONDynamicPaths(j) AS dynamic,JSONSharedDataPaths(j) AS shared,' +
  'toJSONString(JSONDynamicPathsWithTypes(j)) AS dynamic_types,' +
  'toJSONString(JSONSharedDataPathsWithTypes(j)) AS shared_types,JSONAllPaths(j) AS all_paths FROM ';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-json-layout-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('JSON dynamic and shared paths follow insert blocks and merged parts', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE events (id UInt8,j JSON(t UInt8,max_dynamic_paths=1)) ENGINE=MergeTree ORDER BY id');
    const insert = (rows) => 'INSERT INTO events VALUES ' + rows.map(([id, doc]) => '(' + id + ',' + quote(doc) + ')').join(',');
    await engine.execute(insert([[1, '{"t":1,"z":1,"a":2}'], [2, '{"z":3,"b":4}']]));
    await engine.execute(insert([[3, '{"b":5}'], [4, '{"b":6,"a":7}']]));
    const before = (await engine.execute(inspection + 'events ORDER BY id')).rows;
    assert.deepEqual(before.map(({ dynamic, shared }) => [dynamic, shared]), [
      [['z'], ['a']], [['z'], ['b']], [['b'], []], [['b'], ['a']],
    ]);
    await engine.execute('OPTIMIZE TABLE events FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const rows = (await new ClickHouseEngine(reopened).execute(inspection + 'events ORDER BY id')).rows;
    assert.deepEqual(rows.map(({ dynamic, shared }) => [dynamic, shared]), [
      [[], ['a', 'z']], [['b'], ['z']], [['b'], []], [['b'], ['a']],
    ]);
  });
});

test('JSON path layouts agree with ClickHouse for insert blocks and merges', { skip: !binary }, async () => {
  const create = 'CREATE TABLE events (id UInt8,j JSON(t UInt8,max_dynamic_paths=1)) ENGINE=MergeTree ORDER BY id;';
  const insert = [
    'INSERT INTO events VALUES (1,\'{"t":1,"z":1,"a":2}\'),(2,\'{"z":3,"b":4}\');',
    'INSERT INTO events VALUES (3,\'{"b":5}\'),(4,\'{"b":6,"a":7}\');',
  ];
  const select = inspection + 'events ORDER BY id';
  const reference = (query) => {
    const result = spawnSync(binary, ['local', '--max_threads', '2', '--multiquery', '--query', query], {
      encoding: 'utf8', timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n').map((line) => JSON.parse(line));
  };
  await withEngine(async (engine) => {
    await engine.execute(create);
    for (const sql of insert) await engine.execute(sql);
    await engine.execute('OPTIMIZE TABLE events FINAL');
    const expected = reference([create, ...insert, 'OPTIMIZE TABLE events FINAL;', select + ' FORMAT JSONEachRow'].join(' '));
    assert.deepEqual((await engine.execute(select)).rows, expected);
  });
});

test('JSON path layouts support zero dynamic paths and typed paths', async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT JSONDynamicPaths(j) AS dynamic,JSONSharedDataPaths(j) AS shared,' +
      'toJSONString(JSONSharedDataPathsWithTypes(j)) AS types FROM (SELECT CAST(' +
      quote('{"t":1,"a":2,"b":"hello"}') + ' AS JSON(t UInt8,max_dynamic_paths=0)) AS j)';
    assert.deepEqual((await engine.execute(sql)).rows[0], {
      dynamic: [], shared: ['a', 'b'], types: '{"a":"Int64","b":"String"}',
    });
  });
});

const mutationSetup = [
  'CREATE TABLE events (id UInt8,n UInt8,j JSON(max_dynamic_paths=1)) ENGINE=MergeTree ORDER BY id',
  `INSERT INTO events VALUES (1,1,'{"z":1,"a":2}'),(2,2,'{"z":3,"b":4}')`,
];
const mutationSelect = 'SELECT id,JSONDynamicPaths(j) AS dynamic,JSONSharedDataPaths(j) AS shared FROM events ORDER BY id';
const mutations = [
  [`ALTER TABLE events UPDATE j=CAST('{"c":5,"d":6}' AS JSON) WHERE id=1`,
    [[['c'], ['d']], [[], ['b', 'z']]]],
  [`ALTER TABLE events UPDATE j=CAST('{"c":5,"d":6}' AS JSON) WHERE id=2`,
    [[['z'], ['a']], [[], ['c', 'd']]]],
  ['ALTER TABLE events UPDATE n=3 WHERE id=1', [[['z'], ['a']], [['z'], ['b']]]],
  ['ALTER TABLE events DELETE WHERE id=1', [[['z'], ['b']]]],
  ['ALTER TABLE events MODIFY COLUMN j JSON(max_dynamic_paths=0)', [[[], ['a', 'z']], [[], ['b', 'z']]]],
  ['ALTER TABLE events MODIFY COLUMN j JSON(max_dynamic_paths=2)', [[['a', 'z'], []], [['z'], ['b']]]],
  ['ALTER TABLE events UPDATE j=j WHERE id=1', [[['z'], ['a']], [['z'], ['b']]]],
];

function waitForMutation(sql) {
  return /^ALTER TABLE \w+ (UPDATE|DELETE) /.test(sql) ? sql + ' SETTINGS mutations_sync=1' : sql;
}

test('JSON path layouts follow mutations and type changes', async () => {
  for (const [mutation, expected] of mutations) {
    await withEngine(async (engine) => {
      for (const sql of [...mutationSetup, mutation]) await engine.execute(waitForMutation(sql));
      const rows = (await engine.execute(mutationSelect)).rows;
      assert.deepEqual(rows.map(({ dynamic, shared }) => [dynamic, shared]), expected, mutation);
    });
  }
});

test('JSON mutation layouts agree with ClickHouse', { skip: !binary }, async () => {
  for (const [mutation] of mutations) {
    await withEngine(async (engine, root) => {
      for (const sql of [...mutationSetup, mutation]) await engine.execute(waitForMutation(sql));
      const referencePath = await mkdtemp(join(root, 'reference-'));
      const query = [...mutationSetup, mutation + ' SETTINGS mutations_sync=2', mutationSelect + ' FORMAT JSONEachRow'].join('; ');
      const reference = spawnSync(binary, ['local', '--path', referencePath, '--max_threads', '2', '--multiquery', '--query', query], {
        encoding: 'utf8', timeout: 60_000,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual((await engine.execute(mutationSelect)).rows, expected, mutation);
    });
  }
});
