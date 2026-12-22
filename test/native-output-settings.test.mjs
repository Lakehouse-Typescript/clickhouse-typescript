import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, closeHttpServer, createHttpServer } from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { DynamicValue } from '../dist/storage/types.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-native-settings-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('Native output settings select JSON strings or flattened columns', async () => {
  await withEngine(async (engine) => {
    const query = "SELECT CAST('{\"a\":1,\"b\":2.0,\"c\":\"a/b\"}' AS JSON) AS j," +
      "CAST(if(number%2=1,'x','y') AS Dynamic) AS d FROM numbers(2)";
    const settings = [
      '',
      'output_format_native_write_json_as_string=1',
      'output_format_native_use_flattened_dynamic_and_json_serialization=1',
      'output_format_native_write_json_as_string=1,output_format_native_use_flattened_dynamic_and_json_serialization=1',
      'output_format_native_write_json_as_string=1,output_format_json_quote_64bit_integers=1',
    ];
    const server = createHttpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      for (const setting of settings) {
        const sql = query + (setting ? ' SETTINGS ' + setting : '');
        const bytes = encodeNativeBlock(await engine.execute(sql));
        const decoded = (await decodeNativeBlocks(bytes, 0))[0];
        assert.equal(decoded.rows.length, 2);
        assert.equal(decoded.rows[0].j.c, 'a/b');
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/', {
          method: 'POST', body: sql + ' FORMAT Native',
        });
        assert.equal(response.status, 200);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes, setting);
        if (binary) {
          const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT Native'],
            { timeout: 30_000 });
          assert.ifError(reference.error);
          assert.equal(reference.status, 0, reference.stderr.toString());
          assert.deepEqual(bytes, reference.stdout, setting);
        }
      }
    } finally {
      await closeHttpServer(server);
    }
  });
});

test('flattened Native Dynamic uses wide indexes for many types', async () => {
  const rows = Array.from({ length: 260 }, (_, index) => ({
    v: new DynamicValue('FixedString(' + (index + 1) + ')', Buffer.alloc(index + 1, 97)),
  }));
  rows.push({ v: new DynamicValue('Nothing', null) });
  const bytes = encodeNativeBlock({ columns: ['v'], columnTypes: ['Dynamic'], rows, kind: 'rows' }, {
    flattenedDynamicAndJson: true,
  });
  const decoded = (await decodeNativeBlocks(bytes, 0))[0].rows;
  assert.deepEqual(decoded, rows);
  if (binary) {
    const reference = spawnSync(binary, [
      'local', '--max_threads', '2', '--structure', 'v Dynamic', '--input-format', 'Native',
      '--file', '-', '--query', 'SELECT count() AS n,uniqExact(dynamicType(v)) AS types FROM table FORMAT JSONEachRow',
    ], { input: bytes, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual(JSON.parse(reference.stdout), { n: 261, types: 261 });
  }
});

test('Native JSON strings respect decimal formatting', async () => {
  await withEngine(async (engine) => {
    const query = "SELECT CAST('" + JSON.stringify({ a: 1.2 }) + "' AS JSON(a Decimal(10, 2))) AS j";
    for (const [setting, expected] of [
      ['', '{"a":1.2}'],
      [',output_format_decimal_trailing_zeros=1', '{"a":1.20}'],
    ]) {
      const sql = query + ' SETTINGS output_format_native_write_json_as_string=1' + setting;
      const bytes = encodeNativeBlock(await engine.execute(sql));
      assert.equal(bytes.subarray(-expected.length).toString(), expected);
      if (binary) {
        const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT Native'],
          { timeout: 30_000 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr.toString());
        assert.deepEqual(bytes, reference.stdout);
      }
    }
  });
});
