import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('Log tables keep their data and refuse mutations', [
  ['CREATE TABLE l (a Int8, b String DEFAULT \'x\') ENGINE = Log', ''],
  ['INSERT INTO l (a) VALUES (3), (1)', ''],
  ['INSERT INTO l VALUES (2, \'y\')', ''],
  ['SELECT * FROM l', `3	x
1	x
2	y`],
  ['ALTER TABLE l ADD COLUMN c Int8', 48],
  ['ALTER TABLE l DELETE WHERE a = 1', 48],
  ['DELETE FROM l WHERE a = 1', 36],
  ['ALTER TABLE l MODIFY COMMENT \'x\'', ''],
  ['OPTIMIZE TABLE l', 48],
  ['SELECT * FROM l FINAL', 181],
  ['SHOW CREATE TABLE l', `CREATE TABLE demo.l
(
    \`a\` Int8,
    \`b\` String DEFAULT 'x'
)
ENGINE = Log
COMMENT 'x'`],
  ['SELECT engine_full, total_rows FROM system.tables WHERE database = currentDatabase()', 'Log\t3'],
  ['TRUNCATE TABLE l', ''],
  ['SELECT count() FROM l', '0'],
  ['CREATE TABLE tl (a Int8) ENGINE = TinyLog', ''],
  ['CREATE TABLE sl (a Int8) ENGINE = StripeLog', ''],
  ['INSERT INTO tl VALUES (1)', ''],
  ['INSERT INTO sl VALUES (2)', ''],
  ['SELECT * FROM tl UNION ALL SELECT * FROM sl ORDER BY a', `1
2`],
  ['CREATE TABLE bad (a Int8) ENGINE = Log ORDER BY a', 36],
  ['CREATE TABLE bad (a Int8) ENGINE = Log(1)', 42],
]);

testStatements('Buffer tables pass rows on to their target', [
  ['CREATE TABLE dst (a Int8, z Int8) ENGINE = MergeTree ORDER BY a', ''],
  ['CREATE TABLE bu (a Int8, q String) ENGINE = Buffer(currentDatabase(), \'dst\', 1, 10, 100, 10, 1000, 10000, 1000000)', ''],
  ['INSERT INTO bu VALUES (1, \'x\')', ''],
  ['SELECT * FROM bu', '1\tx'],
  ['SELECT * FROM dst', ''],
  ['OPTIMIZE TABLE bu', ''],
  ['SELECT * FROM dst', '1\t0'],
  ['ALTER TABLE bu ADD COLUMN z Int8', ''],
  ['INSERT INTO bu VALUES (3, \'x\', 4)', ''],
  ['SELECT count() FROM bu', '2'],
  ['SHOW CREATE TABLE bu', `CREATE TABLE demo.bu
(
    \`a\` Int8,
    \`q\` String,
    \`z\` Int8
)
ENGINE = Buffer('demo', 'dst', 1, 10, 100, 10, 1000, 10000, 1000000)`],
  ['DROP TABLE bu', ''],
  ['SELECT * FROM dst ORDER BY a', `1	0
3	4`],
  ['CREATE TABLE zero (a Int8) ENGINE = Buffer(currentDatabase(), \'x\', 0, 10, 100, 1, 2, 10000, 1000000)', 36],
]);

testStatements('Set and Null tables', [
  ['CREATE TABLE st (x UInt8, y String) ENGINE = Set', ''],
  ['INSERT INTO st VALUES (1, \'a\'), (3, \'b\')', ''],
  ['SELECT number FROM numbers(5) WHERE (number, \'a\') IN st', '1'],
  ['SELECT * FROM st', 48],
  ['CREATE TABLE nu (a Int8) ENGINE = Null', ''],
  ['INSERT INTO nu VALUES (1)', ''],
  ['SELECT count() FROM nu', '0'],
  ['ALTER TABLE nu ADD COLUMN b Int8', ''],
  ['SHOW CREATE TABLE nu', `CREATE TABLE demo.nu
(
    \`a\` Int8,
    \`b\` Int8
)
ENGINE = \`Null\``],
]);
