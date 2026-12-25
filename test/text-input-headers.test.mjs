import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-text-headers-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('CSV and TSV headers honor mapping and type settings', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (n UInt64,s String) ENGINE=Memory');
    await engine.execute('INSERT INTO t FORMAT TabSeparatedWithNamesAndTypes', {
      inputData: 's\tn\textra\nString\tUInt64\tString\nhello\t42\tignored\n',
    });
    await engine.execute('INSERT INTO t SETTINGS input_format_with_types_use_header=0 FORMAT CSVWithNamesAndTypes', {
      inputData: '"s","n"\n"String","UInt8"\n"world",43\n',
    });
    await engine.execute('INSERT INTO t SETTINGS input_format_with_types_use_header=0 FORMAT TSVWithNamesAndTypes', {
      inputData: 'n\ts\nUInt8\n45\tshort\n',
    });
    await engine.execute('INSERT INTO t FORMAT CSVWithNames', { inputData: '"s"\n"only"\n' });
    await engine.execute('INSERT INTO t (n) FORMAT TSVWithNames', { inputData: 'n\ts\n44\tignored\n' });
    assert.deepEqual((await engine.execute('SELECT n,s FROM t')).rows, [
      { n: 42n, s: 'hello' }, { n: 43n, s: 'world' }, { n: 45n, s: 'short' },
      { n: 0n, s: 'only' }, { n: 44n, s: '' },
    ]);
    await assert.rejects(engine.execute('INSERT INTO t SETTINGS input_format_skip_unknown_fields=0 FORMAT TSVWithNames', {
      inputData: 'extra\nx\n',
    }), /Unknown field found in format header: 'extra' at position 0/);
    await assert.rejects(engine.execute('INSERT INTO t FORMAT CSVWithNamesAndTypes', {
      inputData: '"n"\n"UInt8"\n1\n',
    }), /Type of 'n' must be UInt64, not UInt8/);
    await engine.execute('CREATE TABLE u (a String,b String) ENGINE=Memory');
    await engine.execute('INSERT INTO u SETTINGS input_format_with_names_use_header=0 FORMAT TSVWithNames', {
      inputData: 'b\ta\nfirst\tsecond\n',
    });
    assert.deepEqual((await engine.execute('SELECT * FROM u')).rows, [{ a: 'first', b: 'second' }]);
  });
});

test('CSV and TSV header inputs agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (n UInt64,s String) ENGINE=Memory');
    const cases = [
      ['TabSeparatedWithNamesAndTypes', 's\tn\textra\nString\tUInt64\tString\nhello\t42\tx\n', '', []],
      ['CSVWithNamesAndTypes', '"s","n","extra"\n"String","UInt64","String"\n"hello",42,"x"\n', '', []],
      ['CSVWithNamesAndTypes', '"s","n"\n"String","UInt8"\n"hello",42\n',
        ' SETTINGS input_format_with_types_use_header=0', ['--input_format_with_types_use_header', '0']],
      ['TabSeparatedWithNamesAndTypes', 'n\ts\nUInt8\n42\thello\n',
        ' SETTINGS input_format_with_types_use_header=0', ['--input_format_with_types_use_header', '0']],
      ['TabSeparatedWithNames', 's\nhello\n', '', []],
    ];
    for (const [format, input, settings, options] of cases) {
      await engine.execute('TRUNCATE TABLE t');
      await engine.execute('INSERT INTO t' + settings + ' FORMAT ' + format, { inputData: input });
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '1', '--structure', 'n UInt64,s String', '--input-format', format,
        ...options, '--query', 'SELECT * FROM table FORMAT JSONCompactEachRow',
      ], { input, encoding: 'utf8', timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const rows = (await engine.execute('SELECT n,s FROM t')).rows.map(({ n, s }) => [n, s]);
      assert.deepEqual(rows, reference.stdout.trim().split('\n').map((line) => {
        const [n, s] = JSON.parse(line);
        return [BigInt(n), s];
      }), format);
    }
  });
});
