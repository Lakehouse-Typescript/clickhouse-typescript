import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const operations = ['plus', 'minus', 'multiply', 'divide', 'equals', 'notEquals',
  'less', 'lessOrEquals', 'greater', 'greaterOrEquals'];
const types = ['UInt8', 'Int16', 'UInt32', 'Int64', 'Float32', 'Float64'];
const queries = operations.map((name) => {
  const expressions = types.flatMap((left) => types.map((right) =>
    `${name}(to${left}(7),to${right}(2))`));
  return select(expressions);
});
queries.push(select([
  ...types.map((type) => `negate(to${type}(7))`),
  'plus(toInt8(-120),toInt8(-100))', 'minus(toUInt8(0),toUInt8(255))',
  "multiply(toDecimal64('1.25',2),toDecimal64('2.00',2))",
  "divide(toDecimal64('1.25',2),toDecimal64('2.00',2))",
  'plus(toNullable(toUInt8(2)),toUInt8(1))', 'plus(CAST(NULL AS Nullable(Int64)),1)',
  'negate(CAST(NULL AS Nullable(Int32)))', 'equals(NULL,1)',
  'equals([1,2],[1,2])', 'notEquals(tuple(1,NULL),tuple(2,1))',
  "less('abc','abd')", 'greaterOrEquals(toFloat64(\'nan\'),1)',
  "plus(toDate('2024-01-01'),2)", "minus(toDate('2024-01-05'),toDate('2024-01-01'))",
  'negate(NULL)', 'plus(NULL,1)', 'plus(NULL,NULL)', 'plus(toBool(1),toBool(1))',
  'negate(toNullable(toBool(1)))', 'equals(1,\'1\')', 'less(\'1\',1)',
  'plus([1,2],[3,4])', 'minus([[1,2],[3]],[[3,4],[5]])',
  'multiply([1,2],2)', 'divide(2,[[1,2],[3]])',
  'multiply([1],CAST(NULL AS Nullable(UInt8)))',
  'plus(tuple(1,2),tuple(3,4))', 'negate(tuple(1,NULL))', 'multiply(tuple(1,2),2)',
  "plus([toDate('2024-01-01')],[1])",
]));

queries.push(select(['-2', '- 2', '-(2)', 'negate(2)', '-toUInt8(2)', '-(-2)', '-(+2)', '+2',
  '-128', '-129', '-256', '-(toInt8(-128))', '-toUInt64(2)', '-toFloat32(2)']));

function select(expressions) {
  return 'SELECT ' + expressions.flatMap((expression, index) => [
    `toString(${expression}) AS v${index}`, `toTypeName(${expression}) AS t${index}`,
  ]).join(',');
}

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-operator-functions-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('operator functions use arithmetic and comparison types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT plus(toUInt8(250),toUInt8(10)) AS p,' +
      'toTypeName(plus(toUInt8(250),toUInt8(10))) AS t,negate(toUInt8(7)) AS n,' +
      "equals('a','a') AS e,less(3,2) AS l");
    assert.deepEqual(result.rows, [{ p: 260, t: 'UInt16', n: -7, e: 1, l: 0 }]);
    for (const query of ['SELECT plus(1)', 'SELECT equals(1,2,3)', 'SELECT negate()']) {
      await assert.rejects(engine.execute(query), /Number of arguments for function/);
    }
    for (const query of ["SELECT toTypeName(plus('a','b'))", 'SELECT toTypeName(multiply([1],[2]))',
      'SELECT plus([1],[2,3])', "SELECT toTypeName(negate(toDate('2024-01-01')))"]) {
      await assert.rejects(engine.execute(query));
    }
  });
});

test('operator functions agree with ClickHouse across scalar types', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    for (const query of queries) {
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', query + ' FORMAT JSONEachRow'], {
        encoding: 'utf8', timeout: 60_000,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual((await engine.execute(query)).rows, [JSON.parse(reference.stdout)], query.slice(0, 80));
    }
  });
});
