import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const expressions = [
  "toTime('12:34:56')", "toTime('-01:02:03')", 'toTime(3600000)', 'toTime(-1.9)',
  "toTime64('12:34:56.123456789',3)", "toTime64('-01:02:03.123456789',9)",
  'toTime64(1.001,3)', "toTime64(toDecimal64('1.001',3),3)",
  "toTime(toTime64('-00:00:01.999',3))", "toTime64(toTime64('-00:00:01.999',3),2)",
  "toTime64(toDateTime64('2024-01-02 12:34:56.123',3,'Europe/Berlin'),6)",
  "toTimeOrNull('bad')", "toTime64OrZero('bad',3)",
  "toInt64(toTime64('-00:00:01.999',3))", "toFloat64(toTime64('-00:00:01.999',3))",
  "toTime('01:02:03')+1", "toTime('01:02:03')-toTime(1)",
  "toTime64('01:02:03.456',3)-toTime64('00:00:01.234567',6)",
  "toTime64('01:02:03.456',3)+toIntervalMicrosecond(1)",
  "toTime64('01:02:03.456',3)+toIntervalMonth(1)",
  "toTime64('999:59:59.900',3)+toIntervalMillisecond(200)",
  "toTime64('00:00:00.456',3)-toIntervalSecond(99999999)",
  "addHours(toTime('01:02:03'),2)", "addMilliseconds(toTime64(1,0),1)",
  "toTime('01:02:03')='01:02:03'", "toTime64('01:02:03.456',3)=3723.456",
  "toTime64('01:02:03.456',3)=toDecimal64('3723.4560',4)",
  "toDecimal64(toTime64('01:02:03.456',3),3)",
  "CAST(toTime64('-00:00:01.234567',6) AS Decimal(12,3))",
  "toTime64OrNull('01:02:03.123')", "toTime64OrZero('bad')",
  "toTime(toFixedString('01:02:03',12))",
  "toTime64OrNull(toFixedString('01:02:03.123',16),3)",
  'toTime(NULL)', 'toTime64(NULL,3)', 'toTime(1)+NULL', 'NULL+toTime64(1,3)',
];
const scalarSql = 'SELECT ' + expressions.flatMap((expression, index) => [
  'toTypeName(' + expression + ') AS t' + index, 'toString(' + expression + ') AS v' + index,
]).join(',');
const wireSql = "SELECT number AS id,toTime(number)-1 AS t,toTime64(number,6) AS u," +
  "if(number=0,NULL,toTime64(number,3)) AS n," +
  "[toTime64(number,3)] AS a,tuple(toTime(number),toTime64(number,9)) AS p FROM numbers(3)";

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-time-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function reference(sql, options = {}) {
  const result = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql], {
    timeout: 60_000, ...options,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr?.toString());
  return result.stdout;
}

test('Time conversions, arithmetic, and comparisons preserve precision', async () => {
  await withEngine(async (engine) => {
    const [row] = (await engine.execute(scalarSql)).rows;
    assert.deepEqual(expressions.slice(0, 15).map((_expression, index) => [row['t' + index], row['v' + index]]), [
      ['Time', '12:34:56'], ['Time', '-01:02:03'], ['Time', '999:59:59'], ['Time', '-00:00:01'],
      ['Time64(3)', '12:34:56.123'], ['Time64(9)', '-01:02:03.123456789'],
      ['Time64(3)', '00:00:01.000'], ['Time64(3)', '00:00:01.001'],
      ['Time', '-00:00:02'], ['Time64(2)', '-00:00:01.99'],
      ['Time64(6)', '12:34:56.123000'], ['Nullable(Time)', null], ['Time64(3)', '00:00:00.000'],
      ['Int64', '-1'], ['Float64', '-1.999'],
    ]);
    await assert.rejects(engine.execute("SELECT toTime(1)+toTime(1)"), /Time/);
    await assert.rejects(engine.execute("SELECT toTime(1)+toIntervalDay(1)"), /Time/);
    await assert.rejects(engine.execute("SELECT sum(toTime64(1,3))"), /Time/);
    assert.deepEqual((await engine.execute(
      'SELECT toTypeName(toTime(NULL)) AS a,toTypeName(toTime(1)+NULL) AS b',
    )).rows[0], { a: 'Nullable(Nothing)', b: 'Nullable(Nothing)' });
    await assert.rejects(engine.execute("SELECT CAST('00:00:00' AS Time) SETTINGS enable_time_time64_type=0"), /Time/);
    assert.equal((await engine.execute(
      'SELECT toTypeName(toTime64(1,3)) AS t SETTINGS allow_experimental_time_time64_type=0',
    )).rows[0].t, 'Time64(3)');
  });
});

test('Time averages round ties to even', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT toString(avg(toTime(number+1))) AS a,' +
      'toString(avg(toTime64((-toInt64(number)-1)/1000,3))) AS b,' +
      'toTypeName(avg(toTime64(number,9))) AS t FROM numbers(2)',
    );
    assert.deepEqual(result.rows, [{ a: '00:00:02', b: '-00:00:00.002', t: 'Time64(9)' }]);
    const empty = await engine.execute('SELECT toString(avg(toTime64(number,3))) AS t FROM numbers(0)');
    assert.deepEqual(empty.rows, [{ t: '00:00:00.000' }]);
    const merged = await engine.execute(
      'SELECT toString(avgMerge(s)) AS t FROM ' +
      '(SELECT avgState(toTime64(number/1000,3)) AS s FROM numbers(4) GROUP BY number%2)',
    );
    assert.deepEqual(merged.rows, [{ t: '00:00:00.002' }]);
    await assert.rejects(engine.execute("SELECT toDecimal64(toTime(1),2)"), /Illegal column Time/);
  });
});

test('Time columns survive inserts, merges, defaults, and reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE times (id UInt8,t Time,u Time64(6),n Nullable(Time64(3)),a Array(Time64(3))) ' +
      'ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO times VALUES (1,'01:02:03','-00:00:01.234567',NULL,['00:00:01.234'])");
    await engine.execute('INSERT INTO times FORMAT JSONEachRow', {
      inputData: '{"id":2,"t":"-00:00:01","u":"12:34:56.123456","n":"00:00:00.001","a":[]}',
    });
    await engine.execute('INSERT INTO times (id) VALUES (3)');
    await engine.execute('OPTIMIZE TABLE times FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const rows = (await new ClickHouseEngine(reopened).execute(
      'SELECT id,toString(t) AS t,toString(u) AS u,toString(n) AS n,toString(a) AS a FROM times ORDER BY id',
    )).rows;
    assert.deepEqual(rows, [
      { id: 1, t: '01:02:03', u: '-00:00:01.234567', n: null, a: "['00:00:01.234']" },
      { id: 2, t: '-00:00:01', u: '12:34:56.123456', n: '00:00:00.001', a: '[]' },
      { id: 3, t: '00:00:00', u: '00:00:00.000000', n: null, a: '[]' },
    ]);
    await engine.execute('CREATE TABLE scalar_times (id UInt8,t Time,u Time64(9)) ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO scalar_times VALUES (1,'-12:34:56','12:34:56.123456789')");
    const scalar = await engine.execute('SELECT toString(t) AS t,toString(u) AS u FROM scalar_times');
    assert.deepEqual(scalar.rows, [{ t: '-12:34:56', u: '12:34:56.123456789' }]);
  });
});

test('Temporal aggregate states preserve values and merge', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT toString(avg(toDate(number))) AS d,toTypeName(avg(toDateTime64(number,3))) AS t,' +
      'toString(finalizeAggregation(avgState(toTime64(1.234,3)))) AS a,' +
      'toString(finalizeAggregation(minState(toTime64(-1,3)))) AS m FROM numbers(3)',
    );
    assert.deepEqual(result.rows, [{ d: '1970-01-02', t: 'DateTime64(3)', a: '00:00:01.234', m: '-00:00:01.000' }]);
  });
});

test('Time Native and RowBinary values round trip', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(wireSql, { nativeOutput: true });
    assert.deepEqual((await decodeNativeBlocks(encodeNativeBlock(result), 0))[0].rows, result.rows);
    assert.deepEqual(decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result), result.rows);
  });
});

test('Time expressions and wire formats match ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const expected = JSON.parse(reference(scalarSql + ' FORMAT JSONEachRow').toString());
    assert.deepEqual((await engine.execute(scalarSql)).rows[0], expected);
    const result = await engine.execute(wireSql, { nativeOutput: true });
    const native = reference(wireSql + ' FORMAT Native');
    const rowBinary = reference(wireSql + ' FORMAT RowBinary');
    assert.deepEqual(encodeNativeBlock(result), native);
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), rowBinary);
    assert.deepEqual((await decodeNativeBlocks(native, 0))[0].rows, result.rows);
    assert.deepEqual(decodeRowBinary(rowBinary, 'RowBinary', result), result.rows);
  });
});

test('Temporal aggregate states match ClickHouse bytes', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT avgState(toTime(number)) AS a,avgState(toTime64(number,6)) AS b,' +
      'minState(toTime64(number,3)) AS c,groupArrayState(toTime(number)) AS d,' +
      'groupArrayState(toTime64(number,3)) AS e FROM numbers(3)';
    const result = await engine.execute(sql, { nativeOutput: true });
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference(sql + ' FORMAT RowBinary'));
    assert.deepEqual(encodeNativeBlock(result), reference(sql + ' FORMAT Native'));
  });
});

test('Time values in Dynamic match the Native format', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT if(number=0,CAST(toTime(number) AS Dynamic),' +
      'CAST(toTime64(number,3) AS Dynamic)) AS d FROM numbers(3)';
    const result = await engine.execute(sql, { nativeOutput: true });
    const native = reference(sql + ' FORMAT Native');
    assert.deepEqual(encodeNativeBlock(result), native);
    assert.deepEqual((await decodeNativeBlocks(native, 0))[0].rows, result.rows);
  });
});
