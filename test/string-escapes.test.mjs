import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, createHttpServer, closeHttpServer } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-escapes-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('SQL escapes preserve bytes and quoted identifiers', async () => {
  await withEngine(async (engine) => {
    const sql = String.raw`SELECT hex('a\qb') AS unknown,hex('é\xFFz') AS bytes,hex('\xC3\xA9') AS utf8,` +
      String.raw`toTypeName('\xFF') AS type,hex('a\/b') AS slash`;
    assert.deepEqual((await engine.execute(sql)).rows,
      [{ unknown: '615C7162', bytes: 'C3A9FF7A', utf8: 'C3A9', type: 'String', slash: '612F62' }]);
    const quoted = 'SELECT `a\\tb` AS value FROM (SELECT 1 AS `a\\tb`)';
    assert.deepEqual((await engine.execute(quoted)).rows, [{ value: 1 }]);
    assert.deepEqual((await engine.execute('SELECT 1 AS `a\\tb`')).columns, ['a\tb']);
    assert.deepEqual((await engine.execute('SELECT 1 AS `\\xC3\\xA9`')).columns, ['é']);
    await assert.rejects(engine.execute(String.raw`SELECT '\xZ1'`), /hexadecimal escape/);
  });
});

test('char converts numeric values to bytes and preserves nullable types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT hex(char(0,65,128,255,256,257,-1,1.9,-1.9)) AS bytes," +
      "hex(char(toFloat64('nan'),toFloat64('inf'),toFloat64('-inf'))) AS special," +
      'toTypeName(char(NULL)) AS null_type,toTypeName(char(toNullable(65))) AS nullable_type,' +
      'toTypeName(char(toLowCardinality(65))) AS low_type,hex(char(195,169)) AS utf8');
    assert.deepEqual(result.rows, [{
      bytes: '004180FF0001FF01FF', special: '000000', null_type: 'Nullable(Nothing)',
      nullable_type: 'Nullable(String)', low_type: 'LowCardinality(String)', utf8: 'C3A9',
    }]);
    assert.deepEqual((await engine.execute("SELECT char(NULL,'x') AS x")).rows, [{ x: null }]);
    for (const argument of ["'65'", "toDecimal32('65.9',1)", 'toUInt128(65)', 'toBFloat16(65)']) {
      await assert.rejects(engine.execute('SELECT char(' + argument + ') AS x'));
    }
    await assert.rejects(engine.execute('SELECT char() AS x'), /at least one argument/);
  });
});

test('nested binary text retains decimal scale when requested', async () => {
  await withEngine(async (engine) => {
    const http = createHttpServer(engine);
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    try {
      for (const [format, expected] of [
        ['TSV', Buffer.from([0x28, 0x27, 0xff, 0x27, 0x2c, 0x31, 0x2e, 0x32, 0x30, 0x30, 0x29, 0x0a])],
        ['CSV', Buffer.from([0x22, 0x5b, 0x28, 0x27, 0xff, 0x27, 0x2c, 0x31, 0x2e, 0x32, 0x30, 0x30, 0x29, 0x5d, 0x22, 0x0a])],
      ]) {
        const sql = format === 'TSV'
          ? "SELECT tuple(char(255),toDecimal64('1.2',3)) AS t"
          : "SELECT [tuple(char(255),toDecimal64('1.2',3))] AS t";
        const response = await fetch('http://127.0.0.1:' + http.address().port + '/', {
          method: 'POST', body: sql + ' SETTINGS output_format_decimal_trailing_zeros=1 FORMAT ' + format,
        });
        assert.equal(response.status, 200);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
      }
    } finally {
      await closeHttpServer(http);
    }
  });
});

test('TSV headers and binary text formats agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    const http = createHttpServer(engine);
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const queries = [
      'SELECT 1 AS `a\\tb`,2 AS `x\\ny`',
      'SELECT char(0,8,9,10,11,12,13,27,39,92,127,128,255,34) AS s,[char(255),char(39,92)] AS a',
      "SELECT char(195,169) AS s,concat('a',char(39,92,9),'b') AS t FROM numbers(2)",
      'SELECT char(' + Array.from({ length: 256 }, (_, index) => index).join(',') + ') AS bytes',
      "SELECT tuple(char(255),toDecimal64('1.2',3)) AS t",
      "SELECT [tuple(char(255),toDecimal64('1.2',3))] AS t",
    ];
    try {
      for (const query of queries) for (const format of [
        'TSV', 'TabSeparatedWithNamesAndTypes', 'TSVWithNamesAndTypes', 'TabSeparatedRaw',
        'TSVRawWithNames', 'TabSeparatedRawWithNamesAndTypes', 'CSV', 'CSVWithNamesAndTypes',
      ]) {
        const sql = query + ' SETTINGS extremes=1,output_format_decimal_trailing_zeros=1 FORMAT ' + format;
        const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, ['local', '--max_threads', '1', '--query', sql],
          { timeout: 30_000 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr.toString());
        const response = await fetch('http://127.0.0.1:' + http.address().port + '/', { method: 'POST', body: sql });
        assert.equal(response.status, 200, await response.clone().text());
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), reference.stdout, sql);
      }
    } finally {
      await closeHttpServer(http);
    }
  });
});
