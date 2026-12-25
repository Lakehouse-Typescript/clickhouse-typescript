import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('parameterized views take arguments by name', [
  ['CREATE TABLE t (id UInt32, s String) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO t VALUES (1, \'a\'), (2, \'b\'), (3, \'c\')', ''],
  ['CREATE VIEW p AS SELECT * FROM t WHERE id = {x:UInt32}', ''],
  ['SELECT * FROM p(x = 1)', '1\ta'],
  ['SELECT * FROM p(x = (SELECT 2))', '2\tb'],
  ['WITH 3 AS k SELECT * FROM p(x = k)', '3\tc'],
  ['SELECT * FROM p', 51],
  ['SELECT * FROM p(y = 1)', 456],
  ['SELECT * FROM p(x = \'q\')', 457],
  ['SELECT * FROM t(x = 1)', 46],
  ['SHOW CREATE VIEW p', `CREATE VIEW demo.p
AS SELECT *
FROM demo.t
WHERE id = {x:UInt32}`],
  ['DROP VIEW p', ''],
]);

testStatements('views with a column list and stored settings', [
  ['CREATE VIEW early (a UInt8) AS SELECT a FROM later', ''],
  ['SELECT * FROM early', 60],
  ['CREATE TABLE later (a UInt16) ENGINE = Memory', ''],
  ['INSERT INTO later VALUES (300)', ''],
  ['SELECT *, toTypeName(a) FROM early', '44\tUInt8'],
  ['CREATE VIEW v DEFINER = default SQL SECURITY DEFINER COMMENT \'one\' AS SELECT 1 AS x', ''],
  ['SHOW CREATE VIEW v', `CREATE VIEW demo.v
(
    \`x\` UInt8
)
DEFINER = default SQL SECURITY DEFINER
COMMENT 'one'
AS SELECT 1 AS x`],
  ['CREATE OR REPLACE VIEW v AS SELECT 2 AS y', ''],
  ['SELECT * FROM v', '2'],
  ['CREATE VIEW v AS SELECT 3 AS y', 57],
  ['CREATE VIEW IF NOT EXISTS v AS SELECT 3 AS y', ''],
  ['ALTER TABLE v MODIFY QUERY SELECT 4 AS z', 48],
  ['SELECT * FROM v', '2'],
  ['INSERT INTO v VALUES (1)', 48],
]);

testStatements('MODIFY QUERY of a materialized view keeps the target', [
  ['CREATE TABLE t (id UInt32, s String) ENGINE = MergeTree ORDER BY id', ''],
  ['CREATE TABLE tgt (id UInt64, s String, z Int8) ENGINE = MergeTree ORDER BY id', ''],
  ['CREATE MATERIALIZED VIEW a TO tgt AS SELECT id, s FROM t', ''],
  ['INSERT INTO t VALUES (1, \'q\')', ''],
  ['ALTER TABLE a MODIFY QUERY SELECT id * 10 AS id, 5 AS z FROM t', ''],
  ['INSERT INTO t VALUES (2, \'r\')', ''],
  ['SELECT * FROM tgt ORDER BY id', `1	q	0
20		5`],
  ['SHOW CREATE TABLE a', `CREATE MATERIALIZED VIEW demo.a TO demo.tgt
(
    \`id\` UInt64,
    \`z\` UInt8
)
AS SELECT
    id * 10 AS id,
    5 AS z
FROM demo.t`],
  ['DROP TABLE a', ''],
  ['SELECT count() FROM tgt', '2'],
]);

testStatements('FINAL reaches the tables below', [
  ['CREATE TABLE rm (id UInt32, v UInt32) ENGINE = ReplacingMergeTree(v) ORDER BY id', ''],
  ['SYSTEM STOP MERGES rm', ''],
  ['INSERT INTO rm VALUES (1, 1)', ''],
  ['INSERT INTO rm VALUES (1, 2)', ''],
  ['SELECT * FROM rm FINAL', '1\t2'],
  ['SELECT * FROM rm SETTINGS final = 1', '1\t2'],
  ['CREATE VIEW f AS SELECT * FROM rm', ''],
  ['SELECT count() FROM f SETTINGS final = 1', '1'],
  ['SELECT * FROM system.one FINAL', 181],
  ['SELECT * FROM (SELECT 1) FINAL', 1],
]);
