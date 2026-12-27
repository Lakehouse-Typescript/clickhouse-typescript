import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer } from '../dist/index.js';
import { queryNativeRemote } from '../dist/protocol/native-client.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-totals-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const select = 'SELECT number%5 AS k,count() AS n,sum(number) AS s FROM numbers(20) GROUP BY k';
const limits = "max_rows_to_group_by=2,group_by_overflow_mode='any',max_block_size=1";
const modes = ['before_having', 'after_having_exclusive', 'after_having_inclusive', 'after_having_auto'];

function totals(n, s) {
  return { k: 0, n: BigInt(n), s: BigInt(s) };
}

test('LIMIT 0 skips detail reads and still computes requested totals', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (number UInt64) ENGINE=MergeTree ORDER BY number');
    await engine.execute('INSERT INTO t SELECT number FROM numbers(20)');
    for (const source of ['numbers(20)', 't']) {
      const query = select.replace('numbers(20)', source);
      const empty = await engine.execute(query + ' LIMIT 0 OFFSET 3');
      assert.deepEqual(empty.rows, []);
      assert.equal(empty.statistics.rowsRead, 0);
      const result = await engine.execute(query + ' WITH TOTALS LIMIT 0');
      assert.deepEqual(result.rows, []);
      assert.deepEqual(result.totals, totals(20, 190));
      assert.equal(result.statistics.rowsRead, 20);
    }
  });
});

test('totals modes include the appropriate groups and overflow rows', async () => {
  await withEngine(async (engine) => {
    const expected = {
      'k=0': [[20, 190], [4, 30], [12, 118], [4, 30]],
      'n>=4': [[20, 190], [12, 102], [20, 190], [20, 190]],
      'n>4': [[20, 190], [0, 0], [8, 88], [0, 0]],
    };
    for (const [having, values] of Object.entries(expected)) {
      for (const [index, mode] of modes.entries()) {
        const result = await engine.execute(`${select} WITH TOTALS HAVING ${having} ORDER BY k ` +
          `SETTINGS ${limits},totals_mode='${mode}'`);
        assert.deepEqual(result.totals, totals(...values[index]), `${having}, ${mode}`);
      }
    }
    const automatic = await engine.execute(`${select} WITH TOTALS HAVING k=0 ORDER BY k ` +
      `SETTINGS ${limits},totals_mode=after_having_auto,totals_auto_threshold=0.3`);
    assert.deepEqual(automatic.totals, totals(12, 118));
    const defaultMode = await engine.execute(`${select} WITH TOTALS HAVING k=0 ORDER BY k SETTINGS ${limits}`);
    assert.deepEqual(defaultMode.totals, totals(4, 30));
  });
});

test('group limits operate on blocks and key-only HAVING filters can run before grouping', async () => {
  await withEngine(async (engine) => {
    const settings = "max_rows_to_group_by=2,group_by_overflow_mode='throw',max_block_size=1";
    await assert.rejects(engine.execute(`${select} SETTINGS ${settings}`), /Limit for rows to GROUP BY/);
    for (const having of ['k=4', 'k=4 AND n>0', 'k+1=5', 'k IN (3,4)']) {
      const result = await engine.execute(`${select} HAVING ${having} ORDER BY k SETTINGS ${settings}`);
      const keys = having.includes('IN') ? [3, 4] : [4];
      assert.deepEqual(result.rows.map((row) => row.k), keys, having);
    }
    await assert.rejects(engine.execute(`${select} HAVING k=4 OR n>0 SETTINGS ${settings}`), /Limit for rows to GROUP BY/);
    const stopped = await engine.execute(`${select} WITH TOTALS ORDER BY k ` +
      "SETTINGS max_rows_to_group_by=2,group_by_overflow_mode='break',max_block_size=1,totals_mode='before_having'");
    assert.deepEqual(stopped.rows.map((row) => row.k), [0, 1, 2]);
    assert.deepEqual(stopped.totals, totals(3, 3));
    const singleBlock = await engine.execute(`${select} WITH TOTALS ORDER BY k ` +
      "SETTINGS max_rows_to_group_by=2,group_by_overflow_mode='any',max_block_size=100");
    assert.deepEqual(singleBlock.rows.map((row) => row.k), [0, 1, 2, 3, 4]);
    assert.deepEqual(singleBlock.totals, totals(20, 190));
  });
});

test('totals preserve grouping markers and aggregate states', async () => {
  await withEngine(async (engine) => {
    const base = 'SELECT k,grouping(k) AS g,count() AS n,avg(number) AS a,uniq(number%3) AS u ' +
      'FROM (SELECT number,number%5 AS k FROM numbers(20)) GROUP BY k WITH TOTALS';
    const plain = await engine.execute(base + ` ORDER BY k SETTINGS ${limits}`);
    assert.deepEqual(plain.totals, { k: 0, g: 0n, n: 12n, a: 8.5, u: 3n });
    const rollup = await engine.execute(base + ' WITH ROLLUP ORDER BY k,g SETTINGS group_by_use_nulls=1');
    assert.deepEqual(rollup.totals, { k: 0, g: 1n, n: 20n, a: 9.5, u: 3n });
    for (const modifier of ['WITH ROLLUP', 'WITH CUBE']) {
      await assert.rejects(engine.execute(`${select} WITH TOTALS ${modifier} HAVING n>0`), /WITH TOTALS/);
    }
    await assert.rejects(engine.execute('SELECT count() FROM numbers(3) GROUP BY GROUPING SETS ((number),()) WITH TOTALS'), /WITH TOTALS/);
  });
});

test('totals settings are visible and scoped', async () => {
  await withEngine(async (engine) => {
    const sessionSettings = new Map();
    await engine.execute('SET totals_mode=after_having_auto,totals_auto_threshold=0.25, ' +
      'max_rows_to_group_by=2,group_by_overflow_mode=any', { sessionSettings });
    const query = "SELECT getSetting('totals_mode') AS m,getSetting('totals_auto_threshold') AS t," +
      "toTypeName(getSetting('totals_auto_threshold')) AS type";
    assert.deepEqual((await engine.execute(query, { sessionSettings })).rows,
      [{ m: 'after_having_auto', t: 0.25, type: 'Float64' }]);
    assert.deepEqual((await engine.execute(query)).rows,
      [{ m: 'after_having_exclusive', t: 0.5, type: 'Float64' }]);
    const metadata = await engine.execute('SELECT name,value,type,changed FROM system.settings ' +
      "WHERE name IN ('totals_mode','totals_auto_threshold','max_rows_to_group_by','group_by_overflow_mode') ORDER BY name",
    { sessionSettings });
    assert.deepEqual(metadata.rows.map((row) => [row.name, row.value, row.type, row.changed]), [
      ['group_by_overflow_mode', 'any', 'OverflowModeGroupBy', 1],
      ['max_rows_to_group_by', '2', 'UInt64', 1],
      ['totals_auto_threshold', '0.25', 'Float', 1],
      ['totals_mode', 'after_having_auto', 'TotalsMode', 1],
    ]);
    await assert.rejects(engine.execute('SELECT 1 SETTINGS totals_mode=unknown'), /totals_mode/);
    await assert.rejects(engine.execute('SELECT 1 SETTINGS group_by_overflow_mode=unknown'), /group_by_overflow_mode/);
    await assert.rejects(engine.execute("SELECT 1 SETTINGS totals_auto_threshold='invalid'"), /totals_auto_threshold/);
  });
});

test('Native queries receive totals in a separate block', async () => {
  await withEngine(async (engine) => {
    const server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const remote = { host: '127.0.0.1', port: server.address().port, user: 'default', password: '', secure: false, compression: false };
    try {
      const result = await queryNativeRemote(remote, `${select} WITH TOTALS HAVING k=0 ORDER BY k`);
      assert.deepEqual(result.rows, [totals(4, 30)]);
      assert.deepEqual(result.totals, totals(4, 30));
      const empty = await queryNativeRemote(remote, `${select} WITH TOTALS HAVING n>4 ORDER BY k`);
      assert.deepEqual(empty.rows, []);
      assert.deepEqual(empty.totals, totals(0, 0));
      const duplicate = await queryNativeRemote(remote, 'SELECT number%3 AS k,count() AS n,count() AS n ' +
        'FROM numbers(6) GROUP BY k WITH TOTALS ORDER BY k');
      assert.deepEqual(duplicate.totalValues, [0, 6n, 6n]);
      assert.deepEqual(duplicate.columnValues, [[0, 2n, 2n], [1, 2n, 2n], [2, 2n, 2n]]);
      assert.equal((await queryNativeRemote(remote, `${select} ORDER BY k`)).totals, undefined);
    } finally {
      await closeNativeTcpServer(server);
    }
  });
});

test('ClickHouse clients receive compressed and uncompressed totals', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    const server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = String(server.address().port);
    const run = promisify(execFile);
    try {
      for (const sql of [
        `${select} WITH TOTALS HAVING k=0 ORDER BY k`,
        `${select} WITH TOTALS HAVING n>4 ORDER BY k`,
        `${select} WITH TOTALS HAVING k=0 ORDER BY k SETTINGS ${limits},totals_mode='after_having_inclusive'`,
      ]) {
        const query = sql + ' FORMAT TabSeparated';
        const reference = await run(process.env.CLICKHOUSE_REFERENCE_BINARY, ['local', '--max_threads', '1', '--query', query], { timeout: 60_000 });
        for (const compression of ['0', '1']) {
          const client = await run(process.env.CLICKHOUSE_REFERENCE_BINARY, [
            'client', '--host', '127.0.0.1', '--port', port, '--compression', compression, '--query', query,
          ], { timeout: 60_000 });
          assert.equal(client.stdout, reference.stdout, sql);
        }
      }
    } finally {
      await closeNativeTcpServer(server);
    }
  });
});

test('totals and group limits agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  await withEngine(async (engine) => {
    const queries = [
      ...modes.flatMap((mode) => ['k=0', 'n>=4', 'n>4'].map((having) =>
        `${select} WITH TOTALS HAVING ${having} ORDER BY k SETTINGS ${limits},totals_mode='${mode}'`)),
      `${select} HAVING k=4 AND n>0 ORDER BY k SETTINGS max_rows_to_group_by=2,group_by_overflow_mode='throw',max_block_size=1`,
      `${select} WITH TOTALS ORDER BY k SETTINGS ${limits},totals_mode='after_having_auto',totals_auto_threshold=0.3`,
    ];
    const numeric = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]));
    const parse = (line) => Object.fromEntries(['k', 'n', 's'].map((key, index) => [key, Number(line.split('\t')[index])]));
    for (const sql of queries) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, ['local', '--max_threads', '1', '--query', sql + ' FORMAT TabSeparated'],
        { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const lines = reference.stdout.split('\n');
      while (lines.at(-1) === '') lines.pop();
      const separator = lines.indexOf('');
      const expected = (separator < 0 ? lines : lines.slice(0, separator)).map(parse);
      const result = await engine.execute(sql);
      assert.deepEqual(result.rows.map(numeric), expected, sql);
      if (separator >= 0) assert.deepEqual(numeric(result.totals), parse(lines[separator + 1]), sql);
      else assert.equal(result.totals, undefined, sql);
    }
  });
});
