import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('attached parts get the current types of the columns', [
  ['CREATE TABLE a1 (k UInt32, d Decimal(18, 4), t DateTime64(3, \'UTC\'), s String, n UInt32) ENGINE = MergeTree ORDER BY k', ''],
  ['INSERT INTO a1 VALUES (1, 12.3456, \'2024-01-02 03:04:05.678\', \'17\', 5), (2, -0.5, \'1999-12-31 23:59:59.999\', \'18\', 6)', ''],
  ['ALTER TABLE a1 DETACH PARTITION tuple()', ''],
  ['INSERT INTO a1 VALUES (3, 7.7777, \'2024-01-02 03:04:05.001\', \'19\', 7)', ''],
  ['ALTER TABLE a1 MODIFY COLUMN d Decimal(18, 2), MODIFY COLUMN t DateTime64(6, \'UTC\'), MODIFY COLUMN s UInt16, MODIFY COLUMN n String', ''],
  ['ALTER TABLE a1 ATTACH PARTITION tuple()', ''],
  ['SELECT * FROM a1 ORDER BY k', `1	12.34	2024-01-02 03:04:05.678000	17	5
2	-0.5	1999-12-31 23:59:59.999000	18	6
3	7.77	2024-01-02 03:04:05.001000	19	7`],
  ['OPTIMIZE TABLE a1 FINAL', ''],
  ['SELECT * FROM a1 WHERE d < 10 ORDER BY k', `2	-0.5	1999-12-31 23:59:59.999000	18	6
3	7.77	2024-01-02 03:04:05.001000	19	7`],
  ['SELECT sum(d), max(t) FROM a1', '19.61\t2024-01-02 03:04:05.678000'],
  ['CREATE TABLE a2 (k UInt32, v Nullable(Int32), l LowCardinality(String), e Enum8(\'a\' = 1, \'b\' = 2), w Decimal(9, 2)) ENGINE = MergeTree ORDER BY k',
    ''],
  ['INSERT INTO a2 VALUES (1, NULL, \'x\', \'a\', 1.25), (2, 7, \'y\', \'b\', 2.5)', ''],
  ['ALTER TABLE a2 DETACH PARTITION tuple()', ''],
  ['ALTER TABLE a2 MODIFY COLUMN v Int64 DEFAULT 42, MODIFY COLUMN l String, MODIFY COLUMN e Enum8(\'a\' = 1, \'b\' = 2, \'c\' = 3), MODIFY COLUMN w Decimal(38, 6)',
    ''],
  ['ALTER TABLE a2 ATTACH PARTITION tuple()', ''],
  ['SELECT * FROM a2 ORDER BY k', `1	42	x	a	1.25
2	7	y	b	2.5`],
  ['CREATE TABLE a3 (k UInt32, d Decimal(18, 4), INDEX i d * 2 TYPE minmax) ENGINE = MergeTree ORDER BY k', ''],
  ['INSERT INTO a3 VALUES (1, 1.2345), (2, 2.3456), (3, 3.4567)', ''],
  ['DELETE FROM a3 WHERE k = 2', ''],
  ['ALTER TABLE a3 DETACH PARTITION tuple()', ''],
  ['ALTER TABLE a3 MODIFY COLUMN d Decimal(18, 1)', ''],
  ['ALTER TABLE a3 ATTACH PARTITION tuple()', ''],
  ['SELECT * FROM a3 ORDER BY k', `1	1.2
3	3.4`],
  ['SELECT * FROM a3 WHERE d * 2 > 5', '3\t3.4'],
  ['ALTER TABLE a3 UPDATE d = d + 1 WHERE k = 1 SETTINGS mutations_sync = 1', ''],
  ['SELECT * FROM a3 ORDER BY k', `1	2.2
3	3.4`],
]);
