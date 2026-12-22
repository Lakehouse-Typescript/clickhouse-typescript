import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-key-values-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function native(sql, check = true) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--query', sql], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  if (check) assert.equal(result.status, 0, result.stderr.toString());
  return result;
}

function sqlBytes(value) {
  return "unhex('" + Buffer.from(value).toString('hex') + "')";
}

test('key-value extraction preserves order, duplicates and quoted delimiters', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      `SELECT mapFromString('a:1,a:2,"b c":"x,y",ignored') AS pairs,
       extractKeyValuePairs('a=1&b=2','=', '&') AS custom,
       extractKeyValuePairsWithEscaping(${sqlBytes('a:"one\\"two",b:three')}) AS escaped`,
    );
    assert.deepEqual(result.rows[0], {
      pairs: [['a', '1'], ['a', '2'], ['b c', 'x,y']],
      custom: [['a', '1'], ['b', '2']],
      escaped: [['a', 'one"two'], ['b', 'three']],
    });
  });
});

test('key-value extraction agrees with ClickHouse across quoting and byte cases', { skip: !binary }, async () => {
  const inputs = [
    'a:1,a:2,"b c":"x,y",ignored', 'noise a: b:2;broken;z:', '""::x,abc"key":v',
    'name"abc:5', 'name"abc":5', 'a:before"after"trailing,b:2',
    'a:"unterminated', 'a:1\\x:0,b:2', 'a:1\\x0G,b:2',
    'a:"one\\"two",b:three', 'a:foo\\nbar,b:foo\\%bar',
    'a:one\\Ntwo,b:two\\0three', 'a:1\\', '\\a:1,\\b:2',
    Buffer.from([97, 58, 0xff, 44, 98, 58, 0x80]),
    'ключ:значение,ключ:другой', '',
  ];
  const expressions = [];
  for (const input of inputs) {
    for (const fn of ['extractKeyValuePairs', 'extractKeyValuePairsWithEscaping']) {
      expressions.push(fn + '(' + sqlBytes(input) + ')');
      for (const strategy of ['INVALID', 'ACCEPT', 'PROMOTE']) {
        expressions.push(fn + '(' + sqlBytes(input) + ",':',' ,;','" + '"' + "','" + strategy + "')");
      }
    }
  }
  expressions.push("mapFromString('a:1,b:2')", "str_to_map('a:1,b:2')",
    "extractKeyValuePairs(CAST(NULL AS Nullable(String)))", 'extractKeyValuePairs(NULL)',
    "extractKeyValuePairs('a=1&b=2','=', '&')", "extractKeyValuePairs('a:1',toNullable(':'))");
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 8) {
      const batch = expressions.slice(offset, offset + 8);
      const sql = 'SELECT ' + batch.flatMap((expr, i) =>
        ['toTypeName(' + expr + ') AS t' + i, expr + ' AS v' + i]).join(',');
      const expected = native(sql + ' FORMAT RowBinary').stdout;
      assert.equal(encodeRowBinary(await engine.execute(sql), 'RowBinary').toString('hex'),
        expected.toString('hex'), batch.join('\n'));
    }
  });
});

test('key-value extraction validates controls and applies the pair limit', async () => {
  await withEngine(async (engine) => {
    for (const expr of [
      "extractKeyValuePairs('a:1','::')", "extractKeyValuePairs('a:1',':',':')",
      "extractKeyValuePairs('a:1',':',',','\"','unknown')",
      "extractKeyValuePairs('a:1',':','123456789')",
      "extractKeyValuePairsWithEscaping('a:1',':','\\\\')",
      "extractKeyValuePairs('a:1',1)",
    ]) {
      await assert.rejects(engine.execute('SELECT ' + expr), undefined, expr);
      if (binary) assert.notEqual(native('SELECT ' + expr, false).status, 0, expr);
    }
    const query = "SELECT extractKeyValuePairs('a:1,b:2') AS pairs";
    await assert.rejects(engine.execute(query + ' SETTINGS extract_key_value_pairs_max_pairs_per_row=1'));
    assert.deepEqual((await engine.execute(query + ' SETTINGS extract_key_value_pairs_max_pairs_per_row=0')).rows,
      [{ pairs: [['a', '1'], ['b', '2']] }]);
  });
});
