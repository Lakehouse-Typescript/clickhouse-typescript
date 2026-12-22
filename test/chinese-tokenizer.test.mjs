import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { chineseTextTokens } from '../dist/storage/chinese-tokenizer.js';

async function withStore(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-chinese-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const query = "SELECT tokens('南京市长江大桥','chinese') AS coarse, " +
  "tokens('南京市长江大桥','chinese','fine_grained') AS fine, " +
  "tokens('3.14 iPhone6s H2O，世界','chinese') AS mixed, " +
  "tokens('南京市','chinese(fine_grained)') AS named";

test('Chinese tokenizers use dictionary and HMM segmentation', async () => {
  await withStore(async (engine) => {
    assert.deepEqual((await engine.execute(query)).rows, [{
      coarse: ['南京市', '长江大桥'],
      fine: ['南京', '南京市', '京市', '市长', '长江', '长江大桥', '大桥'],
      mixed: ['3.14', '14', 'iPhone6s', 'H2O', '世界'],
      named: ['南京', '南京市', '京市'],
    }]);
    for (const sql of [
      "SELECT tokens('abc','chinese','bad')", "SELECT tokens('abc','chinese',1)",
      "SELECT tokens('abc','chinese(fine_grained)','coarse_grained')",
    ]) await assert.rejects(engine.execute(sql), sql);
  });
});

test('Chinese tokenization preserves byte ranges for malformed UTF-8', () => {
  const input = Buffer.from('ff8061e08080f4908080', 'hex');
  const hexTokens = (granularity) => chineseTextTokens(input, granularity).map((token) => token.toString('hex'));
  assert.deepEqual(hexTokens('coarse_grained'), ['ff80', '61', 'e08080f4908080']);
  assert.deepEqual(hexTokens('fine_grained'), ['ff', '80', '61', 'e0', '80', '80', 'f4', '90', '80', '80']);
});

test('Chinese text indexes retain granularity after reopening', async () => {
  await withStore(async (engine, root) => {
    await engine.execute("CREATE TABLE t (id UInt32,s String, " +
      "INDEX ix s TYPE text(tokenizer=chinese(fine_grained))) " +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
    await engine.execute("INSERT INTO t VALUES (1,'南京市长江大桥'),(2,'北京清华大学')," +
      "(3,'上海东方明珠'),(4,'广州南沙')");
    const select = "SELECT id FROM t WHERE hasAnyTokens(s,'南京') ORDER BY id";
    const result = await engine.execute(select);
    assert.deepEqual(result.rows, [{ id: 1 }]);
    assert.equal(result.statistics.rowsRead, 2);
    assert.deepEqual((await engine.execute("SELECT id FROM t WHERE hasAllTokens(s,['长江','大桥'])")).rows, [{ id: 1 }]);
    const reopened = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopened.open();
    assert.deepEqual((await new ClickHouseEngine(reopened).execute(select)).rows, [{ id: 1 }]);
  });
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('Chinese tokenization matches ClickHouse', { skip: !binary }, async () => {
  const reference = spawnSync(binary, ['local', '--query', query + ' FORMAT JSONEachRow'],
    { encoding: 'utf8', timeout: 30000 });
  assert.equal(reference.status, 0, reference.stderr);
  await withStore(async (engine) => {
    assert.deepEqual((await engine.execute(query)).rows, [JSON.parse(reference.stdout)]);
  });
});
