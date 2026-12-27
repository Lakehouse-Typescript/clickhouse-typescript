import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync, gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib';
import { decodeCompressedBlocks } from '../dist/protocol/compressed-block.js';
import { withFormatServer } from './helpers/format-server.mjs';

test('HTTP compression respects weights, exclusions, wildcard and identity', () => withFormatServer(async (request) => {
  for (const [accept, expected] of [
    ['gzip, br;q=0.3', 'gzip'], ['zstd;q=0, *;q=0.8', 'br'], ['identity;q=1, gzip;q=0.2', undefined],
    ['gzip;q=0.0, br;q=0, *;q=0', undefined], ['GZip; Q=0.9, BR;q=0.9', 'br'],
  ]) {
    const reply = await request('SELECT 1', {}, undefined, { 'Accept-Encoding': accept });
    assert.equal(reply.headers['content-encoding'], expected, accept);
  }
}));

test('HTTP streams preserve the file, native block and HTTP compression order', () => withFormatServer(async (request) => {
  for (const buffered of [true, false]) {
    const settings = { compression: 'gzip', compress: '1', wait_end_of_query: buffered ? '1' : '0' };
    const { body, headers } = await request('SELECT number FROM numbers(70000)', settings, undefined, { 'Accept-Encoding': 'deflate' });
    assert.equal(headers['content-encoding'], 'deflate');
    assert.equal(headers['transfer-encoding'], buffered ? undefined : 'chunked');
    const result = gunzipSync(decodeCompressedBlocks(inflateSync(body), 1_000_000));
    assert.equal(result.toString(), Array.from({ length: 70000 }, (_, i) => i + '\n').join(''));
  }
}));

test('multipart external tables keep binary values and boundary-like text intact', () => withFormatServer(async (request) => {
  const headers = { 'Content-Type': 'multipart/form-data; boundary="upload"' };
  const form = (bytes) => Buffer.concat([
    Buffer.from('--upload\r\nContent-Disposition: form-data; name="items"; filename="items.bin"\r\n\r\n'),
    bytes, Buffer.from('\r\n--upload--\r\n'),
  ]);
  const sql = 'SELECT hex(s) FROM items';
  const settings = { items_structure: 's String', items_format: 'RowBinary' };
  for (const value of [Buffer.from('a--upload--b\r\n--upload-extra'), Buffer.from([255, 0, 192, 128])]) {
    const data = form(Buffer.concat([Buffer.of(value.length), value]));
    for (const zipped of [false, true]) {
      const reply = await request(sql, settings, zipped ? gzipSync(data) : data, zipped ? { ...headers, 'Content-Encoding': 'gzip' } : headers);
      assert.equal(reply.body.toString(), value.toString('hex').toUpperCase() + '\n');
    }
  }
  const incomplete = await request(sql, settings, form(Buffer.of(0)).subarray(0, -6), headers);
  assert.equal(incomplete.error, 33);
}));

test('settings of the URL choose the format, the compression and the rows of an answer', () => withFormatServer(async (request) => {
  const text = async (sql, settings) => (await request(sql, settings)).body.toString();
  assert.equal(await text("SELECT 1 AS a, 'x' AS b", { format: 'JSONEachRow' }), '{"a":1,"b":"x"}\n');
  assert.equal(await text('SELECT 1 AS a FORMAT CSV', { format: 'JSONEachRow' }), '{"a":1}\n');
  assert.equal(await text('SELECT 1 AS a', { format: 'JSONEachRow', default_format: 'CSV' }), '{"a":1}\n');
  assert.equal(await text('SELECT number FROM numbers(5)', { limit: '2', offset: '1' }), '1\n2\n');
  assert.equal(gunzipSync((await request('SELECT number FROM numbers(3)', { compression: 'gz' })).body).toString(), '0\n1\n2\n');
  assert.equal(zstdDecompressSync((await request('SELECT 1', { compression: 'zst' })).body).toString(), '1\n');
  assert.equal((await request('SELECT 1', { compression: 'nope' })).error, 48);
  assert.equal((await request('SELECT 1', { format: 'nope' })).error, 73);
}));

test('settings can follow the format of an INSERT when a setting allows it', () => withFormatServer(async (request) => {
  await request('CREATE TABLE t (a Int32, s String) ENGINE = Memory');
  const insert = (rest) => `INSERT INTO t FORMAT JSONEachRow SETTINGS input_format_skip_unknown_fields = 1, log_comment = 'it\\'s'${rest}`;
  assert.equal((await request(insert(' {"a":1,"z":2}'))).error, 27);
  const allowed = { allow_settings_after_format_in_insert: '1' };
  assert.equal((await request(insert(' {"a":1,"z":2}'), allowed)).error, undefined);
  assert.equal((await request(insert('\n{"a":2,"s":"SETTINGS x = 1"}'), allowed)).error, undefined);
  assert.equal((await request('INSERT INTO t FORMAT JSONEachRow {"a":3}', allowed)).error, undefined);
  assert.equal((await request('SELECT * FROM t ORDER BY a')).body.toString(), '1\t\n2\tSETTINGS x = 1\n3\t\n');
}));
