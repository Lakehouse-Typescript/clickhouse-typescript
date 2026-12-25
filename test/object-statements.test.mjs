import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('DROP and UNDROP', [
  ['CREATE TABLE a (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO a VALUES (1)', ''],
  ['CREATE VIEW v AS SELECT * FROM a', ''],
  ['DROP TABLE IF EMPTY a', 705],
  ['DROP TABLE nosuch', 60],
  ['DROP TABLE IF EXISTS nosuch', ''],
  ['DROP VIEW a', 80],
  ['DROP DICTIONARY a', 80],
  ['DROP TABLE a', ''],
  ['SELECT * FROM a', 60],
  ['UNDROP TABLE a', ''],
  ['SELECT * FROM a', '1'],
  ['UNDROP TABLE a', 57],
  ['DROP TABLE v', ''],
  ['SHOW TABLES', 'a'],
]);

testStatements('RENAME and EXCHANGE', [
  ['CREATE TABLE a (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['CREATE TABLE b (s String) ENGINE = Memory', ''],
  ['INSERT INTO a VALUES (1)', ''],
  ['INSERT INTO b VALUES (\'b\')', ''],
  ['EXCHANGE TABLES a AND b', ''],
  ['SELECT * FROM a', 'b'],
  ['SELECT * FROM b', '1'],
  ['RENAME TABLE a TO b', 57],
  ['RENAME TABLE a TO c, b TO a', ''],
  ['SELECT * FROM a', '1'],
  ['SELECT * FROM c', 'b'],
  ['RENAME TABLE nosuch TO x', 60],
  ['EXCHANGE TABLES a AND nosuch', 60],
  ['RENAME TABLE IF EXISTS nosuch TO x', ''],
  ['SHOW TABLES', `a
c`],
]);

testStatements('DETACH and ATTACH', [
  ['CREATE TABLE a (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO a VALUES (1)', ''],
  ['DETACH TABLE a', ''],
  ['SELECT * FROM a', 60],
  ['CREATE TABLE a (id UInt32) ENGINE = Memory', 57],
  ['SELECT table, is_permanently FROM system.detached_tables WHERE database = currentDatabase()', 'a\t0'],
  ['ATTACH TABLE a', ''],
  ['SELECT * FROM a', '1'],
  ['ATTACH TABLE a', 57],
  ['DETACH TABLE a PERMANENTLY', ''],
  ['ATTACH TABLE a', ''],
  ['DETACH TABLE nosuch', 60],
  ['ATTACH TABLE nosuch', 390],
]);

testStatements('TRUNCATE and CHECK', [
  ['CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['CREATE TABLE l (id UInt32) ENGINE = Log', ''],
  ['INSERT INTO t VALUES (1), (2)', ''],
  ['INSERT INTO l VALUES (1)', ''],
  ['CHECK TABLE t', 'all_1_1_0\t1'],
  ['CHECK TABLE nosuch', 60],
  ['TRUNCATE TABLE t', ''],
  ['SELECT count() FROM t', '0'],
  ['TRUNCATE TABLE nosuch', 60],
  ['TRUNCATE TABLE IF EXISTS nosuch', ''],
  ['SELECT count() FROM l', '1'],
]);

testStatements('CREATE TABLE variants', [
  ['CREATE TABLE a (id UInt32 COMMENT \'key\', s String DEFAULT \'q\') ENGINE = MergeTree ORDER BY id COMMENT \'first\'', ''],
  ['CREATE TABLE b AS a', ''],
  ['SHOW CREATE TABLE b', `CREATE TABLE demo.b
(
    \`id\` UInt32 COMMENT 'key',
    \`s\` String DEFAULT 'q'
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192
COMMENT 'first'`],
  ['CREATE TABLE c AS a ENGINE = Memory', ''],
  ['SHOW CREATE TABLE c', `CREATE TABLE demo.c
(
    \`id\` UInt32 COMMENT 'key',
    \`s\` String DEFAULT 'q'
)
ENGINE = Memory
COMMENT 'first'`],
  ['CREATE TABLE d ENGINE = MergeTree ORDER BY x AS SELECT number AS x, toString(number) AS y FROM numbers(2)', ''],
  ['SELECT * FROM d ORDER BY x', `0	0
1	1`],
  ['CREATE OR REPLACE TABLE d (z Int8) ENGINE = Memory', ''],
  ['SHOW CREATE TABLE d', `CREATE TABLE demo.d
(
    \`z\` Int8
)
ENGINE = Memory`],
  ['CREATE TABLE a (id UInt32) ENGINE = Memory', 57],
  ['CREATE TABLE IF NOT EXISTS a (id UInt32) ENGINE = Memory', ''],
  ['CREATE TABLE e (a Int8, a Int8) ENGINE = Memory', 44],
  ['CREATE TABLE e (a Int8) ENGINE = NoSuchEngine', 56],
  ['CREATE TABLE e (a Int8) ENGINE = MergeTree ORDER BY nosuch', 47],
  ['CREATE TABLE e (a Int8 PRIMARY KEY, b Int8)', ''],
  ['SHOW CREATE TABLE e', `CREATE TABLE demo.e
(
    \`a\` Int8,
    \`b\` Int8
)
ENGINE = MergeTree
PRIMARY KEY tuple(a)
ORDER BY tuple(a)
SETTINGS index_granularity = 8192`],
  ['CREATE TABLE f (a Int8, f Float64) ENGINE = MergeTree PARTITION BY f ORDER BY a', 36],
]);
