import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore, closeHttpServer, createHttpServer } from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const run = promisify(execFile);
const left = '(SELECT number AS id, number%3 AS k FROM numbers(5)) AS l';
const right = '(SELECT number+10 AS id, number%2 AS k FROM numbers(3)) AS r';
const projection = 'SELECT l.id AS lid, r.id AS rid FROM ';
const ordering = ' ORDER BY lid, rid';
const duplicateProjection = 'SELECT k,l.k,r.k FROM (SELECT toUInt8(2) AS k) l ' +
  'FULL JOIN (SELECT toUInt8(4) AS k) r USING(k) SETTINGS join_use_nulls=1';

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-joins-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await action(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function query(joinType, condition = 'ON l.k=r.k', settings = '') {
  return projection + left + ' ' + joinType + ' JOIN ' + right + ' ' + condition + ordering +
    (settings ? ' SETTINGS ' + settings : '');
}

function normalize(value) {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

test('ANY joins honor duplicate keys and the selected right row', async () => {
  await withEngine(async (engine) => {
    const rows = async (sql) => normalize((await engine.execute(sql)).rows);
    assert.deepEqual(await rows(query('INNER ANY')), [{ lid: 0, rid: 10 }, { lid: 1, rid: 11 }]);
    assert.deepEqual(await rows(query('INNER ANY', 'USING (k)', 'any_join_distinct_right_table_keys=1')), [
      { lid: 0, rid: 10 }, { lid: 1, rid: 11 }, { lid: 3, rid: 10 }, { lid: 4, rid: 11 },
    ]);
    assert.deepEqual(await rows(query('INNER ANY', 'ON l.k+1=r.k+1', 'join_any_take_last_row=1')), [
      { lid: 0, rid: 12 }, { lid: 1, rid: 11 },
    ]);
    assert.deepEqual(await rows(query('LEFT SEMI', 'ON l.k=r.k', 'join_any_take_last_row=1')), [
      { lid: 0, rid: 12 }, { lid: 1, rid: 11 }, { lid: 3, rid: 12 }, { lid: 4, rid: 11 },
    ]);
    await assert.rejects(engine.execute(query('LEFT ANY', 'ON l.k=r.k AND l.id<r.id',
      'any_join_distinct_right_table_keys=1')));
  });
});

test('FULL ANY joins use legacy key matching when enabled', async () => {
  await withEngine(async (engine) => {
    const sources = '(SELECT number AS id,arrayElement([0,0,1,3],number+1) AS k FROM numbers(4)) l ';
    const right = '(SELECT number+10 AS id,arrayElement([0,0,2,2,4],number+1) AS k FROM numbers(5)) r ';
    const select = projection + sources;
    const sql = (join, settings, condition = 'USING(k)') => select + join + ' JOIN ' + right + condition +
      ordering + ' SETTINGS join_use_nulls=1,' + settings;
    await assert.rejects(engine.execute(sql('FULL ANY', 'any_join_distinct_right_table_keys=0')), /ANY FULL JOIN/);
    await assert.rejects(engine.execute(sql('FULL', "join_default_strictness='ANY'")), /ANY FULL JOIN/);
    await assert.rejects(engine.execute(sql('FULL ANY', 'any_join_distinct_right_table_keys=1',
      'ON l.k=r.k AND l.id<r.id')), /Non-equi/);
    const expected = [
      { lid: 0, rid: 10 }, { lid: 1, rid: 10 }, { lid: 2, rid: null }, { lid: 3, rid: null },
      { lid: null, rid: 12 }, { lid: null, rid: 13 }, { lid: null, rid: 14 },
    ];
    for (const join of ['FULL ANY', 'ANY FULL', 'FULL']) {
      for (const condition of ['USING(k)', 'ON l.k=r.k']) {
        const settings = "any_join_distinct_right_table_keys=1,join_default_strictness='ANY',join_any_take_last_row=1";
        const query = sql(join, settings, condition);
        assert.deepEqual(normalize((await engine.execute(query)).rows), expected, query);
        if (binary) {
          const { stdout } = await run(binary, ['local', '--max_threads', '1', '--format', 'JSON',
            '--output_format_json_quote_64bit_integers', '0', '--query', query], { timeout: 30_000 });
          assert.deepEqual(JSON.parse(stdout).data, expected, query);
        }
      }
    }
  });
});

test('semi and anti joins expose matched and missing columns', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(query('LEFT ANTI', 'ON l.k=r.k', 'join_use_nulls=1'));
    assert.deepEqual(normalize(result.rows), [{ lid: 2, rid: null }]);
    assert.deepEqual(result.columnTypes, ['UInt64', 'Nullable(UInt64)']);
    const rightWithMissing = '(SELECT number+10 AS id, arrayElement([0,0,3,3],number+1) AS k FROM numbers(4)) AS r';
    const sql = projection + left + ' RIGHT ANTI JOIN ' + rightWithMissing + ' ON l.k=r.k' +
      ordering + ' SETTINGS join_use_nulls=1';
    const anti = await engine.execute(sql);
    assert.deepEqual(normalize(anti.rows), [{ lid: null, rid: 12 }, { lid: null, rid: 13 }]);
    assert.deepEqual(anti.columnTypes, ['Nullable(UInt64)', 'UInt64']);
    const semi = await engine.execute(query('RIGHT SEMI', 'ON l.k=r.k', 'join_use_nulls=1'));
    assert.deepEqual(normalize(semi.rows), [
      { lid: 0, rid: 10 }, { lid: 0, rid: 12 }, { lid: 1, rid: 11 },
    ]);
    assert.deepEqual(semi.columnTypes, ['Nullable(UInt64)', 'UInt64']);
  });
});

test('USING casts keys and retains the preserved side type', async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT k AS key,l.k AS lk,r.k AS rk FROM (SELECT toUInt8(1) AS k) l ' +
      'RIGHT JOIN (SELECT toUInt64(2) AS k) r USING (k) SETTINGS join_use_nulls=1';
    const result = await engine.execute(sql);
    assert.deepEqual(result.rows, [{ key: 2n, lk: null, rk: 2n }]);
    assert.deepEqual(result.columnTypes, ['UInt64', 'Nullable(UInt64)', 'UInt64']);
    const chain = await engine.execute('SELECT k AS key,a.k AS ak,b.k AS bk,c.k AS ck ' +
      'FROM (SELECT toUInt8(1) AS k) a LEFT JOIN (SELECT toUInt16(2) AS k) b USING(k) ' +
      'RIGHT JOIN (SELECT toUInt64(3) AS k) c USING(k) SETTINGS join_use_nulls=1');
    assert.deepEqual(chain.rows, [{ key: 3n, ak: null, bk: null, ck: 3n }]);
    assert.deepEqual(chain.columnTypes, ['UInt64', 'Nullable(UInt64)', 'Nullable(UInt16)', 'UInt64']);
  });
});

test('equality joins match nullable and mixed-width key components', async () => {
  await withEngine(async (engine) => {
    const sql = 'SELECT l.id AS lid,r.id AS rid FROM ' +
      '(SELECT number AS id,if(number=0,NULL,toNullable(toString(number%2))) AS k,' +
      'toUInt8(number%2) AS j FROM numbers(3)) l INNER ALL JOIN ' +
      '(SELECT number+10 AS id,toString(number%2) AS k,toUInt64(number%2) AS j FROM numbers(4)) r ' +
      'ON l.k=r.k AND l.j=r.j ORDER BY lid,rid';
    assert.deepEqual(normalize((await engine.execute(sql)).rows), [
      { lid: 1, rid: 11 }, { lid: 1, rid: 13 }, { lid: 2, rid: 10 }, { lid: 2, rid: 12 },
    ]);
    if (binary) {
      const { stdout } = await run(binary, ['local', '--max_threads', '1', '--format', 'JSON',
        '--output_format_json_quote_64bit_integers', '0', '--query', sql], { timeout: 30_000 });
      assert.deepEqual(normalize((await engine.execute(sql)).rows), JSON.parse(stdout).data);
    }
  });
});

test('join key types are checked before reading rows', async () => {
  await withEngine(async (engine) => {
    const join = (left, right, suffix = '') => 'SELECT count() AS n FROM ' +
      '(SELECT ' + left + ' AS k' + suffix + ') l INNER ALL JOIN (SELECT ' + right + ' AS k) r ON l.k=r.k';
    for (const sql of [
      join('toUInt8(1)', "toDate('1970-01-02')"),
      join('toInt64(1)', 'toFloat64(1)', ' WHERE 0'),
      join("'1970-01-02'", "toDate('1970-01-02')"),
    ]) {
      await assert.rejects(engine.execute(sql), /incompatible types/);
      if (binary) {
        const reference = spawnSync(binary, ['local', '--max_threads', '1', '--query', sql], { timeout: 30_000 });
        assert.notEqual(reference.status, 0);
      }
    }
    assert.equal(Number((await engine.execute(join('toDecimal64(1,2)', 'CAST(1 AS Bool)'))).rows[0].n), 1);
    const integers = await engine.execute('SELECT l.k AS lk,r.k AS rk FROM ' +
      '(SELECT toInt64(number)-1 AS k FROM numbers(3)) l INNER ALL JOIN ' +
      '(SELECT number AS k FROM numbers(3)) r ON l.k=r.k ORDER BY lk');
    assert.deepEqual(normalize(integers.rows), [{ lk: 0, rk: 0 }, { lk: 1, rk: 1 }]);
  });
});

test('enum and IPv4 join keys use ClickHouse conversions', async () => {
  await withEngine(async (engine) => {
    const enumeration = "CAST('x' AS Enum8('x'=1,'y'=-2))";
    const cases = [
      [enumeration, "toFixedString('x',2)", 'String', 'x'],
      [enumeration, 'toUInt8(1)', 'Int16', '1'],
      [enumeration, "CAST('y' AS Enum8('x'=-2,'y'=1))", 'Int8', '1'],
      ["toIPv4('0.0.0.1')", 'CAST(1 AS Bool)', 'UInt32', '1'],
      ["toIPv4('127.0.0.1')", 'toUInt64(2130706433)', 'UInt64', '2130706433'],
      ["toFixedString('x',2)", "'x'", 'String', 'x'],
    ];
    for (const [a, b, type, value] of cases) {
      for (const [left, right] of [[a, b], [b, a]]) {
        const sources = '(SELECT ' + left + ' AS k) l INNER ALL JOIN (SELECT ' + right + ' AS k) r ';
        const on = 'SELECT count() AS n FROM ' + sources + 'ON l.k=r.k';
        const using = 'SELECT toTypeName(k) AS t,toString(k) AS v FROM ' + sources + 'USING(k)';
        assert.equal(Number((await engine.execute(on)).rows[0].n), 1, on);
        assert.deepEqual((await engine.execute(using)).rows, [{ t: type, v: value }], using);
        if (binary) {
          for (const sql of [on, using]) {
            const { stdout } = await run(binary, ['local', '--max_threads', '1', '--format', 'JSON',
              '--output_format_json_quote_64bit_integers', '0', '--query', sql], { timeout: 30_000 });
            assert.deepEqual(normalize((await engine.execute(sql)).rows), JSON.parse(stdout).data, sql);
          }
        }
      }
    }
    const invalid = 'SELECT count() FROM (SELECT ' + enumeration + ' AS k) l ' +
      'INNER ALL JOIN (SELECT toUInt64(1) AS k) r ON l.k=r.k';
    await assert.rejects(engine.execute(invalid), /incompatible types/);
    const distinct = 'SELECT count() AS n FROM (SELECT ' + enumeration + ' AS k) l ' +
      "INNER ALL JOIN (SELECT toFixedString('z',2) AS k) r ON l.k=r.k";
    assert.equal(Number((await engine.execute(distinct)).rows[0].n), 0);
    const padded = 'SELECT count() AS n FROM (SELECT toFixedString(\'x\',2) AS k) l ' +
      "INNER ALL JOIN (SELECT unhex('7800') AS k) r ON l.k=r.k";
    assert.equal(Number((await engine.execute(padded)).rows[0].n), 0);
    assert.deepEqual((await engine.execute('SELECT toTypeName(' + enumeration + ') AS t')).rows,
      [{ t: "Enum8('y' = -2, 'x' = 1)" }]);
  });
});

test('matching joins use an accurate integer subtype when no supertype exists', async () => {
  await withEngine(async (engine) => {
    const sources = '(SELECT number AS k FROM numbers(300)) l ';
    const right = '(SELECT toInt8(number) AS k FROM numbers(300)) r USING(k)';
    for (const [join, count] of [['INNER ALL', 172], ['INNER ANY', 128], ['LEFT SEMI', 128], ['RIGHT SEMI', 172]]) {
      const sql = 'SELECT toTypeName(k) AS t,count() AS n FROM ' + sources + join + ' JOIN ' + right + ' GROUP BY t';
      const result = await engine.execute(sql);
      assert.deepEqual(normalize(result.rows), [{ t: 'Int8', n: count }], sql);
      if (binary) {
        const { stdout } = await run(binary, ['local', '--max_threads', '1', '--format', 'JSON',
          '--output_format_json_quote_64bit_integers', '0', '--query', sql], { timeout: 30_000 });
        assert.deepEqual(normalize(result.rows), JSON.parse(stdout).data, sql);
      }
    }
    for (const join of ['LEFT ALL', 'RIGHT ALL', 'FULL ALL', 'LEFT ANTI', 'RIGHT ANTI']) {
      await assert.rejects(engine.execute('SELECT count() FROM ' + sources + join + ' JOIN ' + right), /no common type/);
    }
    const nullable = await engine.execute('SELECT toTypeName(k) AS t,count() AS n FROM ' +
      '(SELECT CAST(number AS Nullable(UInt64)) AS k FROM numbers(300)) l INNER ALL JOIN ' +
      '(SELECT toInt8(number) AS k FROM numbers(300)) r USING(k) GROUP BY t');
    assert.deepEqual(normalize(nullable.rows), [{ t: 'Nullable(Int8)', n: 172 }]);
  });
});

test('integer tuple join keys preserve exact matches across widths', async () => {
  await withEngine(async (engine) => {
    const sources = '(SELECT tuple(number,toInt8(number)) AS k FROM numbers(300)) l ';
    const right = '(SELECT tuple(toInt8(number),number) AS k FROM numbers(300)) r ';
    const cases = [
      ['SELECT toTypeName(k) AS t,count() AS n FROM ' + sources + 'INNER ALL JOIN ' + right + 'USING(k) GROUP BY t',
        [{ t: 'Tuple(Int8, Int8)', n: 128 }]],
      ['SELECT count() AS n FROM ' + sources + 'FULL ALL JOIN ' + right + 'ON l.k=r.k', [{ n: 472 }]],
    ];
    for (const [sql, expected] of cases) {
      const result = await engine.execute(sql);
      assert.deepEqual(normalize(result.rows), expected, sql);
      if (binary) {
        const { stdout } = await run(binary, ['local', '--max_threads', '1', '--format', 'JSON',
          '--output_format_json_quote_64bit_integers', '0', '--query', sql], { timeout: 30_000 });
        assert.deepEqual(normalize(result.rows), JSON.parse(stdout).data, sql);
      }
    }
  });
});

test('compound join keys convert enum, address and fixed string elements', async () => {
  await withEngine(async (engine) => {
    const enumeration = "CAST('x' AS Enum8('x'=1,'y'=2))";
    const cases = [
      ['tuple(' + enumeration + ',toUInt8(1))', "tuple('x',toUInt8(1))", 'Tuple(String, UInt8)'],
      ["tuple(toIPv4('0.0.0.1'),toUInt8(1))", 'tuple(toUInt32(1),toUInt8(1))', 'Tuple(UInt32, UInt8)'],
      ['[' + enumeration + ']', "['x']", 'Array(String)'],
      ["[toIPv4('0.0.0.1')]", '[toUInt32(1)]', 'Array(UInt32)'],
    ];
    for (const [a, b, type] of cases) {
      for (const [left, right] of [[a, b], [b, a]]) {
        const sources = '(SELECT ' + left + ' AS k) l INNER ALL JOIN (SELECT ' + right + ' AS k) r ';
        const on = 'SELECT count() AS n FROM ' + sources + 'ON l.k=r.k';
        const using = 'SELECT toTypeName(k) AS t,count() AS n FROM ' + sources + 'USING(k) GROUP BY t';
        assert.deepEqual(normalize((await engine.execute(on)).rows), [{ n: 1 }], on);
        assert.deepEqual(normalize((await engine.execute(using)).rows), [{ t: type, n: 1 }], using);
        if (binary) {
          const { stdout } = await run(binary, ['local', '--max_threads', '1', '--format', 'JSON',
            '--output_format_json_quote_64bit_integers', '0', '--query', using], { timeout: 30_000 });
          assert.deepEqual(normalize((await engine.execute(using)).rows), JSON.parse(stdout).data, using);
        }
      }
    }
    const padded = "SELECT count() AS n FROM (SELECT tuple(toFixedString('x',2)) AS k) l " +
      "INNER ALL JOIN (SELECT tuple(unhex('7800')) AS k) r ON l.k=r.k";
    assert.equal(Number((await engine.execute(padded)).rows[0].n), 0);
  });
});

test('default join strictness applies to implicit joins and sessions', async () => {
  await withEngine(async (engine) => {
    const sessionSettings = new Map();
    await engine.execute("SET join_default_strictness='ANY',join_any_take_last_row=1", { sessionSettings });
    const implicit = await engine.execute(query('INNER', 'USING(k)'), { sessionSettings });
    assert.deepEqual(normalize(implicit.rows), [{ lid: 0, rid: 12 }, { lid: 1, rid: 11 }]);
    const explicit = await engine.execute(query('INNER ALL', 'USING(k)'), { sessionSettings });
    assert.equal(explicit.rows.length, 6);
    await assert.rejects(engine.execute(query('INNER', 'USING(k)', "join_default_strictness=''")));
    await assert.rejects(engine.execute("SELECT 1 SETTINGS join_default_strictness='SEMI'"));
    assert.deepEqual((await engine.execute("SELECT getSetting('join_default_strictness') AS s", { sessionSettings })).rows,
      [{ s: 'ANY' }]);
  });
});

test('join projections preserve duplicate names and their positional values', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(duplicateProjection);
    assert.deepEqual(result.columns, ['k', 'k', 'r.k']);
    assert.deepEqual(result.columnTypes, Array(3).fill('Nullable(UInt8)'));
    assert.deepEqual(result.columnValues, [[2, 2, null], [4, null, 4]]);
    const distinct = await engine.execute(duplicateProjection.replace('SELECT k', 'SELECT DISTINCT k'));
    assert.deepEqual(distinct.columnValues, result.columnValues);
    const aliased = await engine.execute('SELECT * FROM (' + duplicateProjection + ') AS t(a,b,c)');
    assert.deepEqual(aliased.rows, [{ a: 2, b: 2, c: null }, { a: 4, b: null, c: 4 }]);
    const nested = await engine.execute('SELECT * FROM (' + duplicateProjection + ') AS t');
    assert.deepEqual(nested.columnValues, [[2, 2, null], [4, 4, 4]]);
    const union = await engine.execute(duplicateProjection + ' UNION ALL SELECT toUInt8(7),toUInt8(8),toUInt8(9)');
    assert.deepEqual(union.columnValues, [[2, 2, null], [4, null, 4], [7, 8, 9]]);
    await engine.execute('CREATE TABLE t (a Nullable(UInt8),b Nullable(UInt8),c Nullable(UInt8)) ' +
      'ENGINE=MergeTree ORDER BY tuple()');
    await engine.execute('INSERT INTO t ' + duplicateProjection);
    assert.deepEqual((await engine.execute('SELECT * FROM t')).rows, aliased.rows);
    const blocks = await decodeNativeBlocks(encodeNativeBlock(result), 0);
    assert.deepEqual(blocks[0].columns, result.columns);
    assert.deepEqual(blocks[0].columnValues, result.columnValues);
    assert.deepEqual(encodeRowBinary(result, 'RowBinary'), Buffer.from([0, 2, 0, 2, 1, 0, 4, 1, 0, 4]));
  });
});

test('HTTP formats preserve duplicate join columns', async () => {
  await withEngine(async (engine) => {
    const server = createHttpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const request = async (format) => {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/', {
          method: 'POST', body: duplicateProjection + ' FORMAT ' + format,
        });
        assert.equal(response.status, 200);
        return response.text();
      };
      assert.deepEqual(JSON.parse(await request('JSONCompact')).data, [[2, 2, null], [4, null, 4]]);
      assert.equal(await request('JSONEachRow'), '{"k":2,"k":2,"r.k":null}\n{"k":4,"k":null,"r.k":4}\n');
      assert.equal(await request('JSONCompactEachRow'), '[2, 2, null]\n[4, null, 4]\n');
      assert.equal(await request('TSV'), '2\t2\t\\N\n4\t\\N\t4\n');
      assert.equal(await request('CSV'), '2,2,\\N\n4,\\N,4\n');
    } finally {
      await closeHttpServer(server);
    }
  });
});

test('duplicate join columns match ClickHouse binary output', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(duplicateProjection);
    for (const format of ['RowBinary', 'Native']) {
      const reference = spawnSync(binary, ['local', '--max_threads', '1', '--query',
        duplicateProjection + ' FORMAT ' + format], { timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      if (format === 'RowBinary') assert.deepEqual(encodeRowBinary(result, format), reference.stdout);
      else {
        const blocks = await decodeNativeBlocks(reference.stdout, 0);
        assert.deepEqual(blocks[0].columns, result.columns);
        assert.deepEqual(blocks.flatMap((block) => block.columnValues ?? []), result.columnValues);
      }
    }
  });
});

test('join behavior agrees with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const queries = [];
    for (const type of ['INNER ALL', 'INNER ANY', 'LEFT ANY', 'RIGHT ANY', 'LEFT SEMI', 'RIGHT SEMI',
      'LEFT ANTI', 'RIGHT ANTI', 'ANY', 'ALL', 'SEMI', 'ANTI']) {
      for (const condition of ['USING (k)', 'ON l.k=r.k', 'ON l.k+1=r.k+1']) {
        queries.push(query(type, condition, 'join_use_nulls=1,join_any_take_last_row=1'));
      }
    }
    queries.push(query('INNER', 'USING(k)', "join_default_strictness='ANY',any_join_distinct_right_table_keys=1"));
    queries.push(query('RIGHT ANY', 'USING(k)', 'any_join_distinct_right_table_keys=1'));
    queries.push(query('INNER ANY', 'ON l.k=r.k AND l.id<r.id'));
    let next = 0;
    async function check() {
      while (next < queries.length) {
        const sql = queries[next++];
        const { stdout } = await run(binary, ['local', '--max_threads', '1', '--format', 'JSON',
          '--output_format_json_quote_64bit_integers', '0', '--query', sql], { timeout: 30_000 });
        const expected = JSON.parse(stdout);
        const actual = await engine.execute(sql);
        assert.deepEqual(normalize(actual.rows), expected.data, sql);
        assert.deepEqual(actual.columnTypes, expected.meta.map((column) => column.type), sql);
      }
    }
    await Promise.all([check(), check(), check()]);
  });
});
