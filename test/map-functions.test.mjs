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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-map-functions-'));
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

test('map transformations retain duplicate keys and their order', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT mapFilter((k,v)->v>1,map('a',1,'a',2,'b',3)) AS filtered," +
      "mapUpdate(map('a',1,'a',2,'b',3),map('a',4,'a',5)) AS updated," +
      "mapRemove(map('a',1,'a',2,'b',3),'a') AS removed," +
      "mapConcat(map('a',1),map('a',2)) AS joined," +
      "mapExists((k,v)->v>2,map('a',1,'b',3)) AS exists," +
      "mapAll((k,v)->v>2,map()) AS all_empty",
    );
    assert.deepEqual(result.rows[0], {
      filtered: [['a', 2], ['b', 3]], updated: [['b', 3], ['a', 4], ['a', 5]],
      removed: [['b', 3]], joined: [['a', 1], ['a', 2]], exists: 1, all_empty: 1,
    });
  });
});

test('map functions and tuple access agree with ClickHouse', { skip: !binary }, async () => {
  const cases = [
    "mapEntries(map('a',1,'a',2,'b',3))", 'mapEntries(map())',
    "mapConcat(map('a',1),map('a',toUInt16(2),'b',3))", "mapConcat(map(),map('a',1))",
    "mapConcat([('b',2)],map('a',1))", "mapConcat(map('a',toNullable(1)),map('b',2))",
    "mapConcat([],map('a',1))",
    "mapConcat(CAST(map('a','x') AS Map(LowCardinality(String),LowCardinality(String)))," +
      "CAST(map('b','y') AS Map(LowCardinality(String),LowCardinality(String))))",
    "mapConcat(CAST(map('a','x') AS Map(LowCardinality(String),LowCardinality(String))),map('b','y'))",
    "mapFilter((k,v)->1,CAST(map('a','x') AS Map(LowCardinality(String),LowCardinality(String))))",
    "mapApply(x->x,CAST(map('a','x') AS Map(LowCardinality(String),LowCardinality(String))))",
    "mapUpdate(map('a',1,'a',2,'b',3),map('a',4,'a',5,'c',6))",
    'mapUpdate(map(1,2,1,3,2,4),map(1,5,1,6))',
    "mapUpdate(map(toFloat64('-0'),1),map(toFloat64(0),2))",
    "mapUpdate(map(toFloat64('nan'),1),map(toFloat64('nan'),2))",
    'mapUpdate(map([1,2],1),map([1,2],2))',
    "mapRemove(map('a',1,'a',2,'b',3),'a')", "mapRemove(map('a',1),NULL)",
    'mapRemove(map(1,2,2,3),toInt64(1))',
    "mapRemove(map(toFloat64('nan'),1,toFloat64(2),2),toFloat64('nan'))",
    'mapFromArrays([toNullable(1),toNullable(2)],[3,4])', 'mapFromArrays([],[])',
    "mapFromArrays(map('a',1),['x'])", "mapFromArrays(['x'],map('a',1))",
    "mapFromArrays([tuple(1,'a'),tuple(2,'b')],[1,2])",
    "mapApply((k,v)->(k,v+1),map('a',1,'b',2))", "mapApply(x->x,map('a',1,'a',2))",
    "mapApply((x,y)->(x,y),map('a',1),map('b',2))",
    "mapApply((x,y)->(x.1,y),map('a',1,'b',2),[3,4])",
    "mapFilter(x->x.2>1,map('a',1,'b',2,'a',3))",
    "mapFilter((k,v)->v>1,map('a',1,'b',2,'a',3))",
    "mapFilter((x,y)->y>1,map('a',1,'b',2),[1,2])",
    "mapFilter(x->x.keys='a',map('a',1,'b',2))",
    "mapExists((k,v)->v>2,map('a',1,'b',3))", "mapAll((k,v)->v>2,map('a',1,'b',3))",
    'mapExists((k,v)->v>2,map())', 'mapAll((k,v)->v>2,map())',
    "mapFilter(x->NULL,map('a',1))", "mapExists(x->NULL,map('a',1))", "mapAll(x->NULL,map('a',1))",
    "mapSort(map('b',2,'a',3,'a',1))", "mapReverseSort(map('b',2,'a',3,'a',1))",
    "mapSort((k,v)->v,map('b',2,'a',3,'a',1))",
    "mapReverseSort((k,v)->v,map('b',2,'a',3,'a',1))",
    "mapSort((x,y)->y.2,map('a',1,'b',2),map('x',2,'y',1))",
    "mapPartialSort((k,v)->v,2,map('c',4,'a',3,'b',1,'d',2))",
    "mapPartialReverseSort(2,map('c',4,'a',3,'b',1,'d',2))",
    "mapPartialSort(0,map('c',4,'a',3,'b',1,'d',2))",
    "mapApply((k,v)->(k,toString(v)),map('a',1,'a',2))",
    "tuple(1,tuple('a',2)).2.1",
    "mapAdd(map('b',1,'a',2,'b',3),map('a',4,'c',5))",
    "mapSubtract(map('b',1,'a',2,'b',3),map('a',4,'c',5))",
    'mapAdd(map(1,toInt8(-2),2,toInt8(4)),map(1,toInt64(5)))',
    'mapSubtract(map(1,toUInt64(0)),map(1,toUInt8(1),2,toUInt8(2)))',
    "mapAdd(map('a',toFloat32(1.25)),map('a',toFloat64(2.5)))",
    "mapAdd((['b','a'],[1,2]),(['a'],[3]))",
    'mapSubtract(([1,2],[1,2]),([2,3],[3,4]))',
    "mapAdd(map('a',toDecimal128('1.25',2)),map('a',toDecimal128('2.50',2)))",
    "mapSubtract(map('a',toDecimal256('1.25',2)),map('a',toDecimal256('2.50',2)))",
    'mapAdd(map(true,1),map(false,2))',
    'mapPopulateSeries(map(1,10,5,20),6)', 'mapPopulateSeries(map(3,9,1,7,3,8))',
    'mapPopulateSeries([1,3,3],[10,30,31],5)',
    'mapPopulateSeries([toInt8(-2),toInt8(1)],[1,2])',
    'mapPopulateSeries([toInt128(1)],[toUInt128(3)],3)',
    'mapPopulateSeries([true,false],[1,2])', 'mapPopulateSeries([toUInt8(1)],[true],3)',
    'mapPopulateSeries(map(5,2),3)',
    'mapPopulateSeries(CAST([] AS Array(Int16)),CAST([] AS Array(UInt32)),5)',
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

test('map functions reject invalid inputs', async () => {
  await withEngine(async (engine) => {
    const cases = [
      "mapUpdate(map('a',1),map('a',toUInt16(2)))", "mapRemove(map('a',1),2)",
      "mapApply(x->x.2,map('a',1))", "mapExists(map('a',1))",
      "mapFilter((k,v)->v,map('a',toUInt16(1)))",
      "mapFilter((x,y)->y>1,map('a',1),[1,2])",
      "mapFromArrays([1,NULL],[2,3])", 'mapFromArrays([1],[2,3])',
      "mapAdd(map('a',toUInt8(1)),map('a',toInt8(2)))",
      "mapAdd(map(toFloat64(1),1),map(toFloat64(2),2))",
      'mapUpdate(map(tuple(1,2),1),map(tuple(1,2),2))',
      'mapPopulateSeries([1,2],[3],5)', 'mapPopulateSeries(map(1,2),-1)',
    ];
    for (const expression of cases) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) assert.notEqual(native('SELECT ' + expression, false).status, 0, expression);
    }
  });
});
