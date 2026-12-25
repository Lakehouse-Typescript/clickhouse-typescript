import assert from 'node:assert/strict';
import test from 'node:test';
import { checkAnswers } from './helpers/answers.mjs';
import { withFormatServer } from './helpers/format-server.mjs';

const TABLE = 'CREATE TABLE emp (u UInt8, s String, d Date, au Array(UInt8)) ENGINE = MergeTree ORDER BY u';

test('mistakes in a query are found on an empty table as well', async () => {
  await checkAnswers([
    ['SELECT nope FROM emp', 47],
    ['SELECT u FROM emp WHERE nope = 1', 47],
    ['SELECT u + nope FROM emp', 47],
    ['SELECT count() FROM emp WHERE nope = 1', 47],
    ['SELECT u FROM emp ORDER BY nope', 47],
    ['SELECT u FROM emp GROUP BY nope', 47],
    ['SELECT nofunc(u) FROM emp', 46],
    ['SELECT s + 1 FROM emp', 43],
    ['SELECT u FROM emp WHERE s + 1', 43],
    ['SELECT lower(u) FROM emp', 43],
    ["SELECT u FROM emp WHERE u = 'abc'", 53],
    ["SELECT u FROM emp WHERE d = 'abc'", 38],
    ['SELECT u FROM emp WHERE s', 59],
    ['SELECT a.nope FROM emp AS a INNER JOIN emp AS b ON a.u = b.u', 47],
    ['SELECT a.u FROM emp AS a INNER JOIN emp AS b ON a.nope = b.u', 47],
    ['SELECT * FROM (SELECT nope FROM emp)', 47],
    ['SELECT nope FROM (SELECT u FROM emp WHERE 0)', 47],
    ['WITH c AS (SELECT u FROM emp) SELECT nope FROM c', 47],
    ['SELECT sum(s) FROM emp', 43],
    ['SELECT sum(u, u) FROM emp', 42],
    ['SELECT if(0, intDiv(1, 0), 1) AS x FROM emp', ''],
    ['SELECT u FROM emp WHERE 0 AND intDiv(1, 0)', 153],
    ["SELECT intDiv(1, u), 1 % u, toDate(s), splitByChar(',', s) FROM emp", ''],
    ["SELECT CAST(s AS UInt8), toUInt32(s), JSONExtractInt(s, 'a') FROM emp", ''],
    ['SELECT arrayMap(x -> x + u, au) FROM emp', ''],
    ["SELECT u IN (1, 'abc') FROM emp", 53],
  ], [TABLE]);
});

test('an update that cannot work is refused and does not hold up later ones', async () => {
  await withFormatServer(async (request) => {
    const settings = { mutations_sync: '1' };
    await request('CREATE TABLE items (id UInt32, price UInt8, name String) ENGINE = MergeTree ORDER BY id');
    for (const [sql, error] of [
      ["ALTER TABLE items UPDATE price = nope WHERE 1", 47],
      ["ALTER TABLE items UPDATE price = 'abc' WHERE 1", 6],
      ["ALTER TABLE items UPDATE price = 1 WHERE name + 1", 43],
      ["ALTER TABLE items DELETE WHERE nofunc(id)", 46],
    ]) assert.equal((await request(sql, settings)).error, error, sql);
    await request("INSERT INTO items VALUES (1, 5, 'a')");
    const update = await request('ALTER TABLE items UPDATE price = price + 1 WHERE id = 1', settings);
    assert.equal(update.error, undefined, String(update.body));
    assert.equal((await request('SELECT price FROM items')).body.toString(), '6\n');
  });
});
