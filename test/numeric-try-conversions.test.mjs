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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-numeric-convert-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run((sql) => engine.execute(sql));
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

async function output(execute, sql) {
  return Buffer.from(formatResult(await execute(sql), 'JSONCompactEachRow', 0).body).toString();
}

const expressions = [
  "toInt8OrNull('127')", "toInt8OrNull('128')", "toInt8OrNull('-128')", "toInt8OrNull('-129')",
  "toUInt8OrNull('-0')", "toUInt8OrNull('+255')", "toUInt8OrNull('256')", "toInt32OrZero('invalid')",
  "toInt8OrNull('1.0')", "toInt8OrNull(' 1')", "toInt8OrNull('1 ') ", "toInt8OrNull('12abc')",
  "toInt64OrNull('-9223372036854775808')", "toUInt64OrNull('18446744073709551616')",
  "toInt128OrNull('170141183460469231731687303715884105728')", "toUInt256OrNull('-1')",
  "toInt8OrNull(toFixedString('12',4))", "toInt8OrNull(CAST(NULL AS Nullable(String)))",
  "toInt8OrZero(CAST(NULL AS Nullable(String)))", 'toInt8OrNull(NULL)', 'toInt8OrDefault(NULL)',
  "toInt8OrDefault('bad',toInt8(7))", "toInt8OrDefault(CAST(NULL AS Nullable(String)),toInt8(7))",
  "toInt8OrDefault(256,toInt8(7))", "toInt8OrDefault(1.9,toInt8(7))",
  "toInt8OrDefault(toDecimal32('127.9',1),toInt8(7))",
  "toInt8OrDefault(toLowCardinality('bad'),toInt8(7))", "toInt8OrDefault('12',toLowCardinality(toInt8(7)))",
  "toInt8OrNull(toLowCardinality(CAST(NULL AS Nullable(String))))",
  "toFloat32OrNull('1.5')", "toFloat64OrNull('.5')", "toFloat64OrZero('bad')",
  "toFloat32OrDefault(0.1,toFloat32(7))", "toFloat64OrDefault(toUInt64(9007199254740993),toFloat64(7))",
  "isNull(toFloat64OrNull('nan'))", "isNaN(toFloat64OrNull('nan'))", "isInfinite(toFloat64OrNull('inf'))",
  "toDecimal32OrNull('1.234',2)", "toDecimal64OrNull('1.2e-2',3)", "toDecimal32OrNull('.5',2)",
  "toDecimal32OrNull('2000000000',0)", "toDecimal32OrZero('bad',2)",
  "toDecimal32OrNull('1.2.3',2)", "toDecimal32OrNull('+',2)", "toDecimal32OrNull('.',2)",
  "toDecimal32OrNull('e2',2)", "toDecimal32OrNull('0',9)", "toDecimal32OrNull('0e7',2)",
  "toDecimal32OrNull('0e8',2)", "toDecimal32OrNull('1234567890e-10',2)",
  "toDecimal32OrNull('1e-100000',2)", "toDecimal32OrNull('1e-2147483649',2)",
  "toDecimal32('1.2.3',2)", "toDecimal32('0',9)",
  "toDecimal32OrDefault('bad',2,toDecimal32(7,2))", "toDecimal32OrDefault(1.15,2,toDecimal32(7,2))",
  "toDecimal32OrDefault(CAST(NULL AS Nullable(String)),2)", "toDecimal32OrNull(toLowCardinality('1.2'),2)",
];

test('numeric conversion fallbacks preserve types and reject invalid signatures', async () => {
  await withEngine(async (execute) => {
    assert.equal(await output(execute, "SELECT toInt8OrNull('128'),toUInt8OrZero('-1'),toInt8OrDefault('bad',toInt8(7))," +
      "toDecimal32OrNull('1.234',2),toTypeName(toInt32OrNull('bad'))"), '[null, 0, 7, 1.23, "Nullable(Int32)"]\n');
    await assert.rejects(() => execute('SELECT toInt8OrNull(12)'), /should take String argument/);
    await assert.rejects(() => execute("SELECT toInt8OrDefault('bad',7)"), /Default value type/);
    await assert.rejects(() => execute("SELECT toDecimal32OrNull('1',10)"), /Invalid scale/);
    await assert.rejects(() => execute("SELECT toInt8OrZero('1',2)"), /argument count/);
    assert.equal(await output(execute, "SELECT toInt16OrZero(s) FROM format('TSKV','s String','s=12\\ns=bad\\n')"),
      '[12]\n[0]\n');
  });
});

test('numeric conversion variants agree with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (execute) => {
    for (const expression of expressions) {
      const sql = 'SELECT toTypeName(' + expression + '),isNull(' + expression + '),' + expression;
      const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT JSONCompactEachRow'], {
        timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, expression + ': ' + reference.stderr.toString());
      assert.equal(await output(execute, sql), reference.stdout.toString(), expression);
    }
  });
});
