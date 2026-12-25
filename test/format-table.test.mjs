import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { formatResult } from '../dist/protocol/text-formats.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-format-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run((sql, options) => engine.execute(sql, options));
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

async function output(execute, sql, options) {
  return formatResult(await execute(sql, options), 'JSONEachRow', 0).body.toString();
}

test('heredocs preserve text and delimiters', async () => {
  await withEngine(async (execute) => {
    assert.equal((await execute("SELECT $tag$hello \\n 'world' $other$ $tag$ AS s")).rows[0].s,
      "hello \\n 'world' $other$ ");
    assert.equal((await execute('SELECT $$first\nsecond$$ AS s')).rows[0].s, 'first\nsecond');
    assert.equal((await execute('SELECT $1$abc$1$ AS s')).rows[0].s, 'abc');
  });
});

test('format tables parse explicit and inferred data', async () => {
  await withEngine(async (execute) => {
    const sql = 'SELECT * FROM format(CSV, \'id UInt8, s String\', $$1,hello\n2,world\n$$) AS t WHERE id > 1';
    assert.equal(await output(execute, sql), '{"id":2,"s":"world"}\n');
    assert.equal(await output(execute, "SELECT * FROM format(JSONEachRow, concat('{\"a\":', '1}'))"),
      '{"a":1}\n');
    assert.equal(await output(execute, 'SELECT * FROM format($$id,name\n1,A\n2,B\n$$) ORDER BY id'),
      '{"id":1,"name":"A"}\n{"id":2,"name":"B"}\n');
    assert.equal(await output(execute, "SELECT * FROM format('Values', 'id UInt8, s String', $$(1,'a'),(2,'b')$$)"),
      '{"id":1,"s":"a"}\n{"id":2,"s":"b"}\n');
    assert.equal(await output(execute, 'SELECT * FROM format(JSONCompactEachRowWithNames, $$["id","s"]\n[1,"a"]\n[2,"b"]\n$$)'),
      '{"id":1,"s":"a"}\n{"id":2,"s":"b"}\n');
    assert.equal(await output(execute, 'SELECT * FROM format(JSONCompactEachRowWithNamesAndTypes, $$["id"]\n["UInt8"]\n[3]\n$$)'),
      '{"id":3}\n');
    assert.deepEqual((await execute("DESCRIBE format($$(1,'a'),(2,'b')$$)")).rows.map(({ name, type }) => [name, type]),
      [['c1', 'Nullable(Int64)'], ['c2', 'Nullable(String)']]);
    assert.equal(await output(execute, "SELECT * FROM format('CSV', 'id UInt8', {data:String})", {
      queryParameters: { data: '1\\n2\\n' },
    }), '{"id":1}\n{"id":2}\n');
    assert.equal((await execute("SELECT * FROM format('CSV', 'id UInt8', '')")).rows.length, 0);
    await assert.rejects(() => execute("SELECT * FROM format('CSV', 'id UInt8', toString(number))"));
    await assert.rejects(() => execute("SELECT * FROM format('CSV', 'id UInt8', 'bad')"));
    await assert.rejects(() => execute("INSERT INTO FUNCTION format('CSV', 'id UInt8', '1') VALUES (2)"));
  });
});

test('format tables agree with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (execute) => {
    const queries = [
      'SELECT * FROM format($$ {"a":1,"b":"x"}\n{"a":2,"b":"y"} $$)',
      'SELECT * FROM format(CSV, \'id UInt8, s String\', $$1,hello\n2,world\n$$)',
      'SELECT * FROM format($$id\tname\n1\tA\n2\tB\n$$)',
      "SELECT * FROM format('Values', 'id UInt8, s String', $$(1,'a'),(2,'b')$$)",
      'SELECT * FROM format(JSONCompactEachRowWithNames, $$["id","s"]\n[1,"a"]\n[2,"b"]\n$$)',
      "DESCRIBE format($$(1,'a'),(2,'b')$$)",
    ];
    for (const sql of queries) {
      const result = spawnSync(binary, ['local', '--max_threads', '2', '-q', sql + ' FORMAT JSONEachRow'], {
        timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr.toString());
      if (sql.startsWith('DESCRIBE')) {
        const reference = result.stdout.toString().trim().split('\n').map((line) => JSON.parse(line));
        const ours = (await execute(sql)).rows;
        assert.deepEqual(ours.map(({ name, type }) => [name, type]), reference.map(({ name, type }) => [name, type]));
      } else assert.equal(await output(execute, sql), result.stdout.toString());
    }
  });
});
