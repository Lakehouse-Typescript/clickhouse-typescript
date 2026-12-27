import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-limit-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('LIMIT BY ALL applies positional arguments to integer constants', async () => {
  await withEngine(async (engine) => {
    const source = ' FROM numbers(5) ORDER BY number LIMIT 2 BY ALL';
    const expected = [0n, 1n, 2n, 3n, 4n].map((n) => ({ k: 2, n }));
    for (const expression of ['2', '1+1', 'toUInt8(2)']) {
      assert.deepEqual((await engine.execute('SELECT ' + expression + ' AS k,number AS n' + source)).rows, expected);
    }
    for (const expression of ['0', 'false', 'toBool(0)', 'toNullable(0)', 'CAST(false AS Nullable(Bool))']) {
      await assert.rejects(engine.execute('SELECT ' + expression + ' AS k,number AS n' + source), /out of bounds/);
    }
    const numbers = [0n, 1n, 2n, 3n, 4n];
    assert.deepEqual((await engine.execute('SELECT true AS k,number AS n' + source)).rows,
      numbers.map((n) => ({ k: true, n })));
    assert.deepEqual((await engine.execute('SELECT toNullable(2) AS k,number AS n' + source)).rows,
      numbers.map((n) => ({ k: 2, n })));
    for (const expression of ['number IS NULL', 'isNull(number%2)']) {
      await assert.rejects(engine.execute('SELECT ' + expression + ' AS k,number AS n' + source), /out of bounds/);
    }
    const nullable = await engine.execute('SELECT isNull(toNullable(number)) AS k,number AS n' + source);
    assert.deepEqual(nullable.rows, numbers.map((n) => ({ k: 0, n })));
    const disabled = await engine.execute('SELECT 0 AS k,number AS n' + source + ' SETTINGS enable_positional_arguments=0');
    assert.deepEqual(disabled.rows, [{ k: 0, n: 0n }, { k: 0, n: 1n }, { k: 0, n: 2n }, { k: 0, n: 3n }, { k: 0, n: 4n }]);
    const constant = await engine.execute('SELECT 2 AS k FROM numbers(5) LIMIT 2 BY ALL SETTINGS enable_positional_arguments=0');
    assert.deepEqual(constant.rows, [{ k: 2 }, { k: 2 }]);
  });
});

const select = 'SELECT number%3 AS k FROM numbers(8) ORDER BY k';

test('ORDER BY LIMIT counts all matching rows and applies OFFSET after ordering', async () => {
  await withEngine(async (engine) => {
    const tied = await engine.execute('SELECT number AS n, number%13 AS k FROM numbers(14039) ' +
      'WHERE number%3!=0 ORDER BY k DESC LIMIT 4 OFFSET 9');
    assert.equal(tied.rowsBeforeLimit, 9359);
    assert.deepEqual(tied.rows, [194n, 220n, 233n, 259n].map((n) => ({ n, k: 12 })));
    const empty = await engine.execute('SELECT number FROM numbers(5) ORDER BY number DESC LIMIT 1 OFFSET 9');
    assert.equal(empty.rowsBeforeLimit, 5);
    assert.deepEqual(empty.rows, []);
  });
});

test('MergeTree orders nullable keys across parts with both column and row filters', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, score Nullable(Int32)) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=256');
    for (const start of [0, 9000]) {
      await engine.execute(`INSERT INTO t SELECT number, if(number%7=0, NULL, number%101) FROM numbers(${start},9000)`);
    }
    const query = (where) => engine.execute('SELECT id AS n, score AS k FROM t PREWHERE id >= 70 ' +
      `WHERE ${where} ORDER BY k NULLS FIRST, n DESC LIMIT 3 OFFSET 2`);
    const columns = await query('id >= 140');
    assert.equal(columns.rowsBeforeLimit, 17860);
    assert.deepEqual(columns.rows, [17983n, 17976n, 17969n].map((n) => ({ n, k: null })));
    const rows = await query('id % 2 = 0');
    assert.equal(rows.rowsBeforeLimit, 8965);
    assert.deepEqual(rows.rows, [17962n, 17948n, 17934n].map((n) => ({ n, k: null })));
  });
});

test('ORDER BY LIMIT respects HAVING and sort overflow settings', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT number FROM numbers(10) ';
    const filtered = await engine.execute(query + 'HAVING number < 6 ORDER BY number DESC LIMIT 3');
    assert.equal(filtered.rowsBeforeLimit, 6);
    assert.deepEqual(filtered.rows, [5n, 4n, 3n].map((number) => ({ number })));
    const limited = query + 'ORDER BY number DESC LIMIT 6 SETTINGS ';
    const partial = await engine.execute(limited + "max_rows_to_sort=3, sort_overflow_mode='break', max_block_size=2");
    assert.deepEqual(partial.rows, [3n, 2n, 1n, 0n].map((number) => ({ number })));
    await assert.rejects(engine.execute(limited + 'max_bytes_to_sort=30'), { code: 396 });
  });
});

test('LIMIT WITH TIES extends the boundary across matching sort keys', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(select + ' LIMIT 2 WITH TIES')).rows, [{ k: 0 }, { k: 0 }, { k: 0 }]);
    assert.deepEqual((await engine.execute(select + ' LIMIT 1,2 WITH TIES')).rows, [{ k: 0 }, { k: 0 }]);
    assert.deepEqual((await engine.execute(select + ' LIMIT 2 OFFSET 1 WITH TIES')).rows, [{ k: 0 }, { k: 0 }]);
    const descending = 'SELECT number%3 AS k FROM numbers(8) ORDER BY k DESC';
    assert.deepEqual((await engine.execute(descending + ' LIMIT 3 WITH TIES')).rows,
      [{ k: 2 }, { k: 2 }, { k: 1 }, { k: 1 }, { k: 1 }]);
    assert.deepEqual((await engine.execute(select + ' LIMIT 0 WITH TIES')).rows, []);
    await assert.rejects(engine.execute('SELECT number FROM numbers(3) LIMIT 1 WITH TIES'), /ORDER BY/);
    await assert.rejects(engine.execute(select + ' LIMIT 1 WITH TIES BY k'), /LIMIT BY/);
  });
});

test('LIMIT BY ALL uses the non-aggregate SELECT expressions', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(select + ' LIMIT 1 BY ALL')).rows, [{ k: 0 }, { k: 1 }, { k: 2 }]);
    assert.deepEqual((await engine.execute(select + ' LIMIT 1 BY ALL LIMIT 2 WITH TIES')).rows, [{ k: 0 }, { k: 1 }]);
    assert.deepEqual((await engine.execute('SELECT 1 AS x FROM numbers(4) LIMIT 1 BY ALL')).rows, [{ x: 1 }]);
    assert.deepEqual((await engine.execute('SELECT grouping(number%2) AS g FROM numbers(4) ' +
      'GROUP BY ROLLUP(number%2) ORDER BY g LIMIT 1 BY ALL')).rows, [{ g: 0n }, { g: 1n }]);
    assert.deepEqual((await engine.execute('SELECT number FROM numbers(4) ' +
      'ORDER BY row_number() OVER (ORDER BY number) DESC LIMIT 2 WITH TIES')).rows, [{ number: 3n }, { number: 2n }]);
    await assert.rejects(engine.execute('SELECT count() AS n FROM numbers(3) LIMIT 1 BY ALL'), /non-aggregate/);
    await assert.rejects(engine.execute('SELECT number%2+count() AS n FROM numbers(4) GROUP BY number%2 LIMIT 1 BY ALL'),
      /non-aggregate/);
  });
});

test('LIMIT forms match ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = [
    select + ' LIMIT 2 WITH TIES',
    select + ' LIMIT 1,2 WITH TIES',
    select + ' LIMIT 2 OFFSET 1 WITH TIES',
    'SELECT number%3 AS k FROM numbers(8) ORDER BY k DESC LIMIT 3 WITH TIES',
    'SELECT number%3 AS k,number%2 AS v FROM numbers(12) ORDER BY k,v LIMIT 2 WITH TIES',
    'SELECT if(number%3=0,NULL,number%3) AS k FROM numbers(8) ORDER BY k NULLS FIRST LIMIT 1 WITH TIES',
    select + ' LIMIT 1 BY ALL',
    select + ' LIMIT 1 BY ALL LIMIT 2 WITH TIES',
    'SELECT number%3 AS k,number%2 AS v FROM numbers(8) ORDER BY k,v LIMIT 1 BY ALL',
    'SELECT number%3 AS k,count() AS n FROM numbers(8) GROUP BY k ORDER BY k LIMIT 1 BY ALL',
    'SELECT number%2 AS k,row_number() OVER (ORDER BY number) AS r FROM numbers(4) ORDER BY r LIMIT 1 BY ALL',
    'SELECT grouping(number%2) AS g FROM numbers(4) GROUP BY ROLLUP(number%2) ORDER BY g LIMIT 1 BY ALL',
    'SELECT number FROM numbers(4) ORDER BY row_number() OVER (ORDER BY number) DESC LIMIT 2 WITH TIES',
    'SELECT 2 AS k,number AS n FROM numbers(5) ORDER BY number LIMIT 2 BY ALL',
    'SELECT 1+1 AS k,number AS n FROM numbers(5) ORDER BY number LIMIT 2 BY ALL',
    'SELECT toUInt8(2) AS k,number AS n FROM numbers(5) ORDER BY number LIMIT 2 BY ALL',
    'SELECT true AS k,number AS n FROM numbers(5) ORDER BY number LIMIT 2 BY ALL',
    'SELECT toNullable(2) AS k,number AS n FROM numbers(5) ORDER BY number LIMIT 2 BY ALL',
    'SELECT 0 AS k,number AS n FROM numbers(5) ORDER BY number LIMIT 2 BY ALL SETTINGS enable_positional_arguments=0',
  ];
  await withEngine(async (engine) => {
    for (const sql of queries) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
        ['local', '--max_threads', '1', '--output_format_json_quote_64bit_integers', '1',
          '--format', 'JSONEachRow', '--query', sql],
        { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr);
      const expected = reference.stdout.trim() === '' ? [] : reference.stdout.trim().split('\n').map(JSON.parse);
      const actual = JSON.parse(JSON.stringify((await engine.execute(sql)).rows,
        (_key, value) => typeof value === 'bigint' ? value.toString() : value));
      assert.deepEqual(actual, expected, sql);
    }
  });
});
