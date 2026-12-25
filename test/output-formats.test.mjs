import assert from 'node:assert/strict';
import test from 'node:test';
import { ByteSink } from '../dist/protocol/formats/sink.js';
import { fixtureBytes, formatFixture, withFormatServer } from './helpers/format-server.mjs';

// The expected bytes in the fixture come from ClickHouse 26.10.2.103.
test('every output format writes the bytes of ClickHouse', { timeout: 300_000 }, async () => {
  const { queries, cases } = await formatFixture('output-formats.json');
  await withFormatServer(async (request) => {
    for (const { query, format, settings, type, error, ...expected } of cases) {
      const name = `${format} ${query} ${JSON.stringify(settings ?? {})}`;
      const response = await request(`${queries[query]} FORMAT ${format}`, { output_format_write_statistics: 0, ...settings });
      assert.equal(response.error, error, name);
      if (error !== undefined) continue;
      assert.equal(response.type, type, name);
      const body = format.endsWith('WithProgress')
        ? Buffer.from(response.body.toString().replace(/^\{"progress".*\n/gm, '')) : response.body;
      const bytes = fixtureBytes(expected);
      if (!body.equals(bytes)) assert.equal(body.toString('latin1'), bytes.toString('latin1'), name);
    }
  });
});

test('format names ignore case and unknown names get suggestions', async () => {
  await withFormatServer(async (request) => {
    const response = await request('SELECT 1 AS a FORMAT jsonEACHrow');
    assert.equal(response.body.toString(), '{"a":1}\n');
    assert.equal(response.type, 'application/x-ndjson; charset=UTF-8');
    assert.equal(response.headers['x-clickhouse-format'], 'jsonEACHrow');
    const unknown = await request('SELECT 1 FORMAT Nope');
    assert.equal(unknown.error, 73);
    assert.match(unknown.body.toString(), /Unknown format Nope\. Maybe you meant: \['One','Npy'\]/);
    for (const format of ['Protobuf', 'ORC', 'CapnProto']) {
      assert.equal((await request(`SELECT 1 AS a FORMAT ${format}`)).error, 48, format);
    }
  });
});

test('system.formats lists the formats with their content types', async () => {
  await withFormatServer(async (request) => {
    const response = await request(`SELECT name, is_input, is_output, content_type FROM system.formats
      WHERE name IN ('CSV', 'Hash', 'Regexp', 'JSON', 'MsgPack') ORDER BY name FORMAT TSV`);
    assert.equal(response.body.toString(), 'CSV\t1\t1\ttext/csv; charset=UTF-8; header=absent\n' +
      'Hash\t0\t1\ttext/plain; charset=UTF-8\nJSON\t1\t1\tapplication/json; charset=UTF-8\n' +
      'MsgPack\t1\t1\tapplication/octet-stream\nRegexp\t1\t0\t\n');
  });
});

test('the byte sink hands over complete chunks', () => {
  const chunks = [];
  const sink = new ByteSink((chunk) => chunks.push(chunk));
  const line = 'x'.repeat(1000) + '\n';
  for (let row = 0; row < 3000; row += 1) {
    sink.ascii(line);
    sink.boundary();
  }
  sink.flush();
  assert.ok(chunks.length > 1);
  assert.equal(Buffer.concat(chunks).toString(), line.repeat(3000));
});
