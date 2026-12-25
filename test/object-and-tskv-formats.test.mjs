import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { formatResult } from '../dist/protocol/text-formats.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
const keySetting = 'format_json_object_each_row_column_for_object_name';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-object-formats-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run((sql, options) => engine.execute(sql, options));
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

async function output(execute, sql, format) {
  return Buffer.from(formatResult(await execute(sql), format, 0).body).toString();
}

test('JSONObjectEachRow maps outer keys and preserves repeated keys', async () => {
  await withEngine(async (execute) => {
    await execute('CREATE TABLE t (k String, a UInt8, b String) ENGINE=Memory');
    await execute('INSERT INTO t SETTINGS ' + keySetting + "='k' FORMAT JSONObjectEachRow", {
      inputData: '{"foo":{"a":1,"b":"x"},"foo":{"a":2},"bar":{}}',
    });
    assert.equal(await output(execute, 'SELECT * FROM t SETTINGS ' + keySetting + "='k'", 'JSONObjectEachRow'),
      '{\n\t"foo": {"a":1,"b":"x"},\n\t"foo": {"a":2,"b":""},\n\t"bar": {"a":0,"b":""}\n}\n');
    assert.equal(await output(execute, 'SELECT * FROM t WHERE 0', 'JSONObjectEachRow'), '{\n\n}\n');
    await assert.rejects(() => execute('INSERT INTO t SETTINGS ' + keySetting + "='k' FORMAT JSONObjectEachRow",
      { inputData: '{"foo":{"k":"inner"}}' }), /Duplicate field found while parsing JSONEachRow format: k/);
    await assert.rejects(() => execute('INSERT INTO t FORMAT JSONObjectEachRow', { inputData: '{"foo":[1]}' }), /expected '\{' before: '\[1\]\}'/);
    await assert.rejects(() => output(execute, 'SELECT * FROM t SETTINGS ' + keySetting + "='a'", 'JSONObjectEachRow'), /String type/);
    await assert.rejects(() => output(execute, 'SELECT * FROM t SETTINGS ' + keySetting + "='missing'", 'JSONObjectEachRow'), /Column name 'missing' from setting format_json_object_each_row_column_for_object_name doesn't exists in header/);
    const data = '{"foo":{"a":1,"b":"x"}}';
    const sessionSettings = new Map();
    await execute('SET ' + keySetting + "='k'", { sessionSettings });
    const schema = await execute('DESCRIBE format(\'JSONObjectEachRow\',\'auto\',' + quote(data) + ')', { sessionSettings });
    assert.deepEqual(schema.rows.map(({ name, type }) => [name, type]),
      [['k', 'String'], ['a', 'Nullable(Int64)'], ['b', 'Nullable(String)']]);
  });
});

test('TSKV maps escaped names and values and fills defaults', async () => {
  await withEngine(async (execute) => {
    await execute('CREATE TABLE t (a UInt8, s String, n Nullable(UInt8)) ENGINE=Memory');
    await execute('INSERT INTO t FORMAT TSKV', {
      inputData: 'tskv\ta=1\ts=hello\\tworld\tn=3\n' +
        'a=2\ts=hello\\q\\=x\tn=\\N\n\n',
    });
    assert.equal(await output(execute, 'SELECT * FROM t', 'TSKV'),
      'a=1\ts=hello\\tworld\tn=3\na=2\ts=hello\\\\q=x\tn=\\N\na=0\ts=\tn=\\N\n');
    assert.equal(await output(execute, 'SELECT * FROM format(\'TSKV\',\'`a=b` UInt8\',' + quote('a\\=b=1\n') + ')', 'JSONCompactEachRow'),
      '[1]\n');
    await assert.rejects(() => execute('INSERT INTO t FORMAT TSKV', { inputData: 's=x\ts=y\n' }), /Duplicate field found while parsing TSKV format: s/);
    await assert.rejects(() => execute('INSERT INTO t FORMAT TSKV', { inputData: 's=x\tbad\n' }), /Found field without value while parsing TSKV format: bad/);
    await assert.rejects(() => execute('INSERT INTO t SETTINGS input_format_skip_unknown_fields=0 FORMAT TSKV',
      { inputData: 'extra=1\n' }), /Unknown field found while parsing TSKV format: extra/);
    const schema = await execute('DESCRIBE format(\'TSKV\',\'auto\',' + quote('a=1\tb=x\na=2\tb=y\n') + ')');
    assert.deepEqual(schema.rows.map(({ name, type }) => [name, type]), [['a', 'Nullable(Int64)'], ['b', 'Nullable(String)']]);
  });
});

test('object and key-value output agrees with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (execute) => {
    const queries = [
      'SELECT number AS id, concat(\'v\',toString(number)) AS s FROM numbers(3)',
      "SELECT 'x' AS k, [1,2] AS a, CAST(NULL AS Nullable(String)) AS n SETTINGS " + keySetting + "='k'",
      "SELECT toFixedString('abc',5) AS k, 1 AS n SETTINGS " + keySetting + "='k'",
      "SELECT unhex('610062') AS k, 1 AS n SETTINGS " + keySetting + "='k'",
      "SELECT 1 AS `a=b`, 'v=x' AS `x=y`, [1,2] AS a, CAST(NULL AS Nullable(String)) AS n",
      'SELECT number AS n FROM numbers(0)',
    ];
    for (const sql of queries) for (const format of ['JSONObjectEachRow', 'TSKV']) {
      const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT ' + format], { timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.equal(await output(execute, sql, format), reference.stdout.toString(), sql + ' ' + format);
    }
  });
});

test('object and key-value input agrees with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (execute) => {
    await execute('CREATE TABLE t (k String, a UInt8, b String) ENGINE=Memory');
    const cases = [
      ['JSONObjectEachRow', '{"foo":{"a":1,"b":"x"},"foo":{"a":2},"bar":{}}', true],
      ['JSONObjectEachRow', '{"foo":{"k":"inner","a":1},"bar":{"a":2}}', false],
      ['TSKV', 'tskv\tk=foo\ta=1\tb=x\nk=bar\ta=2\tb=hello\\q\\=x\n\n', false],
    ];
    for (const [format, input, useKey] of cases) {
      await execute('TRUNCATE TABLE t');
      await execute('INSERT INTO t' + (useKey ? ' SETTINGS ' + keySetting + "='k'" : '') + ' FORMAT ' + format, { inputData: input });
      const args = ['local', '--max_threads', '1', '--structure', 'k String,a UInt8,b String', '--input-format', format];
      if (useKey) args.push('--' + keySetting, 'k');
      args.push('--query', 'SELECT * FROM table FORMAT JSONCompactEachRow');
      const reference = spawnSync(binary, args, { input, timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.equal(await output(execute, 'SELECT * FROM t', 'JSONCompactEachRow'), reference.stdout.toString(), format);
    }
  });
});
