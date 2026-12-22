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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-validity-'));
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

function native(sql) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '-q', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('UTF-8 validation and repair preserve bytes and collapse invalid runs', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT ascii(unhex('ff')) AS first,ascii('') AS empty,isASCII('abc') AS ascii," +
      "isValidUTF8('é') AS valid,isValidUTF8(unhex('c328')) AS invalid," +
      "hex(toValidUTF8(unhex('61ffff62'))) AS repaired," +
      "hex(toValidUTF8(unhex('61e261'))) AS truncated,hex(toValidUTF8(unhex('61e26162'))) AS continued," +
      "toValidUTF8(CAST(NULL,'Nullable(String)')) AS n",
    );
    assert.deepEqual(result.rows, [{ first: 255, empty: 0, ascii: 1, valid: 1, invalid: 0,
      repaired: '61EFBFBD62', truncated: '61EFBFBD', continued: '61EFBFBD6162', n: null }]);
    for (const expression of ["ascii(1)", "isValidUTF8([1])", "isValidASCII(1)", "toValidUTF8(1)",
      "toValidUTF8(toFixedString('a',4))", "ascii()", "isValidUTF8('a','b')"]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
    }
  });
});

test('UTF-8 validation and repair agree with ClickHouse', { skip: !binary }, async () => {
  const values = ['','00','7f','80','c061','c2a9','e282ac','eda080','f09f9880','f561','f5616263',
    'f861','ff61','e261','e26162','e28261','e282','e282acff61','f09f61','c0af61','fffe61',
    'f4908080','f48fbfbf','f0808080','efbfbd','61ffff62'];
  await withEngine(async (engine) => {
    for (let offset = 0; offset < values.length; offset += 8) {
      const group = values.slice(offset, offset + 8);
      const sql = 'SELECT ' + group.map((hex, index) => {
        const value = "unhex('" + hex + "')";
        return ['ascii', 'isValidASCII', 'isValidUTF8', 'toValidUTF8', 'toTypeName'].map((name, n) =>
          name + '(' + (name === 'toTypeName' ? 'toValidUTF8(' + value + ')' : value) + ') AS v' + index + '_' + n).join(',');
      }).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join(','));
    }
    const sql = "SELECT ascii(toFixedString('é',4)),isValidUTF8(toFixedString('é',4))," +
      "isValidASCII(toFixedString('a',4)),toTypeName(ascii(CAST('a','LowCardinality(String)')))," +
      "toTypeName(toValidUTF8(CAST('a','LowCardinality(String)'))),isValidUTF8(CAST(NULL,'Nullable(String)'))";
    assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
  });
});
