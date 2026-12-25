import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { describeError } from '../dist/error-classification.js';

async function withFiles(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-file-function-'));
  try {
    const files = join(root, 'files');
    await mkdir(join(files, 'sub'), { recursive: true });
    await writeFile(join(files, 'a.txt'), 'hello\n');
    await writeFile(join(files, 'b.bin'), Buffer.from([0xff, 0x00, 0x41]));
    await writeFile(join(files, 'empty'), '');
    await writeFile(join(files, 'sub', 'x.txt'), 'x');
    await writeFile(join(root, 'secret'), 'secret');
    await symlink(join(root, 'secret'), join(files, 'outside'));
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    await run(new ClickHouseEngine(store, { userFilesPath: files }));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('file reads files from user_files', () => withFiles(async (engine) => {
  // The expected values come from ClickHouse 26.10.2.103.
  for (const [expression, type, value] of [
    ["file('a.txt')", 'String', 'hello\n'],
    ["hex(file('b.bin'))", 'String', 'FF0041'],
    ["file('empty')", 'String', ''],
    ["file('sub/x.txt')", 'String', 'x'],
    ["file('sub/../a.txt')", 'String', 'hello\n'],
    ["file(materialize('a.txt'))", 'String', 'hello\n'],
    ["file('nofile', 'd')", 'String', 'd'],
    ["file('nofile', NULL)", 'Nullable(String)', null],
    ["file('', 'd')", 'String', 'd'],
    ["file('../secret', 'd')", 'String', 'd'],
    ["file('/etc/passwd', 'd')", 'String', 'd'],
  ]) {
    const { rows } = await engine.execute(`SELECT toTypeName(${expression}) AS type, ${expression} AS value`);
    assert.deepEqual({ ...rows[0] }, { type, value }, expression);
  }
  const { rows } = await engine.execute("SELECT file(if(number = 1, 'a.txt', 'sub/x.txt')) AS text FROM numbers(2)");
  assert.deepEqual(rows.map((row) => row.text), ['x', 'hello\n']);
}));

test('file does not leave user_files', () => withFiles(async (engine) => {
  for (const [expression, name, message] of [
    ["file('../secret')", 'DATABASE_ACCESS_DENIED', 'File is not inside '],
    ["file('/etc/passwd')", 'DATABASE_ACCESS_DENIED', 'File is not inside '],
    ["file('nofile')", 'FILE_DOESNT_EXIST', 'errno: 2, strerror: No such file or directory'],
    ["file('sub')", 'CANNOT_READ_FROM_FILE_DESCRIPTOR', 'errno: 21, strerror: Is a directory'],
    ['file(1)', 'ILLEGAL_TYPE_OF_ARGUMENT',
      "A value of illegal type was provided as 1st argument 'path' to function 'file'. Expected: String, got: UInt8"],
    ["file('a.txt', 1)", 'ILLEGAL_TYPE_OF_ARGUMENT',
      "A value of illegal type was provided as 2nd argument 'default' to function 'file'. Expected: String or Null, got: UInt8"],
  ]) {
    await assert.rejects(engine.execute(`SELECT ${expression}`), (error) => {
      const actual = describeError(error);
      assert.equal(actual.name, name, `${expression}: ${actual.message}`);
      assert.ok(actual.message.includes(message), `${expression}: ${actual.message}`);
      return true;
    });
  }
  // The real server follows links that leave the directory. This engine refuses them, like its file table function.
  await assert.rejects(engine.execute("SELECT file('outside')"), (error) => describeError(error).name === 'DATABASE_ACCESS_DENIED');
}));
