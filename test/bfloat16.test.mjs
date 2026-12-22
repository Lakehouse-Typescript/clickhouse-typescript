import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { bfloat16Bits, bfloat16Value, roundBFloat16 } from '../dist/storage/bfloat16.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const wireSql = 'SELECT number AS id,toBFloat16(number/3) AS v,' +
  'if(number=0,NULL,toBFloat16(number/3)) AS n,[toBFloat16(number/3)] AS a,' +
  'tuple(toBFloat16(number),toBFloat16(-toInt64(number))) AS p,' +
  'CAST(toBFloat16(number/3) AS Dynamic) AS d FROM numbers(3)';
const stateSql = 'SELECT sumState(toBFloat16(number/3)) AS s,' +
  'sumWithOverflowState(toBFloat16(number/3)) AS o,avgState(toBFloat16(number/3)) AS a,' +
  'minState(toBFloat16(number/3)) AS m,groupArrayState(toBFloat16(number/3)) AS g,' +
  'uniqUpToState(5)(toBFloat16(number/3)) AS u FROM numbers(3)';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bfloat16-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function reference(sql) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--query', sql], { timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('BFloat16 conversions preserve the upper Float32 bits', async () => {
  assert.equal(bfloat16Bits(1.1), 0x3f8c);
  assert.equal(bfloat16Value(0x3f8c), 1.09375);
  assert.equal(roundBFloat16(0.1), 0.099609375);
  assert.ok(Object.is(roundBFloat16(-0), -0));
  assert.ok(Number.isNaN(roundBFloat16(NaN)));
  await withEngine(async (engine) => {
    const { rows } = await engine.execute(
      "SELECT toBFloat16(1.1) AS a,toBFloat16(0.1) AS b,hex(toBFloat16(1.1)) AS h," +
      "reinterpretAsUInt16(toBFloat16(1.1)) AS bits,reinterpretAsBFloat16(toUInt16(16268)) AS v," +
      "toBFloat16OrNull('bad') AS n,toBFloat16OrZero('bad') AS z," +
      "toBFloat16OrNull(toFixedString('1',2)) AS f,isFinite(toBFloat16(1)) AS finite," +
      "isNaN(toBFloat16('nan')) AS nan",
    );
    assert.deepEqual(rows, [{ a: 1.09375, b: 0.099609375, h: '8C3F', bits: 16268,
      v: 1.09375, n: null, z: 0, f: 1, finite: 1, nan: 1 }]);
    await assert.rejects(engine.execute("SELECT toBFloat16('bad')"));
    await assert.rejects(engine.execute('SELECT toBFloat16OrNull(1)'));
    await assert.rejects(engine.execute('SELECT abs(toBFloat16(1))'));
  });
});

test('BFloat16 arithmetic, vectors, and aggregates use ClickHouse result types', async () => {
  await withEngine(async (engine) => {
    const { rows } = await engine.execute(
      'SELECT toTypeName(toBFloat16(1.1)+toBFloat16(2.2)) AS t,' +
      'toBFloat16(1.1)+toBFloat16(2.2) AS v,' +
      'toTypeName([toBFloat16(1),toUInt8(2)]) AS a,' +
      'toTypeName([toBFloat16(1),toInt16(2)]) AS b,' +
      'toTypeName([toBFloat16(1),toUInt32(2)]) AS c,' +
      'L2Norm([toBFloat16(3),toBFloat16(4)]) AS n,' +
      'dotProduct([toBFloat16(1),toBFloat16(2)],[toBFloat16(3),toBFloat16(4)]) AS d',
    );
    assert.deepEqual(rows, [{ t: 'Float32', v: 3.28125, a: 'Array(BFloat16)',
      b: 'Array(Float32)', c: 'Array(Float64)', n: 5, d: 11 }]);
    const aggregate = await engine.execute(
      'WITH toBFloat16((toInt64(number)%17-8)/3) AS x SELECT sum(x) AS s,' +
      'sumWithOverflowIf(x,number%2=0) AS o,uniqHLL12(x) AS h,uniqUpTo(5)(x) AS u,' +
      'toTypeName(avg(x)) AS t FROM numbers(1000)',
    );
    assert.deepEqual(aggregate.rows, [{ s: -6.984375, o: -2.46875, h: 9n, u: 6n, t: 'Float64' }]);
    await assert.rejects(engine.execute('SELECT L2Distance([toBFloat16(1)],[toUInt64(2)])'));
    await assert.rejects(engine.execute('SELECT quantile(0.5)(toBFloat16(number)) FROM numbers(3)'));
  });
});

test('BFloat16 columns persist through inserts, merges, and reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE bf (id UInt8,v BFloat16,n Nullable(BFloat16),' +
      'a Array(BFloat16),p Tuple(BFloat16,BFloat16)) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO bf VALUES (1,1.1,NULL,[1.1,2.2],(3.3,4.4))');
    await engine.execute('INSERT INTO bf (id,v) VALUES (2,-1.1)');
    await engine.execute('OPTIMIZE TABLE bf FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const { rows } = await new ClickHouseEngine(reopened).execute(
      'SELECT id,toString(v) AS v,toString(n) AS n,toString(a) AS a,toString(p) AS p FROM bf ORDER BY id',
    );
    assert.deepEqual(rows, [
      { id: 1, v: '1.09375', n: null, a: '[1.09375,2.1875]', p: '(3.296875,4.375)' },
      { id: 2, v: '-1.09375', n: null, a: '[]', p: '(0,0)' },
    ]);
  });
});

test('BFloat16 Native and RowBinary values round trip', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(wireSql, { nativeOutput: true });
    assert.deepEqual((await decodeNativeBlocks(encodeNativeBlock(result), 0))[0].rows, result.rows);
    assert.deepEqual(decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result), result.rows);
  });
});

test('BFloat16 expressions and binary states match ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'toBFloat16(1.1)', "toBFloat16OrNull('bad')", "toBFloat16OrZero('bad')",
      'toBFloat16(1.1)+toBFloat16(2.2)', 'toBFloat16(1.1)*toUInt32(2)',
      'L2Norm([toBFloat16(3),toBFloat16(4)])',
      'dotProduct([toBFloat16(1),toBFloat16(2)],[toBFloat16(3),toBFloat16(4)])',
      'cityHash64(toBFloat16(1.1))', 'hex(toBFloat16(1.1))',
    ];
    const sql = 'SELECT ' + expressions.flatMap((expression, i) => [
      'toTypeName(' + expression + ') AS t' + i, 'toString(' + expression + ') AS v' + i,
    ]).join(',');
    const expected = JSON.parse(reference(sql + ' FORMAT JSONEachRow').toString());
    assert.deepEqual((await engine.execute(sql)).rows[0], expected);
    for (const query of [wireSql, stateSql]) {
      const result = await engine.execute(query, { nativeOutput: true });
      assert.deepEqual(encodeNativeBlock(result), reference(query + ' FORMAT Native'));
      assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference(query + ' FORMAT RowBinary'));
    }
  });
});
