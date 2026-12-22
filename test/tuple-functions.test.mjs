import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-tuple-functions-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function native(sql, check = true) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--query', sql], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  if (check) assert.equal(result.status, 0, result.stderr.toString());
  return result;
}

test('tuple names and field operations preserve values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT tupleNames((1,'x')) AS names, tupleConcat((1,2),tuple('x')) AS joined," +
      'tuplePlus((1,2),(3,4)) AS added, tupleMultiplyByNumber((2,3),4) AS scaled,' +
      'tupleHammingDistance((1,2,3),(1,4,5)) AS distance',
    );
    assert.deepEqual(result.rows[0], {
      names: ['1', '2'], joined: [1, 2, 'x'], added: [4, 6], scaled: [8, 12], distance: 2,
    });
  });
});

test('tuple functions agree with ClickHouse', { skip: !binary }, async () => {
  const cases = [
    "tupleNames((1,'x'))", "tupleNames(CAST((1,'x') AS Tuple(a UInt8,b String)))",
    'tupleNames(CAST(NULL AS Nullable(Tuple(a UInt8,b String))))',
    'tupleToNameValuePairs((1,2))', 'tupleToNameValuePairs(CAST((1,2) AS Tuple(a UInt8,b UInt8)))',
    'tupleToNameValuePairs(CAST(NULL AS Nullable(Tuple(a UInt8,b UInt8))))',
    "flattenTuple(CAST((1,('x',2)) AS Tuple(a UInt8,b Tuple(c String,d UInt16))))",
    'flattenTuple(CAST((1,(2,3)) AS Tuple(a UInt8,b Tuple(UInt8,UInt8))))',
    "flattenTuple(CAST(([tuple(1,'a'),tuple(2,'b')],4) AS Tuple(rows Array(Tuple(x UInt8,y String)),n UInt16)))",
    "flattenTuple(CAST(([[tuple(1,'a'),tuple(2,'b')]],4) AS Tuple(rows Array(Array(Tuple(x UInt8,y String))),n UInt16)))",
    'flattenTuple(CAST(NULL AS Nullable(Tuple(a UInt8,b Tuple(c UInt8,d String)))))',
    'tupleConcat(CAST((1,2) AS Tuple(a UInt8,b UInt8)),(3,4))',
    'tupleConcat(tuple(),tuple())', 'tupleConcat(CAST(NULL AS Nullable(Tuple(a UInt8))))',
    'tupleHammingDistance((1,2),(1,3))', 'tupleHammingDistance((),())',
    "tupleHammingDistance(('a',1),('b',2))", 'tupleHammingDistance((NULL,2),(NULL,3))',
    'tupleHammingDistance((toNullable(1),toNullable(2)),(toNullable(1),toNullable(3)))',
    'tupleHammingDistance((1,2,3,4),(1,2,2,4))',
    'tuplePlus((toUInt8(250),toInt16(-3)),(toUInt8(10),toUInt32(9)))',
    'tupleMinus((1,2),(3,4))', 'tupleMultiply((1,2),(3,4))', 'tupleDivide((1,2),(3,4))',
    'tupleIntDiv((1,2),(3,4))', 'tupleIntDivOrZero((1,2),(0,1))', 'tupleModulo((1,2),(3,4))',
    'tupleNegate((1,2))', 'tupleNegate((toUInt64(18446744073709551615),toInt8(-128)))',
    'tupleMultiplyByNumber((1,2),3)', 'tupleDivideByNumber((1,2),3)',
    'tupleIntDivByNumber((1,2),3)', 'tupleIntDivOrZeroByNumber((1,2),0)',
    'tupleModuloByNumber((1,2),3)', 'tuplePositiveModuloByNumber((1,2),3)',
    'tupleMultiplyByNumber((toNullable(2),3),toNullable(toInt16(-2)))',
    'tupleDivideByNumber((1,2),toNullable(toInt16(-2)))',
    "tupleIntDiv((true,toDecimal32('3.25',2)),(toDecimal32('0.5',1),toInt8(2)))",
    "tupleIntDivOrZeroByNumber((toDecimal64('-2.50',2),true),toDecimal32('0.5',1))",
    'tupleModuloByNumber((toFloat64(-2.5),toFloat64(1e20)),toFloat32(1.25))',
    "tuplePositiveModuloByNumber((toFloat64('-0'),toFloat64('inf')),2)",
    'tuplePlus(CAST((1,2) AS Tuple(a UInt8,b UInt8)),CAST((3,4) AS Tuple(a UInt8,b UInt8)))',
    'tuplePlus((),())', 'tupleNegate(())', 'tuplePlus((1,NULL),(2,3))',
    'tuplePlus(CAST(NULL AS Nullable(Tuple(a UInt8))),tuple(1))',
    "tuplePlus((toDecimal32('1.20',2),toFloat32(2)),(toDecimal32('2.30',2),toFloat32(3)))",
  ];
  await withEngine(async (engine) => {
    for (const expression of cases) {
      const sql = 'SELECT toTypeName(' + expression + ') AS t,' + expression + ' AS v';
      const expected = native(sql + ' FORMAT RowBinary').stdout;
      const actual = await engine.execute(sql);
      assert.deepEqual(encodeRowBinary(actual, 'RowBinary'), expected, expression);
    }
  });
});

test('tuple functions reject invalid inputs', async () => {
  await withEngine(async (engine) => {
    for (const expression of [
      'tupleConcat()', 'tupleNames(1)', "tupleToNameValuePairs((1,'x'))", 'tupleToNameValuePairs(tuple())',
      'flattenTuple((1,2))', 'tuplePlus((1,2),tuple(3))', "tuplePlus(('a',1),('b',2))",
      'tupleHammingDistance((1,2),tuple(1))', "tupleMultiplyByNumber((1,2),'3')",
      'tupleModulo((1,2),(0,1))',
      'tuplePlus(tuple(toUInt128(1)),tuple(toFloat64(2)))',
    ]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) assert.notEqual(native('SELECT ' + expression, false).status, 0, expression);
    }
  });
});
