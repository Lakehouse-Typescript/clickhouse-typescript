import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, createHttpServer, closeHttpServer } from '../dist/index.js';
import { formatFloatText } from '../dist/storage/float-text.js';
import { encodeNativeBlock, decodeNativeBlocks } from '../dist/protocol/native.js';
import { encodeRowBinary, decodeRowBinary } from '../dist/protocol/row-binary.js';

const values = [NaN, Infinity, -Infinity, -0, Math.fround(0.1), Infinity];
const select = 'SELECT v,w,items FROM floats ORDER BY id';
const textQuery = "SELECT toFloat32('0.1') AS a,toFloat64('nan') AS b," +
  "toFloat64('inf') AS c,toFloat64('-0') AS d,toFloat32('1.23456789') AS e";

test('special floats survive inserts, merges, reopening and binary formats', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-float-specials-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE floats (id UInt8,v Float32,w Float64,items Array(Nullable(Float32))) ' +
      'ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO floats FORMAT JSONEachRow', { inputData: [
      '{"id":0,"v":"nan","w":"nan","items":["nan",null]}',
      '{"id":1,"v":"inf","w":"inf","items":["inf"]}',
      '{"id":2,"v":"-inf","w":"-inf","items":["-inf"]}',
      '{"id":3,"v":"-0","w":"-0","items":["-0"]}',
    ].join('\n') });
    await engine.execute('INSERT INTO floats FORMAT TSV', { inputData: '4\t0.1\t0.1\t[0.1]\n5\t1e100\tinf\t[inf]\n' });
    await engine.execute('OPTIMIZE TABLE floats FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const reader = new ClickHouseEngine(reopened);
    const result = await reader.execute(select);
    assert.deepEqual(result.rows.map((row) => row.v), values);
    assert.deepEqual(result.rows.map((row) => row.w), [NaN, Infinity, -Infinity, -0, 0.1, Infinity]);
    assert.deepEqual(result.rows[0].items, [NaN, null]);
    assert.deepEqual((await reader.execute(
      'SELECT min(v) AS lo, max(w) AS hi, count(w) AS n FROM floats WHERE id < 4',
    )).rows, [{ lo: -Infinity, hi: Infinity, n: 4n }]);
    assert.deepEqual((await reader.execute(
      'SELECT min(w) AS lo, max(v) AS hi FROM floats WHERE id = 0 OR id = 3',
    )).rows, [{ lo: -0, hi: -0 }]);
    const native = await decodeNativeBlocks(encodeNativeBlock(result), 0);
    assert.deepEqual(native[0].rows, result.rows);
    const binary = encodeRowBinary(result, 'RowBinary');
    assert.deepEqual(decodeRowBinary(binary, 'RowBinary', result).map((row) => ({ ...row })), result.rows);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('float text and HTTP formats use ClickHouse notation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-float-text-'));
  let server;
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    assert.deepEqual((await engine.execute(textQuery)).rows, [{ a: Math.fround(0.1), b: NaN, c: Infinity,
      d: -0, e: Math.fround(1.23456789) }]);
    assert.deepEqual((await engine.execute("SELECT toString(toFloat32('0.1')) AS a,toString(toFloat64('nan')) AS b," +
      "toString(toFloat64('inf')) AS c,toString(toFloat64('-0')) AS d")).rows,
    [{ a: '0.1', b: 'nan', c: 'inf', d: '-0' }]);
    server = createHttpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const request = async (format) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/`, {
        method: 'POST', body: `${textQuery} FORMAT ${format}`,
      });
      assert.equal(response.status, 200);
      return response.text();
    };
    assert.equal(await request('TSV'), '0.1\tnan\tinf\t-0\t1.2345679\n');
    assert.equal(await request('CSV'), '0.1,nan,inf,-0,1.2345679\n');
    assert.equal(await request('JSONEachRow'), '{"a":0.1,"b":null,"c":null,"d":-0,"e":1.2345679}\n');
    assert.deepEqual(JSON.parse(await request('JSONStrings')).data, [{ a: '0.1', b: 'nan', c: 'inf', d: '-0', e: '1.2345679' }]);
  } finally {
    if (server) await closeHttpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

test('Float32 text agrees with ClickHouse across bit patterns', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, () => {
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, ['local', '--max_threads', '2', '--query',
    'SELECT toString(reinterpretAsFloat32(toUInt32(number * 2654435761))) FROM numbers(2048) FORMAT TSV',
  ], { encoding: 'utf8', timeout: 60_000 });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trimEnd().split('\n');
  const bits = new DataView(new ArrayBuffer(4));
  const actual = expected.map((_value, index) => {
    bits.setUint32(0, Math.imul(index, 2654435761) >>> 0, true);
    return formatFloatText(bits.getFloat32(0, true), 32);
  });
  assert.deepEqual(actual, expected);
});
