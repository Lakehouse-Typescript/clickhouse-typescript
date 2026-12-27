import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { formatResult } from '../dist/protocol/text-formats.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withFiles(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-file-'));
  const files = join(root, 'files');
  await mkdir(files);
  const store = new MergeTreeStore(join(root, 'data'));
  await store.open();
  const engine = new ClickHouseEngine(store, { userFilesPath: files });
  try {
    await run((sql, options) => engine.execute(sql, options), files, root);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

async function json(execute, sql, options) {
  const body = formatResult(await execute(sql, options), 'JSONEachRow', 0).body;
  return body.toString();
}

test('file tables read and append text formats with explicit structures', async () => {
  await withFiles(async (execute, files) => {
    for (const [extension, format] of [['csv', 'CSV'], ['tsv', 'TSV'], ['jsonl', 'JSONEachRow']]) {
      const target = "file('data." + extension + "', '" + format + "', 'id UInt32, s String')";
      await execute('INSERT INTO FUNCTION ' + target + " VALUES (1, 'a'), (2, 'b')");
      await execute('INSERT INTO FUNCTION ' + target + " SELECT toUInt32(3), 'c'");
      assert.equal(await json(execute, 'SELECT * FROM ' + target + ' ORDER BY id'),
        '{"id":1,"s":"a"}\n{"id":2,"s":"b"}\n{"id":3,"s":"c"}\n');
      await execute('INSERT INTO FUNCTION ' + target + " SETTINGS engine_file_truncate_on_insert=1 VALUES (4, 'd')");
      assert.equal(await json(execute, 'SELECT * FROM ' + target), '{"id":4,"s":"d"}\n');
      assert.ok((await readFile(join(files, 'data.' + extension))).length > 0);
    }
  });
});

test('compressed appends preserve existing frames and serialize concurrent inserts', async () => {
  await withFiles(async (execute, files) => {
    for (const extension of ['gz', 'lz4', 'zst']) {
      const path = 'rows.csv.' + extension;
      const target = `file('${path}', 'CSVWithNames', 'id UInt32')`;
      const insert = (n) => execute(`INSERT INTO FUNCTION ${target} VALUES (${n})`);
      await insert(1);
      const first = await readFile(join(files, path));
      await Promise.all([insert(2), insert(3), insert(4)]);
      assert.deepEqual((await readFile(join(files, path))).subarray(0, first.length), first);
      assert.deepEqual((await execute('SELECT * FROM ' + target + ' ORDER BY id')).rows.map(({ id }) => id), [1, 2, 3, 4]);
    }
  });
});

test('file tables infer schemas, expand globs, and expose virtual columns', async () => {
  await withFiles(async (execute, files) => {
    await writeFile(join(files, 'part1.csv'), 'id,name\n1,one\n2,two\n');
    await writeFile(join(files, 'part2.csv'), 'id,name\n3,three\n');
    await writeFile(join(files, 'rows.jsonl'), '{"x":1,"s":"a"}\n{"x":2,"s":null}\n');
    await writeFile(join(files, 'nested.jsonl'), '{"a":[1,2],"b":{"x":1}}\n');
    await mkdir(join(files, 'nested'));
    await writeFile(join(files, 'nested', 'part3.csv'), 'id,name\n4,four\n');
    const description = await execute("DESCRIBE file('part1.csv')");
    assert.deepEqual(description.rows.map(({ name, type }) => [name, type]), [
      ['id', 'Nullable(Int64)'], ['name', 'Nullable(String)'],
    ]);
    const result = await execute("SELECT id, name, _file, _size FROM file('part{1..2}.csv') ORDER BY id");
    assert.deepEqual(result.rows.map(({ id, name, _file }) => [id, name, _file]), [
      [1n, 'one', 'part1.csv'], [2n, 'two', 'part1.csv'], [3n, 'three', 'part2.csv'],
    ]);
    assert.ok(result.rows.every(({ _size }) => typeof _size === 'bigint'));
    const paths = await execute("SELECT id FROM file(['part1.csv', 'nested/part3.csv']) ORDER BY id");
    assert.deepEqual(paths.rows.map(({ id }) => id), [1n, 2n, 4n]);
    const recursive = await execute("SELECT id FROM file('**/part?.csv') ORDER BY id");
    assert.deepEqual(recursive.rows.map(({ id }) => id), [1n, 2n, 3n, 4n]);
    assert.equal(await json(execute, "SELECT * FROM file('rows.jsonl') ORDER BY x"),
      '{"x":1,"s":"a"}\n{"x":2,"s":null}\n');
    assert.equal(await json(execute, "SELECT * FROM file('nested.jsonl')"),
      '{"a":[1,2],"b":{"x":1}}\n');
  });
});

test('file tables round trip columnar formats and compressed files', async () => {
  await withFiles(async (execute) => {
    for (const [extension, format] of [
      ['parquet', 'Parquet'], ['arrow', 'Arrow'], ['arrows', 'ArrowStream'],
      ['csv.gz', 'CSV'], ['csv.lz4', 'CSV'], ['csv.zst', 'CSV'], ['csv.br', 'CSV'],
    ]) {
      const target = "file('data." + extension + "', '" + format + "', 'id UInt32, s Nullable(String)')";
      await execute('INSERT INTO FUNCTION ' + target + " VALUES (1, 'a'), (2, NULL)");
      const expected = '{"id":1,"s":"a"}\n{"id":2,"s":null}\n';
      assert.equal(await json(execute, 'SELECT * FROM ' + target + ' ORDER BY id'), expected);
      if (format !== 'CSV') {
        const inferred = await execute("DESCRIBE file('data." + extension + "')");
        assert.deepEqual(inferred.rows.map(({ name, type }) => [name, type]), [
          ['id', 'UInt32'], ['s', 'Nullable(String)'],
        ]);
        await assert.rejects(() => execute('INSERT INTO FUNCTION ' + target + " VALUES (3, 'c')"));
      } else {
        await execute('INSERT INTO FUNCTION ' + target + " VALUES (3, 'c')");
        assert.equal(await json(execute, 'SELECT * FROM ' + target + ' ORDER BY id'),
          expected + '{"id":3,"s":"c"}\n');
      }
    }
  });
});

test('file access is confined and requires the global FILE privilege', async () => {
  await withFiles(async (execute, files, root) => {
    await writeFile(join(root, 'outside.csv'), '9\n');
    await writeFile(join(files, 'inside.csv'), '1\n');
    await symlink(join(root, 'outside.csv'), join(files, 'link.csv'));
    await symlink(root, join(files, 'linkdir'));
    const structure = "', 'CSV', 'id UInt8')";
    for (const path of ['../outside.csv', join(root, 'outside.csv'), 'link.csv', 'linkdir/outside.csv']) {
      await assert.rejects(() => execute("SELECT * FROM file('" + path + structure));
      await assert.rejects(() => execute("INSERT INTO FUNCTION file('" + path + structure + ' VALUES (8)'));
    }
    assert.equal(await readFile(join(root, 'outside.csv'), 'utf8'), '9\n');
    assert.equal((await execute("SELECT * FROM file('missing.csv', 'CSV', 'id UInt8') SETTINGS engine_file_empty_if_not_exists=1")).rows.length, 0);
    await execute('CREATE USER reader');
    await assert.rejects(() => execute("SELECT * FROM file('inside.csv" + structure, { currentUser: 'reader' }));
    await execute('GRANT FILE ON *.* TO reader');
    assert.equal(await json(execute, "SELECT * FROM file('inside.csv" + structure, { currentUser: 'reader' }), '{"id":1}\n');
    await assert.rejects(() => execute('GRANT FILE ON default.some_table TO reader'));
  });
});

test('file tables interoperate with ClickHouse', { skip: !binary }, async () => {
  await withFiles(async (execute, files) => {
    const reference = (sql) => {
      const result = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql], {
        cwd: files, timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr.toString());
      return result.stdout.toString();
    };
    for (const [extension, format] of [
      ['csv', 'CSV'], ['csv.gz', 'CSV'], ['csv.lz4', 'CSV'], ['csv.zst', 'CSV'],
      ['parquet', 'Parquet'], ['arrow', 'Arrow'], ['arrows', 'ArrowStream'],
    ]) {
      const args = "'data." + extension + "', '" + format + "', 'id UInt32, s String'";
      if (format === 'CSV') {
        await execute('INSERT INTO FUNCTION file(' + args + ") VALUES (1, 'one')");
        await execute('INSERT INTO FUNCTION file(' + args + ") VALUES (2, 'two')");
      } else await execute('INSERT INTO FUNCTION file(' + args + ") VALUES (1, 'one'), (2, 'two')");
      assert.equal(reference('SELECT * FROM file(' + args + ') ORDER BY id FORMAT TSV'), '1\tone\n2\ttwo\n');
      reference("INSERT INTO FUNCTION file('reference." + extension + "', '" + format +
        "', 'id UInt32, s String') VALUES (3, 'three')");
      assert.equal(await json(execute, "SELECT * FROM file('reference." + extension + "', '" + format +
        "', 'id UInt32, s String')"), '{"id":3,"s":"three"}\n');
    }
  });
});
