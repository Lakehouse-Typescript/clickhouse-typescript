import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';
import { withFormatServer } from './helpers/format-server.mjs';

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
