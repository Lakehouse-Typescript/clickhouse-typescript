import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('partitions are named by value, tuple or identifier', [
  ['CREATE TABLE m (d Date, x Int8) ENGINE = MergeTree PARTITION BY toYYYYMM(d) ORDER BY x', ''],
  ['INSERT INTO m VALUES (\'2024-01-01\', 1), (\'2024-02-01\', 2), (\'2024-03-01\', 3)', ''],
  ['ALTER TABLE m DROP PARTITION \'202401\'', ''],
  ['ALTER TABLE m DROP PARTITION ID \'202402\'', ''],
  ['SELECT * FROM m', '2024-03-01\t3'],
  ['CREATE TABLE dt (d Date, x Int8) ENGINE = MergeTree PARTITION BY d ORDER BY x', ''],
  ['INSERT INTO dt VALUES (\'2024-01-01\', 1), (\'2024-02-01\', 2)', ''],
  ['ALTER TABLE dt DROP PARTITION \'x\'', 38],
  ['ALTER TABLE dt DROP PARTITION \'2024-01-01\'', ''],
  ['SELECT * FROM dt', '2024-02-01\t2'],
  ['CREATE TABLE tu (a Int8, b String, x Int8) ENGINE = MergeTree PARTITION BY (a, b) ORDER BY x', ''],
  ['INSERT INTO tu VALUES (1, \'a\', 1), (2, \'b\', 2), (3, \'c\', 3)', ''],
  ['ALTER TABLE tu DROP PARTITION (1, \'a\')', ''],
  ['ALTER TABLE tu DROP PARTITION tuple(2, \'b\')', ''],
  ['ALTER TABLE tu DROP PARTITION 1', 248],
  ['ALTER TABLE tu DROP PARTITION (1, 2, 3)', 248],
  ['SELECT * FROM tu', '3\tc\t3'],
  ['CREATE TABLE n (x Int8) ENGINE = MergeTree ORDER BY x', ''],
  ['INSERT INTO n VALUES (1)', ''],
  ['ALTER TABLE n DROP PARTITION 1', 248],
  ['ALTER TABLE n DROP PARTITION tuple()', ''],
  ['SELECT count() FROM n', '0'],
]);

testStatements('partitions are detached, attached, moved and replaced', [
  ['CREATE TABLE a (p Int8, x Int8) ENGINE = MergeTree PARTITION BY p ORDER BY x', ''],
  ['CREATE TABLE b (p Int8, x Int8) ENGINE = MergeTree PARTITION BY p ORDER BY x', ''],
  ['CREATE TABLE other (p Int8, x Int16) ENGINE = MergeTree PARTITION BY p ORDER BY x', ''],
  ['INSERT INTO a VALUES (1, 1), (2, 2), (3, 3)', ''],
  ['ALTER TABLE a DETACH PARTITION 1', ''],
  ['SELECT * FROM a ORDER BY x', `2	2
3	3`],
  ['SELECT partition_id, reason FROM system.detached_parts WHERE database = currentDatabase()', '1'],
  ['ALTER TABLE a ATTACH PARTITION 1', ''],
  ['SELECT * FROM a ORDER BY x', `1	1
2	2
3	3`],
  ['ALTER TABLE a MOVE PARTITION 2 TO TABLE b', ''],
  ['ALTER TABLE b ATTACH PARTITION 3 FROM a', ''],
  ['SELECT * FROM b ORDER BY x', `2	2
3	3`],
  ['SELECT * FROM a ORDER BY x', `1	1
3	3`],
  ['INSERT INTO b VALUES (3, 33)', ''],
  ['ALTER TABLE a REPLACE PARTITION 3 FROM b', ''],
  ['SELECT * FROM a ORDER BY x', `1	1
3	3
3	33`],
  ['ALTER TABLE a MOVE PARTITION 1 TO TABLE other', 122],
  ['ALTER TABLE a MOVE PARTITION 1 TO TABLE nosuch', 60],
  ['ALTER TABLE a CLEAR COLUMN x IN PARTITION 1', 524],
  ['SELECT * FROM a ORDER BY x', `1	1
3	3
3	33`],
]);
