import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-window-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const source = '(SELECT number,if(number IN (0,2,4),CAST(NULL AS Nullable(Int64)),toInt64(number)) AS x ' +
  'FROM numbers(5))';
const ordered = 'ORDER BY number';
const bounded = ordered + ' ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING';
const full = ordered + ' ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING';

function query(expressions) {
  return 'SELECT toString(number) AS n,' + expressions.map(([name, expression, frame]) =>
    "ifNull(toString(" + expression + ' OVER (' + frame + ")),'NULL') AS " + name,
  ).join(',') + ' FROM ' + source + ' ORDER BY number';
}

const expressions = [
  ['first', 'first_value(x)', ordered],
  ['firstRespect', 'first_value(x) RESPECT NULLS', ordered],
  ['last', 'last_value(x) IGNORE NULLS', ordered],
  ['lastRespect', 'last_value(x) RESPECT NULLS', ordered],
  ['nth1', 'nth_value(x,1)', full],
  ['nth2', 'nth_value(x,2) IGNORE NULLS', full],
  ['nth3', 'nth_value(x,3)', bounded],
  ['nth4', 'nth_value(x,4)', full],
  ['lag', 'lag(x) IGNORE NULLS', ordered],
  ['lead', 'lead(x)', ordered],
  ['lagFrame', 'lagInFrame(x) IGNORE NULLS', bounded],
  ['leadFrame', 'leadInFrame(x)', ordered],
];

test('window navigation preserves row positions and NULL values', async () => {
  await withEngine(async (engine) => {
    const rows = (await engine.execute(query(expressions))).rows;
    const values = (name) => rows.map((row) => row[name]);
    assert.deepEqual(values('first'), ['NULL', '1', '1', '1', '1']);
    assert.deepEqual(values('firstRespect'), Array(5).fill('NULL'));
    assert.deepEqual(values('last'), ['NULL', '1', '1', '3', '3']);
    assert.deepEqual(values('lastRespect'), ['NULL', '1', 'NULL', '3', 'NULL']);
    assert.deepEqual(values('nth1'), Array(5).fill('NULL'));
    assert.deepEqual(values('nth2'), Array(5).fill('1'));
    assert.deepEqual(values('nth3'), ['NULL', 'NULL', '3', 'NULL', 'NULL']);
    assert.deepEqual(values('nth4'), Array(5).fill('3'));
    assert.deepEqual(values('lag'), ['NULL', 'NULL', '1', 'NULL', '3']);
    assert.deepEqual(values('lead'), ['1', 'NULL', '3', 'NULL', 'NULL']);
    assert.deepEqual(values('lagFrame'), values('lag'));
    assert.deepEqual(values('leadFrame'), Array(5).fill('NULL'));
  });
});

test('navigation offsets and explicit frames follow ClickHouse restrictions', async () => {
  await withEngine(async (engine) => {
    const invalid = [
      'lag(number) OVER (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)',
      'nth_value(number,0) OVER (ORDER BY number)',
      'nth_value(number,1.0) OVER (ORDER BY number)',
      'nth_value(number,toNullable(1)) OVER (ORDER BY number)',
      'lag(number,-1) OVER (ORDER BY number)',
      'lag(number,toUInt64(18446744073709551615)) OVER (ORDER BY number)',
      'nth_value(number,1) RESPECT NULLS OVER (ORDER BY number)',
      'ntile(number+1) OVER (ORDER BY number)',
      'ntile(toInt64(2)) OVER (ORDER BY number)',
      'ntile(2) OVER (ORDER BY number ROWS UNBOUNDED PRECEDING)',
      'ntile(2) OVER ()',
    ];
    for (const expression of invalid) {
      await assert.rejects(engine.execute('SELECT ' + expression + ' FROM numbers(3)'), expression);
    }
    await assert.rejects(engine.execute(
      'SELECT lead(number) OVER w FROM numbers(3) WINDOW w AS (ORDER BY number ROWS UNBOUNDED PRECEDING)',
    ));
    const valid = await engine.execute('SELECT number,lag(number,0) OVER (ORDER BY number) AS same,' +
      'nth_value(number,number+1) OVER (ORDER BY number) AS nth,' +
      'ntile(toUInt64(9223372036854775807)) OVER (ORDER BY number) AS bucket ' +
      'FROM numbers(3) ORDER BY number');
    assert.deepEqual(valid.rows, [
      { number: 0n, same: 0n, nth: 0n, bucket: 1n },
      { number: 1n, same: 1n, nth: 1n, bucket: 2n },
      { number: 2n, same: 2n, nth: 2n, bucket: 3n },
    ]);
  });
});

const edgeFrames = 'SELECT toString(number) AS n,' +
  'toString(count() OVER (ORDER BY number ROWS BETWEEN 2 FOLLOWING AND 3 FOLLOWING)) AS c,' +
  'toString(sum(number) OVER (ORDER BY number ROWS BETWEEN 2 FOLLOWING AND 3 FOLLOWING)) AS s,' +
  'toString(nth_value(number,1) OVER (ORDER BY number ROWS BETWEEN 2 FOLLOWING AND 3 FOLLOWING)) AS v,' +
  'toString(count() OVER (ORDER BY intDiv(number,2) GROUPS BETWEEN 2 PRECEDING AND 1 PRECEDING)) AS g ' +
  'FROM numbers(6) ORDER BY number';

test('frames beyond partition boundaries are empty', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(edgeFrames)).rows, [
      { n: '0', c: '2', s: '5', v: '2', g: '0' },
      { n: '1', c: '2', s: '7', v: '3', g: '0' },
      { n: '2', c: '2', s: '9', v: '4', g: '2' },
      { n: '3', c: '1', s: '5', v: '5', g: '2' },
      { n: '4', c: '0', s: '0', v: '0', g: '4' },
      { n: '5', c: '0', s: '0', v: '0', g: '4' },
    ]);
  });
});

function nullableRangeQuery() {
  const frames = [
    'BETWEEN 1 PRECEDING AND 1 FOLLOWING', 'BETWEEN 1 PRECEDING AND CURRENT ROW',
    'BETWEEN CURRENT ROW AND 1 FOLLOWING', 'BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING',
    'BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING', 'BETWEEN 0 PRECEDING AND 0 FOLLOWING',
  ];
  const windows = ['ASC NULLS FIRST', 'ASC NULLS LAST', 'DESC NULLS FIRST', 'DESC NULLS LAST']
    .flatMap((order) => frames.map((frame) => 'ORDER BY x ' + order + ' RANGE ' + frame));
  return 'SELECT toString(number) AS n,' + windows.map((window, index) =>
    'toString(count() OVER (' + window + ')) AS c' + index,
  ).join(',') + ' FROM (SELECT number,if(number%3=0,CAST(NULL AS Nullable(Int64)),' +
    'toInt64(number%4)) AS x FROM numbers(8)) ORDER BY number';
}

test('RANGE frames include the peers of NULL order values', async () => {
  await withEngine(async (engine) => {
    const rows = (await engine.execute(nullableRangeQuery())).rows;
    assert.deepEqual(rows.map((row) => row.c0), ['3', '4', '4', '3', '3', '4', '3', '2']);
    assert.deepEqual(rows.map((row) => row.c5), ['3', '2', '1', '3', '1', '2', '3', '1']);
  });
});

const constantFrames = 'WITH 2 AS k SELECT toString(number) AS n,' +
  'toString(count() OVER w) AS groupsCount,' +
  'toString(count() OVER (ORDER BY number ROWS BETWEEN 1+1 PRECEDING AND CURRENT ROW)) AS rowsCount,' +
  'toString(count() OVER (ORDER BY number RANGE BETWEEN {offset:UInt32} PRECEDING AND CURRENT ROW)) AS rangeCount ' +
  'FROM numbers(5) WINDOW w AS (ORDER BY number GROUPS BETWEEN k PRECEDING AND CURRENT ROW) ORDER BY number';

test('window frame offsets accept constant expressions, aliases, and typed parameters', async () => {
  await withEngine(async (engine) => {
    const rows = (await engine.execute(constantFrames, { queryParameters: { offset: '2' } })).rows;
    assert.deepEqual(rows.map((row) => row.groupsCount), ['1', '2', '3', '3', '3']);
    assert.deepEqual(rows.map((row) => row.rowsCount), rows.map((row) => row.groupsCount));
    assert.deepEqual(rows.map((row) => row.rangeCount), rows.map((row) => row.groupsCount));
    const alias = 'SELECT 2 AS k,toString(count() OVER (ORDER BY number ROWS k PRECEDING)) AS c ' +
      'FROM numbers(4) ORDER BY number';
    assert.deepEqual((await engine.execute(alias)).rows.map((row) => row.c), ['1', '2', '3', '3']);
    for (const bound of [
      'number PRECEDING', '1.0 PRECEDING', '-1 PRECEDING', 'toUInt128(2) PRECEDING',
      '2147483647 PRECEDING', 'BETWEEN CURRENT ROW AND 0 PRECEDING',
      'BETWEEN 0 FOLLOWING AND CURRENT ROW', 'BETWEEN 1 PRECEDING AND 2 PRECEDING',
      'BETWEEN 2 FOLLOWING AND 1 FOLLOWING',
    ]) {
      await assert.rejects(engine.execute('SELECT count() OVER (ORDER BY number ROWS ' + bound + ') FROM numbers(3)'), bound);
    }
  });
});

test('constant window frame offsets agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '2', '--param_offset=2', '--query', constantFrames + ' FORMAT JSONEachRow',
    ], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual((await engine.execute(constantFrames, { queryParameters: { offset: '2' } })).rows, expected);
  });
});

const typedRanges = 'SELECT toString(number) AS n,' +
  'toString(count() OVER (ORDER BY CAST(number%3 AS Bool) RANGE BETWEEN 1 PRECEDING AND CURRENT ROW)) AS b,' +
  "toString(count() OVER (ORDER BY CAST(if(number%3=0,'low',if(number%3=1,'zero','one')) " +
  "AS Enum8('low'=-2,'zero'=0,'one'=1)) RANGE BETWEEN 1 PRECEDING AND CURRENT ROW)) AS e " +
  'FROM numbers(5) ORDER BY number';

const wideRange = 'SELECT toString(number) AS n,' +
  'toString(count() OVER (ORDER BY k RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING)) AS c,' +
  'toString(rank() OVER (ORDER BY k)) AS r ' +
  "FROM (SELECT number,CAST(if(number=0,'18446744073709551614'," +
  "if(number=1,'18446744073709551615','18446744073709551613')) AS UInt64) AS k FROM numbers(3)) " +
  'ORDER BY number';

const floatRange = 'SELECT toString(number) AS n,' +
  'toString(rank() OVER (ORDER BY k ASC NULLS FIRST)) AS r,' +
  'toString(count() OVER (ORDER BY k ASC NULLS FIRST RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING)) AS c,' +
  'toString(count() OVER (ORDER BY k DESC NULLS LAST RANGE BETWEEN 1 FOLLOWING AND 1 FOLLOWING)) AS d ' +
  "FROM (SELECT number,if(number=8,CAST(NULL AS Nullable(Float32)),CAST(multiIf(number=0,'nan'," +
  "number=1,'inf',number=2,'-inf',number=3,'16777216',number=4,'16777218'," +
  "number=5,'16777220',number=6,'nan','16777216') AS Float32)) AS k FROM numbers(9)) ORDER BY number";

const groupedRange = 'SELECT toString(number%2) AS k,toString(sum(number)) AS total,' +
  'toString(count() OVER (ORDER BY sum(number) RANGE BETWEEN 3 PRECEDING AND CURRENT ROW)) AS c ' +
  'FROM numbers(6) GROUP BY number%2 ORDER BY number%2';

test('RANGE uses the order key type and preserves wide integer and floating point values', async () => {
  await withEngine(async (engine) => {
    const typed = (await engine.execute(typedRanges)).rows;
    assert.deepEqual(typed.map((row) => row.b), ['2', '5', '5', '2', '5']);
    assert.deepEqual(typed.map((row) => row.e), ['2', '2', '3', '2', '2']);
    assert.deepEqual((await engine.execute(wideRange)).rows, [
      { n: '0', c: '3', r: '2' }, { n: '1', c: '2', r: '3' }, { n: '2', c: '2', r: '1' },
    ]);
    const floats = (await engine.execute(floatRange)).rows;
    assert.deepEqual(floats.map((row) => row.r), ['2', '9', '4', '5', '7', '8', '2', '5', '1']);
    assert.deepEqual((await engine.execute(groupedRange)).rows, [
      { k: '0', total: '6', c: '1' }, { k: '1', total: '9', c: '2' },
    ]);
    for (const bound of [
      'CAST(number AS Int8) RANGE 128 PRECEDING',
      'CAST(number AS UInt8) RANGE 256 PRECEDING',
      'CAST(number AS Date) RANGE 65536 PRECEDING',
      'CAST(number AS Date32) RANGE 2932897 PRECEDING',
      'CAST(number AS UInt128) RANGE 1 PRECEDING',
      'CAST(number AS Int256) RANGE 1 PRECEDING',
      'CAST(number AS Decimal(8,2)) RANGE 1 PRECEDING',
      "CAST('a' AS Enum8('a'=0,'b'=1)) RANGE 2 PRECEDING",
    ]) {
      await assert.rejects(engine.execute('SELECT count() OVER (ORDER BY ' + bound + ') FROM numbers(3)'), bound);
    }
    await assert.rejects(engine.execute(
      'SELECT count() OVER (ORDER BY CAST(number AS UInt128) RANGE 1 PRECEDING) FROM numbers(0) GROUP BY number',
    ));
    await assert.rejects(engine.execute(
      'SELECT count() OVER (ORDER BY CAST(number AS Int8) RANGE 128 PRECEDING) FROM numbers(0) GROUP BY number',
    ));
  });
});

test('window navigation agrees with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    for (const sql of [query(expressions), edgeFrames, nullableRangeQuery(), typedRanges, wideRange, floatRange, groupedRange]) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow',
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual((await engine.execute(sql)).rows, expected);
    }
  });
});
