import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { formatResult } from '../dist/protocol/text-formats.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-columns-'));
  const files = join(root, 'files');
  await mkdir(files);
  const store = new MergeTreeStore(join(root, 'data'));
  await store.open();
  const engine = new ClickHouseEngine(store, { userFilesPath: files });
  try {
    await run((sql, options) => engine.execute(sql, options), files);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

async function output(execute, sql, format) {
  return Buffer.from(formatResult(await execute(sql), format, 0).body).toString();
}

test('JSON column formats read blocks, map names, and fill omitted columns', async () => {
  await withEngine(async (execute) => {
    await execute('CREATE TABLE t (a UInt64, b String, c Nullable(UInt8)) ENGINE=Memory');
    await execute('INSERT INTO t FORMAT JSONColumns', {
      inputData: '{"b":["x","y"],"a":[18446744073709551615,2],"extra":[1]}' +
        '{"a":[3],"c":[7]}',
    });
    await execute('INSERT INTO t (b, a) FORMAT JSONCompactColumns', { inputData: '[["z"],[4]]' });
    await execute('INSERT INTO t FORMAT JSONColumnsWithMetadata', {
      inputData: '{"meta":[{"name":"b","type":"String"},{"name":"a","type":"UInt64"}],' +
        '"data":{"a":[5],"b":["w"]},"rows":1}',
    });
    assert.equal(await output(execute, 'SELECT * FROM t', 'JSONCompactEachRow'),
      '[18446744073709551615, "x", null]\n[2, "y", null]\n[3, "", 7]\n[4, "z", null]\n[5, "w", null]\n');
    for (const [format, input, pattern] of [
      ['JSONColumns', '{"a":[1],"a":[2]}', /Repeated field \(`a`\) when processing data/],
      ['JSONColumns', '{"a":[1],"b":[]}', /Number of rows differs/],
      ['JSONColumns', '{"a":1}', /expected '\[' before: '1\}'/],
      ['JSONCompactColumns', '[[1],["x"],[1],[]]', /too many columns/],
      ['JSONColumnsWithMetadata', '{"data":{"a":[1]}}', /Expected field "meta"/],
      ['JSONColumnsWithMetadata', '{"meta":[{"name":"a","type":"UInt8"}],"data":{"a":[1]}}', /Type UInt8 of column 'a' from metadata is not the same as type in header UInt64/],
    ]) {
      await assert.rejects(() => execute('INSERT INTO t SETTINGS input_format_with_types_use_header=0 FORMAT ' + format,
        { inputData: input }), pattern);
    }
    await assert.rejects(() => execute('INSERT INTO t SETTINGS input_format_skip_unknown_fields=0 FORMAT JSONColumns',
      { inputData: '{"extra":[1]}' }), /Unknown column found in input data: extra/);
    assert.equal((await execute('SELECT count() AS n FROM t')).rows[0].n, 5n);
  });
});

test('column formats infer schemas and round-trip files', async () => {
  await withEngine(async (execute, files) => {
    for (const [format, input, expected] of [
      ['JSONColumns', '{"a":[1,2],"b":["x","y"]}', [['a', 'Nullable(Int64)'], ['b', 'Nullable(String)']]],
      ['JSONCompactColumns', '[[1,2],["x","y"]]', [['c1', 'Nullable(Int64)'], ['c2', 'Nullable(String)']]],
      ['JSONColumnsWithMetadata', '{"meta":[{"name":"a","type":"UInt64"}],"data":{"a":[1,2]}}', [['a', 'UInt64']]],
    ]) {
      const inferred = await execute('DESCRIBE format(' + quote(format) + ",'auto'," + quote(input) + ')');
      assert.deepEqual(inferred.rows.map(({ name, type }) => [name, type]), expected);
    }
    for (const format of ['JSONColumns', 'JSONCompactColumns', 'JSONColumnsWithMetadata']) {
      const target = 'file(' + quote(format + '.json') + ',' + quote(format) + ",'a UInt32,b String')";
      await execute('INSERT INTO FUNCTION ' + target + " VALUES (1,'x'),(2,'y')");
      assert.ok((await readFile(join(files, format + '.json'))).length > 0);
      assert.equal(await output(execute, 'SELECT * FROM ' + target + ' ORDER BY a', 'JSONEachRow'),
        '{"a":1,"b":"x"}\n{"a":2,"b":"y"}\n');
    }
  });
});

test('column and Values output agrees with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (execute) => {
    const queries = [
      'SELECT number AS id, concat(\'a\', toString(number)) AS s FROM numbers(3)',
      "SELECT CAST(NULL AS Nullable(String)) AS x, [1,2] AS a, map('x',1,'y',2) AS m, tuple(1,'a') AS t",
      "SELECT 'a\\'b' AS s, toDecimal64('12.30',2) AS d, [CAST(NULL AS Nullable(UInt8)),3] AS a",
      "SELECT 'a\\'b' AS s, toDecimal64('12.30',2) AS d SETTINGS output_format_values_escape_quote_with_quote=1, output_format_decimal_trailing_zeros=1",
      "SELECT number AS id, 'x' AS s FROM numbers(0)",
      'SELECT number%2 AS k, count() AS n FROM numbers(5) GROUP BY k WITH TOTALS ORDER BY k SETTINGS extremes=1',
    ];
    for (const sql of queries) {
      for (const format of ['JSONColumns', 'JSONCompactColumns', 'JSONColumnsWithMetadata', 'Values']) {
        const reference = spawnSync(binary, ['local', '--max_threads', '1', '-q', sql + ' FORMAT ' + format], {
          timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
        });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr.toString());
        const normalize = (text) => text.replace(/"(elapsed|rows_read|bytes_read)": [\d.e+-]+/g, '"$1": 0');
        assert.equal(normalize(await output(execute, sql, format)), normalize(reference.stdout.toString()), sql + ' ' + format);
      }
    }
  });
});

test('column input agrees with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (execute) => {
    const structure = 'a UInt64,b String,c Nullable(UInt8)';
    const cases = [
      ['JSONColumns', '{"b":["x","y"],"a":[1,2]}{"c":[3],"a":[4]}'],
      ['JSONCompactColumns', '[[1,2],["x","y"]][[3]]'],
      ['JSONColumnsWithMetadata', '{"meta":[{"name":"b","type":"String"},{"name":"a","type":"UInt64"}],' +
        '"data":{"a":[1,2],"b":["x","y"]},"rows":2}'],
    ];
    await execute('CREATE TABLE t (' + structure + ') ENGINE=Memory');
    for (const [format, input] of cases) {
      await execute('TRUNCATE TABLE t');
      await execute('INSERT INTO t FORMAT ' + format, { inputData: input });
      const reference = spawnSync(binary, ['local', '--max_threads', '1', '--structure', structure,
        '--input-format', format, '--query', 'SELECT * FROM table FORMAT JSONCompactEachRow'], {
        input, timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.equal(await output(execute, 'SELECT * FROM t', 'JSONCompactEachRow'), reference.stdout.toString(), format);
    }
  });
});
