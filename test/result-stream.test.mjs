import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, closeHttpServer, createHttpServer, listenHttpServer } from '../dist/index.js';
import { GrowingResultWriter, formatResult, isGrowingFormat } from '../dist/protocol/text-formats.js';
import { resultParts } from '../dist/sql/result-stream.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-result-stream-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const server = createHttpServer(engine);
  const { port } = await listenHttpServer(server, { host: '127.0.0.1', port: 0 }).then(() => server.address());
  /** Reads an answer until its end, or until enough bytes have arrived. */
  const send = (sql, { path = '/', method = 'POST', headers = {}, enough = Infinity } = {}) => new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path, method, headers }, (response) => {
      const chunks = [];
      let size = 0;
      const finish = () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks), complete: response.complete });
      response.on('data', (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= enough) {
          finish();
          outgoing.destroy();
        }
      });
      response.on('close', finish);
      response.on('error', () => {});
    });
    outgoing.on('error', (error) => { if (enough === Infinity) reject(error); });
    outgoing.end(sql);
  });
  try {
    await run({ engine, send });
  } finally {
    await closeHttpServer(server);
    await engine.close?.();
    await store.close?.();
    await rm(root, { recursive: true, force: true });
  }
}

const FORMATS = ['TabSeparated', 'TSVWithNamesAndTypes', 'TSVRaw', 'CSV', 'CSVWithNames', 'CustomSeparated', 'CustomSeparatedWithNamesAndTypes',
  'JSON', 'JSONCompact', 'JSONStrings', 'JSONCompactStrings', 'JSONEachRow', 'JSONStringsEachRow', 'PrettyJSONEachRow', 'JSONCompactEachRow',
  'JSONCompactEachRowWithNamesAndTypes', 'JSONObjectEachRow', 'TSKV', 'Values', 'SQLInsert', 'Markdown', 'XML', 'RowBinary',
  'RowBinaryWithNamesAndTypes', 'MsgPack', 'BSONEachRow', 'Null'];

test('a result in parts has the same bytes as the whole result', () => withEngine(async ({ engine }) => {
  const sql = "SELECT number AS n, toString(number) AS s, [number, 1] AS a, if(number % 2 = 0, NULL, number / 4) AS f FROM numbers(7) FORMAT ";
  for (const format of FORMATS) {
    assert.equal(isGrowingFormat(format), true, format);
    const whole = await engine.execute(sql + format);
    const settings = { ...whole.outputSettings, settings: new Map([...whole.outputSettings?.settings ?? [], ['output_format_write_statistics', false]]) };
    const part = (from, to) => ({ ...whole, rows: whole.rows.slice(from, to), outputSettings: settings });
    const expected = Buffer.from(formatResult(part(0), format, 0).body);
    for (const cuts of [[0, 3, 7], [0, 7, 7], [0, 1, 2, 7]]) {
      const parts = cuts.slice(1).map((to, index) => part(cuts[index], to));
      const last = parts.pop();
      const writer = new GrowingResultWriter(parts[0], format);
      const chunks = [writer.begin(parts[0]), ...parts.slice(1).map((next) => writer.add(next)), writer.end(last, 0)];
      assert.equal(Buffer.concat(chunks.flat()).toString('latin1'), expected.toString('latin1'), `${format} ${cuts}`);
    }
  }
  for (const format of ['Vertical', 'JSONColumns', 'Parquet', 'Arrow']) assert.equal(isGrowingFormat(format), false, format);
}));

test('large results arrive in chunks with every row once', () => withEngine(async ({ send }) => {
  const numbers = (from, to) => Array.from({ length: to - from }, (_, index) => `${from + index}\n`).join('');
  const all = await send('SELECT number FROM numbers(150000)');
  assert.equal(all.headers['transfer-encoding'], 'chunked');
  assert.equal(all.headers['content-length'], undefined);
  assert.equal(all.body.toString(), numbers(0, 150_000));
  const range = await send('SELECT number FROM numbers(1000000) LIMIT 100000 OFFSET 70000');
  assert.equal(range.body.toString(), numbers(70_000, 170_000));
  const joined = await send('SELECT number * 100 + x FROM numbers(1500) ARRAY JOIN range(100) AS x WHERE x >= 0');
  assert.equal(joined.body.toString(), numbers(0, 150_000));
  const buffered = await send('SELECT number FROM numbers(150000)', { path: '/?wait_end_of_query=1' });
  assert.equal(buffered.headers['content-length'], String(all.body.length));
  assert.deepEqual(buffered.body, all.body);
  const head = await send('', { method: 'HEAD', path: `/?query=${encodeURIComponent('SELECT number FROM numbers(150000)')}` });
  assert.equal(head.body.length, 0);
}));

test('columns that a query does not need are not touched', () => withEngine(async ({ engine, send }) => {
  await engine.execute('CREATE TABLE t (a UInt32, n Nested(x UInt8, y UInt8), c String, d UInt64) ENGINE=MergeTree ORDER BY a');
  await engine.execute("INSERT INTO t SELECT number, [1], [2], 'c', number * 2 FROM numbers(100)");
  const lines = async (sql) => (await send(sql)).body.toString().trim().split('\n');
  for (const [sql, first] of [
    ['SELECT l.a FROM t AS l JOIN t AS r ON l.a = r.a', '0'],
    ['SELECT l.a, r.d FROM t AS l LEFT JOIN t AS r USING a', '0\t0'],
    ['SELECT l.n.x, r.c FROM t AS l JOIN t AS r ON l.a = r.d / 2', '[1]\tc'],
    ['SELECT a FROM t', '0'], ['SELECT d FROM t PREWHERE a < 200', '0'], ['SELECT x.1 FROM t ARRAY JOIN n AS x', '1'],
  ]) {
    const rows = await lines(sql);
    assert.equal(rows.length, 100, `${sql}: ${rows[0]}`);
    assert.ok(rows.includes(first), sql);
  }
}));

test('an endless table can be read until the client leaves', () => withEngine(async ({ engine, send }) => {
  const { body } = await send('SELECT number FROM system.numbers', { enough: 1_000_000 });
  assert.equal(body.toString().split('\n', 100_000).at(-1), '99999');
  for (let attempt = 0; ; attempt += 1) {
    const { rows } = await engine.execute("SELECT count() AS c FROM system.processes WHERE query LIKE '%system.numbers'");
    if (Number(rows[0].c) === 0) break;
    assert.ok(attempt < 100, 'the query still runs');
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}));

test('an error in the middle of a result follows the rows and breaks the answer off', () => withEngine(async ({ send }) => {
  const { status, headers, body, complete } = await send('SELECT number, throwIf(number = 100000) FROM numbers(150000)');
  assert.equal(status, 200);
  assert.equal(complete, false);
  const tag = headers['x-clickhouse-exception-tag'];
  const text = body.toString();
  const start = text.indexOf(`\r\n__exception__\r\n${tag}\r\n`);
  assert.ok(start > 0);
  const [, message, size] = /^\r\n__exception__\r\n\w+\r\n(Code: 395[^\n]*\n)(\d+) \w+\r\n__exception__\r\n$/.exec(text.slice(start));
  assert.equal(Number(size), Buffer.byteLength(message));
  const early = await send('SELECT number, throwIf(number = 10) FROM numbers(150000)');
  assert.equal(early.status, 500);
}));

test('the parts of a result hold back the query', () => withEngine(async ({ engine }) => {
  const run = (sql) => resultParts({ rows: 10, bytes: 1e9 }, (resultStream) => engine.execute(sql, { resultStream }));
  const sizes = [];
  let sum = 0;
  for await (const part of run('SELECT number AS n FROM numbers(35)')) {
    sizes.push(part.rows.length);
    for (const row of part.rows) sum += Number(row.n);
  }
  assert.deepEqual(sizes, [10, 10, 10, 5]);
  assert.equal(sum, 595);
  for await (const part of run('SELECT number AS n FROM numbers(100000000)')) {
    assert.equal(part.rows.length, 10);
    break;
  }
  await assert.rejects(async () => { for await (const part of run('SELECT throwIf(number = 25) FROM numbers(35)')) assert.equal(part.rows.length, 10); }, /non-zero/);
}));

test('large inserts and copies of tables are written block by block', () => withEngine(async ({ engine }) => {
  const query = async (sql) => (await engine.execute(sql)).rows;
  await query('CREATE TABLE source (n UInt64) ENGINE=MergeTree ORDER BY n');
  await query('INSERT INTO source SELECT number FROM numbers(1100000)');
  const parts = await query("SELECT rows FROM system.parts WHERE table = 'source' AND active ORDER BY rows");
  assert.deepEqual(parts.map(({ rows }) => Number(rows)), [51_551, 1_048_449]);
  await query('CREATE TABLE copy ENGINE=MergeTree ORDER BY n AS SELECT n FROM source');
  const [{ c, s }] = await query('SELECT count() AS c, sum(n) AS s FROM copy');
  assert.deepEqual([BigInt(c), BigInt(s)], [1_100_000n, 604_999_450_000n]);
  await assert.rejects(query('CREATE TABLE broken ENGINE=MergeTree ORDER BY n AS SELECT n, throwIf(n = 1080000) AS t FROM source'), /non-zero/);
  assert.deepEqual(await query('EXISTS TABLE broken').then(([row]) => Number(Object.values(row)[0])), 0);
}));

test('command, buffered and streamed results identify where to read rows', () => withEngine(async ({ engine }) => {
  assert.equal((await engine.execute('CREATE TABLE kinds (id UInt32) ENGINE=Memory')).kind, 'command');
  const parts = [];
  const resultStream = {
    rows: 10, bytes: 1e9, allowsEndless: false, accepts: () => true,
    async write(part) { parts.push(part.rows.length); },
  };
  const small = await engine.execute('SELECT number FROM numbers(3)', { resultStream });
  assert.equal(small.kind, 'rows');
  assert.equal(small.rows.length, 3);
  const tail = await engine.execute('SELECT number FROM numbers(35)', { resultStream });
  assert.equal(tail.kind, 'streamed');
  assert.deepEqual(parts, [10, 10, 10]);
  assert.equal(tail.rowsStreamed, 30);
  assert.equal(tail.rows.length, 5);
}));

test('compressed streams deliver late errors and stop when clients disconnect', () => withEngine(async ({ engine, send }) => {
  const { gunzipSync, inflateSync } = await import('node:zlib');
  const { decodeCompressedBlocks } = await import('../dist/protocol/compressed-block.js');
  const options = { path: '/?compression=gzip&compress=1', headers: { 'Accept-Encoding': 'deflate' } };
  const failed = await send('SELECT number, throwIf(number = 100000) FROM numbers(150000)', options);
  assert.equal(failed.status, 200);
  assert.equal(failed.complete, false);
  const text = gunzipSync(decodeCompressedBlocks(inflateSync(failed.body), 2_000_000)).toString();
  assert.ok(text.includes('\r\n__exception__\r\n' + failed.headers['x-clickhouse-exception-tag'] + '\r\nCode: 395'));
  const stopped = await send('SELECT number FROM system.numbers', { ...options, enough: 8192 });
  assert.equal(stopped.complete, false);
  for (let attempt = 0; attempt < 100; attempt++) {
    const { rows } = await engine.execute("SELECT count() AS c FROM system.processes WHERE query LIKE '%system.numbers'");
    if (Number(rows[0].c) === 0) return;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  assert.fail('the disconnected query is still running');
}));
