import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('columns are added, moved, renamed and dropped', [
  ['CREATE TABLE a (id UInt32, c1 Int8, s String) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO a VALUES (1, 1, \'x\'), (2, 2, \'y\')', ''],
  ['ALTER TABLE a ADD COLUMN n Nullable(Int64) AFTER id, ADD COLUMN f Int8 DEFAULT c1 + 1 FIRST', ''],
  ['SELECT * FROM a ORDER BY id', `2	1	\\N	1	x
3	2	\\N	2	y`],
  ['ALTER TABLE a RENAME COLUMN s TO s2, DROP COLUMN n', ''],
  ['ALTER TABLE a ADD COLUMN s2 Int8', 15],
  ['ALTER TABLE a ADD COLUMN IF NOT EXISTS s2 Int8', ''],
  ['ALTER TABLE a DROP COLUMN c1', 44],
  ['ALTER TABLE a DROP COLUMN nosuch', 10],
  ['ALTER TABLE a DROP COLUMN IF EXISTS nosuch', ''],
  ['ALTER TABLE a DROP COLUMN id', 524],
  ['ALTER TABLE a RENAME COLUMN s2 TO c1', 15],
  ['ALTER TABLE a COMMENT COLUMN s2 \'text\', MODIFY COLUMN c1 COMMENT \'number\'', ''],
  ['ALTER TABLE a MODIFY COLUMN f REMOVE DEFAULT', ''],
  ['SHOW CREATE TABLE a', `CREATE TABLE demo.a
(
    \`f\` Int8,
    \`id\` UInt32,
    \`c1\` Int8 COMMENT 'number',
    \`s2\` String COMMENT 'text'
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['SELECT * FROM a ORDER BY id', `0	1	1	x
0	2	2	y`],
  ['ALTER TABLE a CLEAR COLUMN s2 SETTINGS mutations_sync = 2', ''],
  ['SELECT * FROM a ORDER BY id', `0	1	1	
0	2	2`],
]);

testStatements('several commands are checked together before anything changes', [
  ['CREATE TABLE e (id UInt8, e Enum8(\'a\' = 1, \'b\' = 2), d DateTime) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO e VALUES (1, \'a\', 0), (2, \'b\', 0)', ''],
  ['ALTER TABLE e ADD COLUMN z Int8, DROP COLUMN nosuch', 10],
  ['ALTER TABLE e RENAME COLUMN e TO x, RENAME COLUMN d TO x', 15],
  ['ALTER TABLE e DROP COLUMN d, MODIFY COLUMN d String', 10],
  ['SHOW CREATE TABLE e', `CREATE TABLE demo.e
(
    \`id\` UInt8,
    \`e\` Enum8('a' = 1, 'b' = 2),
    \`d\` DateTime
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['ALTER TABLE e MODIFY COLUMN e ADD ENUM VALUES(\'c\' = 3)', ''],
  ['INSERT INTO e VALUES (3, \'c\', 0)', ''],
  ['SELECT id, e FROM e ORDER BY id', `1	a
2	b
3	c`],
  ['ALTER TABLE e ADD COLUMN x UInt8, MODIFY ORDER BY (id, x)', ''],
  ['ALTER TABLE e DROP COLUMN x', 524],
  ['ALTER TABLE e MODIFY ORDER BY (id, nosuch)', 47],
  ['SHOW CREATE TABLE e', `CREATE TABLE demo.e
(
    \`id\` UInt8,
    \`e\` Enum8('a' = 1, 'b' = 2, 'c' = 3),
    \`d\` DateTime,
    \`x\` UInt8
)
ENGINE = MergeTree
PRIMARY KEY id
ORDER BY (id, x)
SETTINGS index_granularity = 8192`],
]);

testStatements('indexes, constraints, projections, settings and TTL', [
  ['CREATE TABLE a (id UInt32, b Int8, s String, d DateTime) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO a VALUES (1, 1, \'x\', \'2100-01-01 00:00:00\'), (2, 2, \'y\', \'2100-01-01 00:00:00\')', ''],
  ['ALTER TABLE a ADD INDEX i1 b TYPE minmax GRANULARITY 2', ''],
  ['ALTER TABLE a ADD INDEX i1 b TYPE minmax', 44],
  ['ALTER TABLE a ADD INDEX i2 s TYPE bloom_filter FIRST', ''],
  ['ALTER TABLE a ADD INDEX i4 nosuch TYPE minmax', 47],
  ['ALTER TABLE a DROP COLUMN s', 47],
  ['ALTER TABLE a DROP INDEX i2, DROP COLUMN s', ''],
  ['ALTER TABLE a DROP INDEX i2', 36],
  ['ALTER TABLE a ADD CONSTRAINT c1 CHECK b > 0', ''],
  ['INSERT INTO a VALUES (3, 0, 0)', 469],
  ['ALTER TABLE a DROP CONSTRAINT nosuch', 36],
  ['ALTER TABLE a ADD PROJECTION p (SELECT b ORDER BY b)', ''],
  ['ALTER TABLE a MODIFY SETTING max_parts_to_merge_at_once = 5', ''],
  ['ALTER TABLE a MODIFY SETTING nosuch_setting = 5', 115],
  ['ALTER TABLE a MODIFY SETTING index_granularity = 5', 472],
  ['ALTER TABLE a MODIFY TTL d + INTERVAL 1 MONTH', ''],
  ['ALTER TABLE a MODIFY TTL b', 450],
  ['ALTER TABLE a MODIFY COMMENT \'all of it\'', ''],
  ['SHOW CREATE TABLE a', `CREATE TABLE demo.a
(
    \`id\` UInt32,
    \`b\` Int8,
    \`d\` DateTime,
    INDEX i1 b TYPE minmax GRANULARITY 2,
    CONSTRAINT c1 CHECK b > 0,
    PROJECTION p
    (
        SELECT b
        ORDER BY b
    )
)
ENGINE = MergeTree
ORDER BY id
TTL d + toIntervalMonth(1)
SETTINGS index_granularity = 8192, max_parts_to_merge_at_once = 5
COMMENT 'all of it'`],
  ['ALTER TABLE a DROP CONSTRAINT c1, DROP PROJECTION p, DROP INDEX i1, REMOVE TTL, RESET SETTING max_parts_to_merge_at_once, MODIFY COMMENT \'\'',
    62],
  ['SHOW CREATE TABLE a', `CREATE TABLE demo.a
(
    \`id\` UInt32,
    \`b\` Int8,
    \`d\` DateTime,
    INDEX i1 b TYPE minmax GRANULARITY 2,
    CONSTRAINT c1 CHECK b > 0,
    PROJECTION p
    (
        SELECT b
        ORDER BY b
    )
)
ENGINE = MergeTree
ORDER BY id
TTL d + toIntervalMonth(1)
SETTINGS index_granularity = 8192, max_parts_to_merge_at_once = 5
COMMENT 'all of it'`],
  ['SELECT * FROM a ORDER BY id', `1	1	2100-01-01 00:00:00
2	2	2100-01-01 00:00:00`],
]);

testStatements('Nested columns stay consistent', [
  ['CREATE TABLE t (a Int8, n Nested(x UInt8, y String)) ENGINE = MergeTree ORDER BY a', ''],
  ['INSERT INTO t (a, n.x) VALUES (5, [1, 2])', ''],
  ['INSERT INTO t (a, n.x, n.y) VALUES (6, [1, 2], [\'\'])', 190],
  ['INSERT INTO t (a, n.y) SELECT 8, [\'q\', \'r\']', ''],
  ['SELECT * FROM t ORDER BY a', `5	[1,2]	['','']
8	[0,0]	['q','r']`],
  ['ALTER TABLE t DROP COLUMN n', ''],
  ['SHOW CREATE TABLE t', `CREATE TABLE demo.t
(
    \`a\` Int8
)
ENGINE = MergeTree
ORDER BY a
SETTINGS index_granularity = 8192`],
]);
