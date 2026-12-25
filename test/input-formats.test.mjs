import assert from 'node:assert/strict';
import test from 'node:test';
import { splitInsertText } from '../dist/protocol/formats/input/insert-text.js';
import { fixtureBytes, formatFixture, sqlBytes, withFormatServer } from './helpers/format-server.mjs';

// The expected results in the fixtures come from ClickHouse 26.10.2.103. Cases without a structure infer the schema.
test('input formats read what ClickHouse reads', { timeout: 300_000 }, async () => {
  const cases = await formatFixture('input-formats.json');
  await withFormatServer(async (request) => {
    for (const { format, structure, settings, input, output, error } of cases) {
      const schema = structure === '' ? '' : `${sqlBytes(Buffer.from(structure))}, `;
      const name = `${format} (${structure}) ${JSON.stringify(settings ?? {})} ${JSON.stringify(input)}`;
      const response = await request(`SELECT * FROM format(${format}, ${schema}${sqlBytes(fixtureBytes(input))}) ` +
        `FORMAT ${structure === '' ? 'TSVWithNamesAndTypes' : 'JSONCompactEachRow'}`, settings);
      assert.equal(response.error, error, `${name}: ${response.body.toString().slice(0, 300)}`);
      if (error === undefined) assert.equal(response.body.toString('latin1'), fixtureBytes(output).toString('latin1'), name);
    }
  });
});

test('INSERT reads inline data, request bodies and defaults', { timeout: 120_000 }, async () => {
  const cases = await formatFixture('insert-formats.json');
  await withFormatServer(async (request) => {
    for (const { columns, sql, data, settings, rows, error } of cases) {
      const statement = fixtureBytes(sql);
      const name = `${columns}: ${statement.toString()} ${JSON.stringify(data ?? '')}`;
      await request('DROP TABLE IF EXISTS t');
      assert.equal((await request(`CREATE TABLE t (${columns}) ENGINE = Memory`)).error, undefined, name);
      const inserted = data === undefined
        ? await request(statement, settings) : await request(statement.toString(), settings, fixtureBytes(data));
      assert.equal(inserted.error, error, `${name}: ${inserted.body.toString().slice(0, 300)}`);
      if (error !== undefined) continue;
      const stored = await request('SELECT * FROM t FORMAT TSV');
      assert.equal(stored.body.toString('latin1'), fixtureBytes(rows).toString('latin1'), name);
    }
  });
});

test('formats that need schemas or large libraries are refused', async () => {
  await withFormatServer(async (request) => {
    await request('CREATE TABLE t (a UInt8) ENGINE = Memory');
    for (const format of ['Protobuf', 'ProtobufSingle', 'ORC', 'CapnProto', 'AvroConfluent']) {
      const response = await request(`INSERT INTO t FORMAT ${format}`, {}, Buffer.from('abc'));
      assert.equal(response.error, 48, format);
    }
    assert.equal((await request('INSERT INTO t FORMAT Hash', {}, Buffer.from('abc'))).error, 85);
    assert.equal((await request('INSERT INTO t FORMAT Nope', {}, Buffer.from('abc'))).error, 73);
    assert.equal((await request('SELECT count() FROM t')).body.toString(), '0\n');
  });
});

test('the INSERT text is split at its format', () => {
  const split = (text) => {
    const result = splitInsertText(Buffer.from(text));
    return result && [result.format, result.data.toString()];
  };
  assert.deepEqual(split('INSERT INTO t FORMAT CSV\n1,2\n'), ['CSV', '1,2\n']);
  assert.deepEqual(split('/* FORMAT TSV */ INSERT INTO `FORMAT x` (`format`) -- FORMAT q\n FORMAT CSV 1'), ['CSV', '1']);
  assert.equal(split("SELECT 'INSERT INTO t FORMAT CSV 1'"), undefined);
  assert.deepEqual(split('INSERT INTO t VALUES (1)'), ['Values', ' (1)']);
  assert.deepEqual(split('INSERT INTO values (`values`) VALUES (1)'), ['Values', ' (1)']);
  assert.equal(split('INSERT INTO t SELECT 1'), undefined);
});
