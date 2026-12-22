import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { formatResult } from '../dist/protocol/text-formats.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-arithmetic-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(async (sql) => Buffer.from(formatResult(await engine.execute(sql), 'JSONCompactEachRow', 0).body).toString());
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

const expressions = [
  'intDiv(true,3)', 'intDivOrZero(false,false)', 'intDiv(true,toInt8(-1))',
  "intDiv(toDecimal32('3.25',2),toDecimal32('1.25',2))",
  "intDiv(toUInt8(3),toDecimal32('1.25',2))",
  "intDivOrZero(toDecimal64('-2.50',2),toFloat32(1.25))",
  'modulo(toFloat64(-2.5),toFloat32(1.25))',
  "modulo(toFloat64('inf'),2)", "modulo(2,toFloat64('inf'))",
  'positiveModulo(-7,3)', 'positiveModulo(7,-3)', 'pmod(-7,-3)', 'pmodOrNull(1,0)',
  'positiveModuloOrNull(toInt8(-128),toInt16(-1))', 'positiveModulo(NULL,2)',
  'positiveModulo(toInt8(-128),toUInt8(255))', 'positiveModulo(toInt128(-7),toUInt256(3))',
  'positiveModulo(CAST(-7 AS Nullable(Int8)),toUInt16(3))',
  'positiveModulo(toLowCardinality(toInt8(-7)),toUInt8(3))',
  'positiveModulo(toFloat32(-7),toFloat32(3))', 'positiveModuloOrNull(toFloat64(-7),0)',
  "positiveModulo(toFloat64('inf'),2)", "positiveModulo(toFloat64(7),toFloat64('inf'))",
  "positiveModulo(toDecimal32('1.2',1),toFloat32(0.5))",
  "positiveModulo(toDecimal32('-7.5',1),toInt8(2))", "positiveModulo(toInt8(-7),toDecimal32('2.5',1))",
  "modulo(toDecimal32('7.5',1),toDecimal32('3',0))", "modulo(toDecimal32('7.5',1),toDecimal32('2',0))",
  "modulo(toDecimal32('7.5',1),toDecimal32('3.0',1))", "modulo(toInt64(-1),toDecimal32('2.5',1))",
  "divideDecimal(toDecimal32('1.2',1),toDecimal32('0.03',2))",
  "multiplyDecimal(toDecimal32('1.2',1),toDecimal32('0.03',2))",
  "divideDecimal(toDecimal32('1.23',2),toDecimal32('2.5',1))",
  "multiplyDecimal(toDecimal32('-1.23',2),toDecimal32('2.5',1))",
  "divideDecimal(toDecimal32('9.99',2),toDecimal32('3',0),1)",
  "multiplyDecimal(toDecimal32('9.99',2),toDecimal32('3',0),1)",
  "divideDecimal(CAST(NULL AS Nullable(Decimal(9,2))),toDecimal32('2',0))",
  "multiplyDecimal(NULL,toDecimal32('2',0))",
  "divideDecimal(toDecimal32('1.2',1),toDecimal32('0.3',1),NULL)",
  "divideDecimal(toDecimal32('1.2',1),toDecimal32('0.3',1),CAST(NULL AS Nullable(UInt8)))",
  "multiplyDecimal(toDecimal32('1.2',1),toDecimal32('0.3',1),CAST(2 AS Nullable(UInt8)))",
  "multiplyDecimal(toDecimal32('1.2',1),toDecimal32('0.3',1),toLowCardinality(toUInt8(2)))",
  'isNotDistinctFrom(NULL,NULL)', 'isDistinctFrom(NULL,1)', 'isNotDistinctFrom(1,NULL)',
  "isNotDistinctFrom(toDecimal32('1.2',1),toDecimal64('1.20',2))",
  "isNotDistinctFrom(toFloat64('nan'),toFloat64('nan'))",
  "isNotDistinctFrom([toFloat64('nan')],[toFloat64('nan')])",
  "isNotDistinctFrom(tuple(toFloat64('nan')),tuple(toFloat64('nan')))",
  'isNotDistinctFrom([NULL],[NULL])', 'isNotDistinctFrom(tuple(NULL),tuple(NULL))',
  "isNotDistinctFrom([toDecimal32('1.2',1)],[toDecimal32('1.20',2)])",
  'isNotDistinctFrom(NULL,[1])', 'isNotDistinctFrom([1],NULL)',
  'isNotDistinctFrom([toUInt64(1)],[toInt64(1)])', 'isNotDistinctFrom([toFloat64(1)],[toUInt64(1)])',
  'isNotDistinctFrom(toLowCardinality(toInt8(1)),toInt8(1))',
  "isNotDistinctFrom(map('a',1),map('a',1))", "isDistinctFrom([1,2],[2,1])",
  "isNotDistinctFrom(map('a',toDecimal32('1.2',1)),map('a',toDecimal64('1.20',2)))",
  "isNotDistinctFrom(map('a',1,'b',2),map('b',2,'a',1))",
  "isNotDistinctFrom(concat('a',unhex('00')),toFixedString('a',3))",
  "isNotDistinctFrom([concat('a',unhex('00'))],[toFixedString('a',3)])",
  "isNotDistinctFrom(['a'],[toFixedString('a',3)])",
  "isNotDistinctFrom(tuple(concat('a',unhex('00'))),tuple(toFixedString('a',3)))",
  "isNotDistinctFrom([tuple(concat('a',unhex('00')))],[tuple(toFixedString('a',3))])",
  "isNotDistinctFrom([tuple(toFloat64('nan'))],[tuple(toFloat64('nan'))])",
  "isNotDistinctFrom(map(concat('a',unhex('00')),1),map(toFixedString('a',3),1))",
  "isNotDistinctFrom(map('a',1),map(toFixedString('a',3),1))",
  "[concat('a',unhex('00'))]=[toFixedString('a',3)]",
  "[concat('a',unhex('00'))]>[toFixedString('a',3)]", "['a']=[toFixedString('a',3)]",
  'NULL IS NOT DISTINCT FROM NULL', 'NULL IS DISTINCT FROM [1]',
  '1 + 2 IS DISTINCT FROM 3', '1 IS NOT DISTINCT FROM 1 AND 0',
  "toFloat64('nan') IS NOT DISTINCT FROM toFloat64('nan')",
  'NULL IS TRUE', 'NULL IS NOT FALSE', 'NULL IS UNKNOWN', '1 IS NOT UNKNOWN',
  '2 IS TRUE', '0 IS FALSE', '1 IS NOT FALSE', 'false IS FALSE',
  "toDecimal32('1.0',1) IS TRUE", 'toLowCardinality(toUInt8(1)) IS TRUE',
  "toFloat64('nan') IS NOT TRUE", '[1] IS UNKNOWN',
];

test('numeric arithmetic and null-safe comparisons handle edge values', async () => {
  await withEngine(async (execute) => {
    assert.equal(await execute('SELECT pmod(-7,3),pmodOrNull(1,0),isNotDistinctFrom(NULL,NULL),isDistinctFrom(NULL,1)'),
      '[2, null, 1, 1]\n');
    assert.equal(await execute('SELECT NULL IS NOT DISTINCT FROM NULL,1+2 IS DISTINCT FROM 3,1 IS NOT NULL'),
      '[1, 0, 1]\n');
    assert.equal(await execute('SELECT NULL IS TRUE, NULL IS NOT FALSE, 2 IS TRUE, 0 IS FALSE, NULL IS UNKNOWN'),
      '[0, 1, 0, 1, 1]\n');
    assert.equal(await execute("SELECT divideDecimal(toDecimal32('1.23',2),toDecimal32('2.5',1))," +
      "multiplyDecimal(toDecimal32('-1.23',2),toDecimal32('2.5',1)),modulo(toDecimal32('7.5',1),2)"),
      '[0.49, -3.07, 0.1]\n');
    for (const sql of ["SELECT positiveModulo(1,0)", 'SELECT modulo(toInt8(-128),toInt16(-1))',
      "SELECT positiveModuloOrNull(toDecimal32('1',0),2)", 'SELECT divideDecimal(1,3)',
      "SELECT divideDecimal(toDecimal32('1',0),toDecimal32('0',0))",
      "SELECT multiplyDecimal(toDecimal32('1',0),toDecimal32('2',0),77)",
      "SELECT isNotDistinctFrom('1',1)", "SELECT '1' IS TRUE", 'SELECT [1] IS FALSE']) {
      await assert.rejects(() => execute(sql), undefined, sql);
    }
  });
});

test('numeric arithmetic and null-safe comparisons agree with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (execute) => {
    for (const expression of expressions) {
      const sql = 'SELECT toTypeName(' + expression + '),isNull(' + expression + '),' + expression;
      const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONCompactEachRow'], {
        timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, expression + ': ' + reference.stderr.toString());
      assert.equal(await execute(sql), reference.stdout.toString(), expression);
    }
  });
});

test('null-safe comparisons match nullable join keys', async () => {
  await withEngine(async (execute) => {
    const source = '(SELECT toUInt8(number) AS id,if(number=0,CAST(NULL AS Nullable(UInt8)),toUInt8(1)) AS k FROM numbers(2))';
    const query = (operator) => `SELECT l.id AS lid,r.id AS rid FROM ${source} l INNER JOIN ${source} r ` +
      `ON l.k ${operator} r.k ORDER BY lid,rid`;
    for (const [operator, expected] of [
      ['IS NOT DISTINCT FROM', '[0, 0]\n[1, 1]\n'],
      ['IS DISTINCT FROM', '[0, 1]\n[1, 0]\n'],
    ]) {
      const sql = query(operator);
      assert.equal(await execute(sql), expected);
      if (binary) {
        const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONCompactEachRow'], {
          timeout: 30_000,
        });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr.toString());
        assert.equal(await execute(sql), reference.stdout.toString());
      }
    }
  });
});

test('null-safe and ordinary join keys work together', async () => {
  await withEngine(async (execute) => {
    const source = (width) => `(SELECT toUInt8(number) AS id,` +
      `if(number%3=0,CAST(NULL AS Nullable(${width})),to${width}(number%2)) AS k,` +
      `if(number%4=0,CAST(NULL AS Nullable(UInt8)),toUInt8(number%2)) AS j FROM numbers(6))`;
    const left = source('UInt8');
    const right = source('UInt16');
    const key = (id) => id % 3 === 0 ? null : id % 2;
    const other = (id) => id % 4 === 0 ? null : id % 2;
    const expected = [];
    for (let l = 0; l < 6; l++) for (let r = 0; r < 6; r++) {
      if (key(l) === key(r) && other(l) !== null && other(l) === other(r)) expected.push(`[${l}, ${r}]\n`);
    }
    for (const condition of ['l.k IS NOT DISTINCT FROM r.k AND l.j=r.j',
      'r.k IS NOT DISTINCT FROM l.k AND r.j=l.j']) {
      const sql = `SELECT l.id AS lid,r.id AS rid FROM ${left} l INNER JOIN ${right} r ON ${condition} ORDER BY lid,rid`;
      assert.equal(await execute(sql), expected.join(''));
      if (binary) {
        const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONCompactEachRow'], {
          timeout: 30_000,
        });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr.toString());
        assert.equal(await execute(sql), reference.stdout.toString());
      }
    }
  });
});

test('null-safe joins compare fixed strings with zero padding', async () => {
  await withEngine(async (execute) => {
    const wrappers = [(value) => value, (value) => `[${value}]`, (value) => `tuple(${value})`];
    for (const wrap of wrappers) {
      for (const [value, expected] of [["'a'", '[1, 2]\n'], ["concat('a',unhex('00'))", '']]) {
        const left = `(SELECT toUInt8(1) AS id,${wrap(value)} AS k)`;
        const right = `(SELECT toUInt8(2) AS id,${wrap("toFixedString('a',3)")} AS k)`;
        for (const condition of ['l.k=r.k', 'l.k IS NOT DISTINCT FROM r.k', 'isNotDistinctFrom(r.k,l.k)']) {
          const sql = `SELECT l.id,r.id FROM ${left} l INNER JOIN ${right} r ON ${condition}`;
          assert.equal(await execute(sql), expected, sql);
          if (binary) {
            const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONCompactEachRow'], {
              timeout: 30_000,
            });
            assert.ifError(reference.error);
            assert.equal(reference.status, 0, reference.stderr.toString());
            assert.equal(await execute(sql), reference.stdout.toString(), sql);
          }
        }
      }
    }
  });
});
