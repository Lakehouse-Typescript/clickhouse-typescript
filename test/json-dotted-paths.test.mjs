import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-json-dots-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('native JSON dotted paths, literal keys, and overlapping values survive storage and binary formats', async () => {
  await withEngine(async (engine, root) => {
    const document = '{"a":2,"a.b":1,"a.c":3,"x.y":4}';
    const select = "SELECT toJSONString(j) AS json,toString(j) AS text,dynamicType(j.a) AS a," +
      "dynamicType(j.a.b) AS b,dynamicType(j['a.b']) AS bracket FROM ";
    const source = '(SELECT CAST(' + quote(document) + ' AS JSON) AS j)';
    const expanded = '{"a":2,"a":{"b":1,"c":3},"x":{"y":4}}';
    const expected = { json: expanded, text: expanded, a: 'Int64', b: 'Int64', bracket: 'Int64' };
    assert.deepEqual((await engine.execute(select + source)).rows[0], expected);
    await assert.rejects(engine.execute("SELECT CAST('{\"a.b\":1,\"a\":{\"b\":2}}' AS JSON)"), /Duplicate path/);
    assert.equal((await engine.execute(
      "SELECT toJSONString(CAST('{\"a.b\":1,\"a\":{\"b\":2}}' AS JSON)) AS json " +
      'SETTINGS type_json_skip_duplicated_paths=1',
    )).rows[0].json, '{"a":{"b":1}}');

    await engine.execute('CREATE TABLE events (id UInt8,j JSON) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO events VALUES (1,' + quote(document) + ')');
    await engine.execute('INSERT INTO events SETTINGS json_type_escape_dots_in_keys=1 VALUES (2,' + quote(document) + ')');
    await engine.execute('OPTIMIZE TABLE events FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const restored = new ClickHouseEngine(reopened);
    assert.deepEqual((await restored.execute(select + '(SELECT j FROM events WHERE id=1)')).rows[0], expected);
    const literal = '{"a":2,"a.b":1,"a.c":3,"x.y":4}';
    assert.deepEqual((await restored.execute(select + '(SELECT j FROM events WHERE id=2) ' +
      'SETTINGS json_type_escape_dots_in_keys=1')).rows[0], {
      json: literal, text: literal, a: 'Int64', b: 'None', bracket: 'Int64',
    });
    const result = await restored.execute('SELECT j FROM events WHERE id=1');
    const native = (await decodeNativeBlocks(encodeNativeBlock(result), 0))[0];
    const rowBinary = decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result);
    await restored.execute('CREATE TABLE imported (j JSON) ENGINE=MergeTree ORDER BY tuple()');
    for (const rows of [native.rows, rowBinary]) await restored.executeNativeInsert('INSERT INTO imported FORMAT Native', rows);
    assert.deepEqual((await restored.execute(select + 'imported')).rows, [expected, expected]);
  });
});

test('typed scalar paths retain nested values alongside a repeated literal key', async () => {
  await withEngine(async (engine) => {
    const cases = [
      ['{"a":{"x":1},"a":3}', '', '{"a":3,"a":{"x":1}}'],
      ['{"a":3,"a":{"x":1}}', '', '{"a":3,"a":{"x":1}}'],
      ['{"a":null,"a":{"x":1}}', '', '{"a":0,"a":{"x":1}}'],
      ['{"a":{"x":1},"a":"bad"}', 'type_json_skip_invalid_typed_paths=1', '{"a":0,"a":{"x":1}}'],
      ['{"a":"bad","a":{"x":1}}', 'type_json_skip_invalid_typed_paths=1', '{"a":0,"a":{"x":1}}'],
    ];
    for (const [document, settings, expected] of cases) {
      const sql = 'SELECT toJSONString(CAST(' + quote(document) + ' AS JSON(a UInt8))) AS json' +
        (settings ? ' SETTINGS ' + settings : '');
      assert.equal((await engine.execute(sql)).rows[0].json, expected);
      if (binary) {
        const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow'],
          { input: '', encoding: 'utf8', timeout: 30_000 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr);
        assert.equal(JSON.parse(reference.stdout).json, expected);
      }
    }
  });
});

test('native JSON dotted paths agree with ClickHouse', { skip: !binary }, async () => {
  const documents = [
    '{"a.b":1,"a":{"c":2},"x.y.z":3}',
    '{"a.b":1,"a":{"b":2}}',
    '{"a":2,"a.b":1,"a.c":3}',
    '{"a..b":1,".x":2,"x.":3}',
    '{"arr":[{"a.b":1}],"a.b":{"c.d":2}}',
    '{"a%2Eb":1,"A%2eB":2,"p%25q":3}',
    '{"a":1,"a":2}',
    '{"a":{"b":1},"a":{"c":2}}',
    '{"a":2,"a":{"b":1}}',
  ];
  await withEngine(async (engine) => {
    for (const document of documents) {
      for (const settings of [
        '', 'json_type_escape_dots_in_keys=1', 'type_json_skip_duplicated_paths=1',
        'type_json_allow_duplicated_key_with_literal_and_nested_object=0',
      ]) {
        const sql = 'SELECT toJSONString(j) AS json,toString(j) AS text FROM (SELECT CAST(' +
          quote(document) + ' AS JSON) AS j)' + (settings ? ' SETTINGS ' + settings : '');
        const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow'], {
          encoding: 'utf8', timeout: 30_000,
        });
        assert.ifError(reference.error);
        if (reference.status !== 0) {
          await assert.rejects(engine.execute(sql), /Duplicate path/);
        } else {
          assert.deepEqual((await engine.execute(sql)).rows[0], JSON.parse(reference.stdout), sql);
        }
      }
    }
  });
});

test('JSON path access follows the query dot setting', { skip: !binary }, async () => {
  const document = '{"a.b":1,"a":{"c":2},"p%2Eq":3}';
  await withEngine(async (engine) => {
    for (const escapeDots of [0, 1]) {
      const sql = "SELECT dynamicType(j.a.b) AS nested,dynamicType(j['a.b']) AS bracket," +
        "dynamicType(j.`a.b`) AS quoted,dynamicType(j['p.q']) AS literal," +
        "dynamicType(j['p%2Eq']) AS encoded,toJSONString(j) AS json FROM (SELECT CAST(" +
        quote(document) + ' AS JSON) AS j) SETTINGS json_type_escape_dots_in_keys=' + escapeDots;
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow'], {
        encoding: 'utf8', timeout: 30_000,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual((await engine.execute(sql)).rows[0], JSON.parse(reference.stdout));
    }
  });
});
