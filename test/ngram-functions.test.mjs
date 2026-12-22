import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const names = ['ngramDistance', 'ngramDistanceCaseInsensitive', 'ngramDistanceUTF8', 'ngramDistanceCaseInsensitiveUTF8',
  'ngramSearch', 'ngramSearchCaseInsensitive', 'ngramSearchUTF8', 'ngramSearchCaseInsensitiveUTF8'];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ngram-'));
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

function native(sql, expectError = false) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '-q', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  if (expectError) assert.notEqual(result.status, 0);
  else assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('n-gram distance and search use the reference gram widths and hashes', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT toTypeName(ngramDistance('a','b')) AS type,ngramDistance('ab','cd') AS short," +
      "ngramDistance('ClickHouse','ClickHouses') AS distance,ngramSearch('abcdefgh','abcd') AS found," +
      "ngramSearch('abcd','abcdefgh') AS partial,ngramSearch('','abc') AS empty," +
      "ngramDistance('r]ZM','Wz*k') AS collision,ngramDistanceUTF8('c你你','cbb') AS unicode_collision," +
      "ngramDistanceCaseInsensitiveUTF8('ÉéÉ','éÉé') AS folded,ngramDistance(NULL,1) AS n",
    );
    assert.deepEqual(result.rows, [{ type: 'Float32', short: 0, distance: Math.fround(1 / 15), found: 1,
      partial: Math.fround(1 - Math.fround(4 / 5)), empty: 1, collision: 0, unicode_collision: 0, folded: 0, n: null }]);
    await assert.rejects(engine.execute("SELECT ngramDistance('abc',1)"));
    await assert.rejects(engine.execute("SELECT ngramSearch(toFixedString('a',2),'abc')"));
  });
});

test('n-gram size limits distinguish constant and materialized columns', async () => {
  await withEngine(async (engine) => {
    const long = "'" + 'a'.repeat(32769) + "'";
    const queries = [
      ["ngramDistance(" + long + ",'abc')", 1],
      ["ngramSearch(materialize(" + long + "),'abc')", 0],
      ["ngramDistance('abc',materialize(" + long + "))", 1],
      ["ngramSearch(materialize('abc'),materialize(" + long + "))", 0],
    ];
    for (const [expression, expected] of queries) {
      const sql = 'SELECT ' + expression + ' AS v';
      assert.deepEqual((await engine.execute(sql)).rows, [{ v: expected }]);
      if (binary) assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
    }
    for (const expression of ["ngramDistance('abc'," + long + ')',
      "ngramSearch(" + long + ",materialize('abc'))"]) {
      const sql = 'SELECT ' + expression;
      await assert.rejects(engine.execute(sql));
      if (binary) native(sql, true);
    }
  });
});

test('n-gram variants agree with ClickHouse on Unicode and byte strings', { skip: !binary }, async () => {
  let seed = 82374;
  const random = (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * limit);
  };
  const alphabet = ['a', 'A', 'b', 'B', ' ', 'é', 'É', '你', '好', '😀', '😃', 'Ω', 'ω', '@', '`', '[', '{', '\0'];
  const sample = () => {
    if (random(4) === 0) return Buffer.from(Array.from({ length: random(24) }, () => random(256)));
    let text = '';
    for (let length = random(24); length > 0; length--) text += alphabet[random(alphabet.length)];
    return Buffer.from(text);
  };
  const literal = (value) => "unhex('" + value.toString('hex') + "')";
  const expressions = Array.from({ length: 40 }, () => [sample(), sample()])
    .flatMap(([a, b]) => names.map((name) => name + '(' + literal(a) + ',' + literal(b) + ')'));
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 32) {
      const group = expressions.slice(offset, offset + 32);
      const sql = 'SELECT ' + group.map((expression, index) => expression + ' AS v' + index).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
  });
});
