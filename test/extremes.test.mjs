import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore, createHttpServer, closeHttpServer, createNativeTcpServer, closeNativeTcpServer } from '../dist/index.js';
import { queryNativeRemote } from '../dist/protocol/native-client.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-extremes-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('extremes follow the returned rows and respect nullable values', async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT number%3 AS k,number AS n FROM numbers(6) ORDER BY n DESC LIMIT 2';
    assert.equal((await engine.execute(sql)).extremes, undefined);
    assert.deepEqual((await engine.execute(sql + ' SETTINGS extremes=1')).extremes,
      { min: { k: 1, n: 4n }, max: { k: 2, n: 5n } });
    const nullable = "SELECT if(number%3=0,NULL,if(number%3=1,toFloat64('nan'),toFloat64(number))) AS x " +
      'FROM numbers(5) SETTINGS extremes=1';
    assert.deepEqual((await engine.execute(nullable)).extremes, { min: { x: 2 }, max: { x: 2 } });
    assert.deepEqual((await engine.execute('SELECT CAST(NULL AS Nullable(UInt64)) AS x SETTINGS extremes=1')).extremes,
      { min: { x: null }, max: { x: null } });
    assert.equal((await engine.execute('SELECT number AS x FROM numbers(0) SETTINGS extremes=1')).extremes, undefined);
    const duplicate = await engine.execute('SELECT number AS x,10-number AS x FROM numbers(3) SETTINGS extremes=1');
    assert.deepEqual(duplicate.extremeValues, { min: [0n, 8n], max: [2n, 10n] });
  });
});

test('tuple extremes retain source block boundaries through subqueries', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT tuple(number%3,20-number) AS x FROM numbers(10)';
    assert.deepEqual((await engine.execute(query + ' SETTINGS extremes=1,max_block_size=100')).extremes,
      { min: { x: [0, 11n] }, max: { x: [2, 20n] } });
    assert.deepEqual((await engine.execute(query + ' SETTINGS extremes=1,max_block_size=1')).extremes,
      { min: { x: [0, 11n] }, max: { x: [2, 18n] } });
    const nested = 'SELECT x FROM (SELECT tuple(number%3,20-number) AS x FROM numbers(10) WHERE number%2=0) ' +
      'SETTINGS extremes=1,max_block_size=2';
    assert.deepEqual((await engine.execute(nested)).extremes,
      { min: { x: [0, 14n] }, max: { x: [2, 18n] } });
  });
});

test('set operations combine branch extremes before filtering rows', async () => {
  await withEngine(async (engine) => {
    const left = 'SELECT tuple(number%3,20-number) AS x FROM numbers(5)';
    const right = 'SELECT tuple(number%3,10-number) AS x FROM numbers(5)';
    const settings = ' SETTINGS extremes=1,max_block_size=100';
    for (const operation of ['UNION ALL', 'UNION DISTINCT', 'EXCEPT', 'INTERSECT']) {
      const result = await engine.execute(left + ' ' + operation + ' ' + right + settings);
      assert.deepEqual(result.extremes, { min: { x: [0, 6n] }, max: { x: [2, 20n] } }, operation);
    }
    const wrapped = await engine.execute('SELECT x FROM (' + left + ' EXCEPT ' + right + ')' + settings);
    assert.deepEqual(wrapped.extremes, { min: { x: [0, 16n] }, max: { x: [2, 20n] } });
    const blocks = await engine.execute(left + ' UNION ALL ' + right + ' SETTINGS extremes=1,max_block_size=2');
    assert.deepEqual(blocks.extremes, { min: { x: [0, 7n] }, max: { x: [2, 18n] } });
    for (const query of [
      'SELECT CAST(1 AS Dynamic) AS x UNION ALL SELECT CAST(2 AS Dynamic) AS x',
      "SELECT toUInt8(1) AS x UNION ALL SELECT 'x' AS x",
      'SELECT if(number%2=0,NULL,number) AS x FROM numbers(5) UNION ALL SELECT toInt64(number)-10 AS x FROM numbers(5)',
    ]) {
      assert.deepEqual((await engine.execute(query + settings)).extremes, { min: { x: null }, max: { x: null } }, query);
    }
  });
});

test('extremes settings are scoped and grouped ordering is validated', async () => {
  await withEngine(async (engine) => {
    const sessionSettings = new Map();
    await engine.execute('SET extremes=1', { sessionSettings });
    const setting = await engine.execute("SELECT getSetting('extremes') AS e,toTypeName(getSetting('extremes')) AS t", { sessionSettings });
    assert.deepEqual(setting.rows, [{ e: true, t: 'Bool' }]);
    assert.deepEqual((await engine.execute('SELECT number AS n FROM numbers(2)', { sessionSettings })).extremes,
      { min: { n: 0n }, max: { n: 1n } });
    assert.equal((await engine.execute('SELECT number AS n FROM numbers(2) SETTINGS extremes=0', { sessionSettings })).extremes, undefined);
    await assert.rejects(engine.execute('SELECT count() AS n FROM numbers(3) ORDER BY number'), /GROUP BY/);
    await assert.rejects(engine.execute('SELECT count() AS n FROM numbers(3) LIMIT 1 BY number'), /GROUP BY/);
    assert.deepEqual((await engine.execute('SELECT 1 AS x FROM numbers(3) ORDER BY sum(number)')).rows, [{ x: 1 }]);
  });
});

test('HTTP envelopes and Native packets include extremes', async () => {
  await withEngine(async (engine) => {
    const http = createHttpServer(engine);
    const native = createNativeTcpServer(engine);
    http.listen(0, '127.0.0.1');
    native.listen(0, '127.0.0.1');
    await Promise.all([once(http, 'listening'), once(native, 'listening')]);
    const remote = { host: '127.0.0.1', port: native.address().port, user: 'default', password: '', secure: false, compression: false };
    const query = 'SELECT number%3 AS k,count() AS n FROM numbers(6) GROUP BY k WITH TOTALS ORDER BY k SETTINGS extremes=1';
    try {
      const result = await queryNativeRemote(remote, query);
      assert.deepEqual(result.totals, { k: 0, n: 6n });
      assert.deepEqual(result.extremes, { min: { k: 0, n: 2n }, max: { k: 2, n: 2n } });
      const duplicate = await queryNativeRemote(remote, 'SELECT number AS x,10-number AS x FROM numbers(3) SETTINGS extremes=1');
      assert.deepEqual(duplicate.extremeValues, { min: [0n, 8n], max: [2n, 10n] });
      assert.equal((await queryNativeRemote(remote, 'SELECT number FROM numbers(0) SETTINGS extremes=1')).extremes, undefined);
      for (const [format, expected] of [
        ['JSON', { min: { k: 0, n: 2 }, max: { k: 2, n: 2 } }],
        ['JSONCompact', { min: [0, 2], max: [2, 2] }],
        ['JSONStrings', { min: { k: '0', n: '2' }, max: { k: '2', n: '2' } }],
        ['JSONCompactStrings', { min: ['0', '2'], max: ['2', '2'] }],
      ]) {
        const response = await fetch(`http://127.0.0.1:${http.address().port}/`, {
          method: 'POST', body: query + `,output_format_json_quote_64bit_integers=0 FORMAT ${format}`,
        });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body.extremes, expected, format);
        assert.ok(body.totals);
      }
      const rows = await fetch(`http://127.0.0.1:${http.address().port}/`, {
        method: 'POST', body: 'SELECT number FROM numbers(2) SETTINGS extremes=1 FORMAT JSONEachRow',
      });
      assert.equal((await rows.text()).trim().split('\n').length, 2);
    } finally {
      await Promise.all([closeHttpServer(http), closeNativeTcpServer(native)]);
    }
  });
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

test('extremes agree with ClickHouse across types and block sizes', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const http = createHttpServer(engine);
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const expressions = [
      'number', 'tuple(number%3,20-number)', 'tuple(if(number%3=0,NULL,number),10-number)',
      '[if(number%3=0,NULL,number%3),number]', "map('a',if(number%3=0,NULL,number),'b',number%2)",
      "if(number%3=0,NULL,if(number%3=1,toFloat64('nan'),toFloat64(number)))",
      "toDate('2024-01-01')+number", 'toDecimal32(number/10,2)', 'sumState(number)',
    ];
    try {
      for (const expression of expressions) for (const block of [1, 3, 100]) {
        const sql = `SELECT ${expression} AS x FROM numbers(7) SETTINGS extremes=1,max_block_size=${block},` +
          'output_format_json_quote_64bit_integers=0,output_format_json_quote_denormals=1 FORMAT JSON';
        const reference = spawnSync(binary, ['local', '--max_threads', '1', '--query', sql], { encoding: 'utf8', timeout: 30_000 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr);
        const response = await fetch(`http://127.0.0.1:${http.address().port}/`, { method: 'POST', body: sql });
        assert.equal(response.status, 200, await response.clone().text());
        assert.deepEqual((await response.json()).extremes, JSON.parse(reference.stdout).extremes, sql);
      }
    } finally {
      await closeHttpServer(http);
    }
  });
});

test('text formats include totals and extremes in ClickHouse order', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const http = createHttpServer(engine);
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const queries = [
      "SELECT number AS n,concat('x',toString(number)) AS s FROM numbers(3)",
      'SELECT number%2 AS k,count() AS n FROM numbers(3) GROUP BY k WITH TOTALS ORDER BY k',
      'SELECT CAST(NULL AS Nullable(String)) AS s FROM numbers(2)',
    ];
    try {
      for (const query of queries) for (const format of [
        'TabSeparated', 'TabSeparatedWithNames', 'TSVRaw', 'CSV', 'CSVWithNames', 'CSVWithNamesAndTypes',
      ]) {
        const sql = query + ' SETTINGS extremes=1 FORMAT ' + format;
        const reference = spawnSync(binary, ['local', '--max_threads', '1', '--query', sql], { timeout: 30_000 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr.toString());
        const response = await fetch('http://127.0.0.1:' + http.address().port + '/', { method: 'POST', body: sql });
        assert.equal(response.status, 200);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), reference.stdout, sql);
      }
    } finally {
      await closeHttpServer(http);
    }
  });
});

test('ClickHouse clients receive compressed and uncompressed extremes', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const native = createNativeTcpServer(engine);
    native.listen(0, '127.0.0.1');
    await once(native, 'listening');
    const run = promisify(execFile);
    try {
      const sql = 'SELECT number%3 AS k,count() AS n FROM numbers(6) GROUP BY k WITH TOTALS ORDER BY k SETTINGS extremes=1 FORMAT TabSeparated';
      const reference = await run(binary, ['local', '--max_threads', '1', '--query', sql], { timeout: 60_000 });
      for (const compression of ['0', '1']) {
        const client = await run(binary, ['client', '--host', '127.0.0.1', '--port', String(native.address().port),
          '--compression', compression, '--query', sql], { timeout: 60_000 });
        assert.equal(client.stdout, reference.stdout);
      }
    } finally {
      await closeNativeTcpServer(native);
    }
  });
});
