import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('NULL in partition keys', [
  ['CREATE TABLE p0 (k UInt32, p Nullable(UInt32)) ENGINE = MergeTree PARTITION BY p ORDER BY k', 44],
  ['CREATE TABLE p1 (k UInt32, p Nullable(UInt32)) ENGINE = MergeTree PARTITION BY p ORDER BY k SETTINGS allow_nullable_key = 1', ''],
  ['INSERT INTO p1 VALUES (1, 1), (2, NULL), (3, 2), (4, NULL)', ''],
  ['SELECT * FROM p1 ORDER BY k', `1	1
2	\\N
3	2
4	\\N`],
  ['SELECT partition, partition_id, rows FROM system.parts WHERE database = currentDatabase() AND table = \'p1\' AND active ORDER BY name', `1	1	1
2	2	1
ᴺᵁᴸᴸ	2b16b490a87466b6a6d34fd9027f3c3d	2`],
  ['SELECT k, _partition_id, _partition_value, _part FROM p1 ORDER BY k', `1	1	(1)	1_1_1_0
2	2b16b490a87466b6a6d34fd9027f3c3d	(NULL)	2b16b490a87466b6a6d34fd9027f3c3d_2_2_0
3	2	(2)	2_3_3_0
4	2b16b490a87466b6a6d34fd9027f3c3d	(NULL)	2b16b490a87466b6a6d34fd9027f3c3d_2_2_0`],
  ['SELECT k FROM p1 WHERE p IS NULL ORDER BY k', `2
4`],
  ['SELECT k FROM p1 WHERE p = 1', '1'],
  ['SELECT k FROM p1 WHERE p > 0 ORDER BY k', `1
3`],
  ['SELECT k FROM p1 WHERE p IS NOT NULL ORDER BY k', `1
3`],
  ['INSERT INTO p1 VALUES (5, NULL)', ''],
  ['OPTIMIZE TABLE p1 PARTITION NULL FINAL', ''],
  ['OPTIMIZE TABLE p1 PARTITION ID \'NULL\' FINAL', ''],
  ['SELECT partition, partition_id, rows FROM system.parts WHERE database = currentDatabase() AND table = \'p1\' AND active ORDER BY name', `1	1	1
2	2	1
ᴺᵁᴸᴸ	2b16b490a87466b6a6d34fd9027f3c3d	3`],
  ['ALTER TABLE p1 DETACH PARTITION NULL', ''],
  ['SELECT * FROM p1 ORDER BY k', `1	1
3	2`],
  ['SELECT partition_id FROM system.detached_parts WHERE database = currentDatabase() AND table = \'p1\'', '2b16b490a87466b6a6d34fd9027f3c3d'],
  ['ALTER TABLE p1 ATTACH PARTITION NULL', ''],
  ['SELECT * FROM p1 ORDER BY k', `1	1
2	\\N
3	2
4	\\N
5	\\N`],
  ['ALTER TABLE p1 DROP PARTITION 1', ''],
  ['ALTER TABLE p1 DROP PARTITION tuple(2)', ''],
  ['SELECT * FROM p1 ORDER BY k', `2	\\N
4	\\N
5	\\N`],
  ['ALTER TABLE p1 DROP PARTITION tuple(NULL)', ''],
  ['SELECT * FROM p1 ORDER BY k', ''],
  ['INSERT INTO p1 VALUES (6, NULL), (7, 0)', ''],
  ['ALTER TABLE p1 DROP PARTITION 0', ''],
  ['SELECT * FROM p1 ORDER BY k', '6\t\\N'],
  ['ALTER TABLE p1 UPDATE k = 60 WHERE 1 SETTINGS mutations_sync = 2', 420],
  ['CREATE TABLE p2 (k UInt32, a Nullable(String), b Nullable(Date)) ENGINE = MergeTree PARTITION BY (a, b) ORDER BY k SETTINGS allow_nullable_key = 1',
    ''],
  ['INSERT INTO p2 VALUES (1, \'x\', \'2024-01-01\'), (2, NULL, \'2024-01-01\'), (3, \'x\', NULL), (4, NULL, NULL), (5, \'\', \'1970-01-01\')', ''],
  ['SELECT partition, partition_id, rows FROM system.parts WHERE database = currentDatabase() AND table = \'p2\' AND active ORDER BY name', `('','1970-01-01')	4742f4989129886c8aae9bcc8f7a8086	1
(NULL,NULL)	8788984817bcb1b757cd9b5f3429dc8d	1
(NULL,'2024-01-01')	93e6b5ace2b901239e8ff9c7c1cba441	1
('x','2024-01-01')	be6cd00945f6e882e5f67dd6d62ecda6	1
('x',NULL)	d26cade8b62ae9a759b7148d4263f145	1`],
  ['SELECT k, _partition_value FROM p2 ORDER BY k', `1	('x','2024-01-01')
2	(NULL,'2024-01-01')
3	('x',NULL)
4	(NULL,NULL)
5	('','1970-01-01')`],
  ['ALTER TABLE p2 DROP PARTITION (NULL, \'2024-01-01\')', ''],
  ['SELECT k FROM p2 ORDER BY k', `1
3
4
5`],
  ['ALTER TABLE p2 DROP PARTITION (\'x\', NULL)', ''],
  ['SELECT k FROM p2 ORDER BY k', `1
4
5`],
  ['ALTER TABLE p2 DETACH PARTITION (NULL, NULL)', ''],
  ['SELECT k FROM p2 ORDER BY k', `1
5`],
  ['ALTER TABLE p2 ATTACH PARTITION (NULL, NULL)', ''],
  ['SELECT k, a, b FROM p2 ORDER BY k', `1	x	2024-01-01
4	\\N	\\N
5		1970-01-01`],
  ['CREATE TABLE p3 (k UInt32, d Nullable(DateTime(\'UTC\'))) ENGINE = MergeTree PARTITION BY toYYYYMM(d) ORDER BY k SETTINGS allow_nullable_key = 1',
    ''],
  ['INSERT INTO p3 VALUES (1, \'2024-01-05 00:00:00\'), (2, NULL), (3, \'2024-02-05 00:00:00\')', ''],
  ['SELECT partition, partition_id, rows FROM system.parts WHERE database = currentDatabase() AND table = \'p3\' AND active ORDER BY name', `202401	202401	1
202402	202402	1
ᴺᵁᴸᴸ	2b16b490a87466b6a6d34fd9027f3c3d	1`],
  ['SELECT k FROM p3 WHERE d >= \'2024-02-01 00:00:00\'', '3'],
  ['SELECT k FROM p3 WHERE d IS NULL', '2'],
  ['SELECT count() FROM p3 WHERE toYYYYMM(d) = 202401', '1'],
  ['ALTER TABLE p3 DROP PARTITION 202401', ''],
  ['ALTER TABLE p3 DROP PARTITION NULL', ''],
  ['SELECT * FROM p3 ORDER BY k', '3\t2024-02-05 00:00:00'],
  ['CREATE TABLE p4 (k Nullable(UInt32), v String) ENGINE = MergeTree ORDER BY k SETTINGS allow_nullable_key = 1', ''],
  ['INSERT INTO p4 VALUES (2, \'b\'), (NULL, \'n\'), (1, \'a\')', ''],
  ['SELECT * FROM p4', `1	a
2	b
\\N	n`],
  ['SELECT v FROM p4 WHERE k IS NULL', 'n'],
  ['SELECT v FROM p4 WHERE k = 1', 'a'],
  ['SELECT v FROM p4 WHERE k > 1', 'b'],
  ['SHOW CREATE TABLE p1', `CREATE TABLE demo.p1
(
    \`k\` UInt32,
    \`p\` Nullable(UInt32)
)
ENGINE = MergeTree
PARTITION BY p
ORDER BY k
SETTINGS allow_nullable_key = 1, index_granularity = 8192`],
  ['CREATE TABLE p5 AS p1', ''],
  ['ALTER TABLE p5 ATTACH PARTITION NULL FROM p1', ''],
  ['SELECT * FROM p5', '6\t\\N'],
  ['ALTER TABLE p1 MOVE PARTITION NULL TO TABLE p5', ''],
  ['SELECT * FROM p5', `6	\\N
6	\\N`],
  ['CREATE TABLE p6 (k UInt32, a LowCardinality(Nullable(String))) ENGINE = MergeTree PARTITION BY a ORDER BY k SETTINGS allow_nullable_key = 1', ''],
  ['INSERT INTO p6 VALUES (1, \'x\'), (2, NULL)', ''],
  ['SELECT partition, partition_id FROM system.parts WHERE database = currentDatabase() AND table = \'p6\' AND active ORDER BY name', `ᴺᵁᴸᴸ	2b16b490a87466b6a6d34fd9027f3c3d
x	8b8f0fede53df97513a9fb4cb19dc1e4`],
  ['ALTER TABLE p6 DROP PARTITION NULL', ''],
  ['SELECT * FROM p6', '1\tx'],
  ['CREATE TABLE p7 (k UInt32, a UInt8) ENGINE = MergeTree PARTITION BY a ORDER BY k', ''],
  ['ALTER TABLE p7 DROP PARTITION NULL', 53],
  ['CREATE TABLE p8 (k UInt32, a Array(Nullable(UInt8))) ENGINE = MergeTree PARTITION BY a ORDER BY k SETTINGS allow_nullable_key = 1', ''],
  ['CREATE TABLE p10 (k UInt32, p Nullable(UInt32)) ENGINE = MergeTree PARTITION BY ifNull(p, 7) ORDER BY k', ''],
  ['INSERT INTO p10 VALUES (1, NULL)', ''],
  ['SELECT partition FROM system.parts WHERE database = currentDatabase() AND table = \'p10\' AND active', '7'],
]);

testStatements('NULL in sorting keys', [
  ['CREATE TABLE s1 (a Nullable(Int32), b Nullable(String), v UInt64) ENGINE = MergeTree ORDER BY (a, b) SETTINGS allow_nullable_key = 1, index_granularity = 4',
    ''],
  ['INSERT INTO s1 SELECT if(number % 5 = 0, NULL, number % 20 - 10), if(number % 7 = 0, NULL, toString(number % 3)), number FROM numbers(100)', ''],
  ['INSERT INTO s1 SELECT if(number % 4 = 0, NULL, number % 20 - 10), if(number % 6 = 0, NULL, toString(number % 3)), number FROM numbers(100, 50)',
    ''],
  ['SELECT count(), sum(v) FROM s1 WHERE a IS NULL', '33\t2562'],
  ['SELECT count(), sum(v) FROM s1 WHERE a IS NOT NULL', '117\t8613'],
  ['SELECT count(), sum(v) FROM s1 WHERE a = 3', '7\t511'],
  ['SELECT count(), sum(v) FROM s1 WHERE a > 3', '35\t2686'],
  ['SELECT count(), sum(v) FROM s1 WHERE a >= 9', '7\t553'],
  ['SELECT count(), sum(v) FROM s1 WHERE a > 9', '0\t0'],
  ['SELECT count(), sum(v) FROM s1 WHERE a < -5', '29\t1948'],
  ['SELECT count(), sum(v) FROM s1 WHERE a <= -9', '8\t568'],
  ['SELECT count(), sum(v) FROM s1 WHERE a != 3', '110\t8102'],
  ['SELECT count(), sum(v) FROM s1 WHERE NOT (a > 3)', '82\t5927'],
  ['SELECT count(), sum(v) FROM s1 WHERE a IN (1, 2, 3)', '19\t1268'],
  ['SELECT count(), sum(v) FROM s1 WHERE a IN (1, NULL)', '7\t497'],
  ['SELECT count(), sum(v) FROM s1 WHERE a IS NULL AND b = \'1\'', '10\t835'],
  ['SELECT count(), sum(v) FROM s1 WHERE a = NULL', '0\t0'],
  ['SELECT count(), sum(v) FROM s1 WHERE a <=> NULL', '33\t2562'],
  ['OPTIMIZE TABLE s1 FINAL', ''],
  ['SELECT count(), sum(v) FROM s1 WHERE a IS NULL', '33\t2562'],
  ['SELECT count(), sum(v) FROM s1 WHERE a > 3', '35\t2686'],
  ['SELECT a, b, min(v) FROM s1 GROUP BY a, b ORDER BY a, b LIMIT 5', `-9	0	81
-9	1	1
-9	2	41
-9	\\N	21
-8	1	22`],
  ['SELECT a, b, v FROM s1 ORDER BY a DESC, b DESC, v LIMIT 5', `9	2	59
9	2	119
9	1	19
9	1	79
9	1	139`],
  ['SELECT a, b, v FROM s1 ORDER BY a DESC NULLS FIRST, b NULLS FIRST, v LIMIT 5', `\\N	\\N	0
\\N	\\N	35
\\N	\\N	70
\\N	\\N	108
\\N	\\N	120`],
  ['SELECT DISTINCT a FROM s1 ORDER BY a LIMIT 3', `-9
-8
-7`],
  ['ALTER TABLE s1 DELETE WHERE a IS NULL SETTINGS mutations_sync = 2', ''],
  ['SELECT count(), sum(v) FROM s1', '117\t8613'],
  ['CREATE TABLE s2 (k Nullable(UInt8), v UInt64) ENGINE = ReplacingMergeTree ORDER BY k SETTINGS allow_nullable_key = 1', ''],
  ['INSERT INTO s2 VALUES (NULL, 1), (1, 2)', ''],
  ['INSERT INTO s2 VALUES (NULL, 3), (0, 4)', ''],
  ['SELECT * FROM s2 FINAL ORDER BY k', `0	4
1	2
\\N	3`],
  ['OPTIMIZE TABLE s2 FINAL', ''],
  ['SELECT * FROM s2', `0	4
1	2
\\N	3`],
  ['CREATE TABLE s3 (k Nullable(UInt8), v UInt64) ENGINE = SummingMergeTree ORDER BY k SETTINGS allow_nullable_key = 1', ''],
  ['INSERT INTO s3 VALUES (NULL, 1), (1, 2), (NULL, 5)', ''],
  ['INSERT INTO s3 VALUES (NULL, 3), (0, 4)', ''],
  ['OPTIMIZE TABLE s3 FINAL', ''],
  ['SELECT * FROM s3', `0	4
1	2
\\N	9`],
  ['CREATE TABLE s4 (k Nullable(Float64), l LowCardinality(Nullable(String)), v UInt64) ENGINE = MergeTree ORDER BY (k, l) SETTINGS allow_nullable_key = 1',
    ''],
  ['INSERT INTO s4 VALUES (NULL, \'a\', 1), (nan, NULL, 2), (1.5, \'b\', 3), (inf, \'c\', 4), (-inf, NULL, 5), (1.5, NULL, 6)', ''],
  ['SELECT * FROM s4', `-inf	\\N	5
1.5	b	3
1.5	\\N	6
inf	c	4
nan	\\N	2
\\N	a	1`],
  ['SELECT v FROM s4 WHERE k > 1 ORDER BY v', `3
4
6`],
  ['CREATE TABLE s5 (k UInt32, n Nullable(UInt32)) ENGINE = MergeTree ORDER BY k', ''],
  ['ALTER TABLE s5 ADD COLUMN m Nullable(UInt8), MODIFY ORDER BY (k, m)', 44],
  ['CREATE TABLE s6 (k UInt32, t Tuple(Nullable(UInt8), String)) ENGINE = MergeTree ORDER BY t', 44],
  ['CREATE TABLE s7 (k UInt32, t Nullable(UInt32)) ENGINE = MergeTree ORDER BY k PARTITION BY (k % 2, t) SETTINGS allow_nullable_key = 1', ''],
  ['INSERT INTO s7 VALUES (1, NULL), (2, 3)', ''],
  ['SELECT partition, partition_id FROM system.parts WHERE database = currentDatabase() AND table = \'s7\' AND active ORDER BY partition', `(0,3)	0-3
(1,NULL)	f283c9e8c2ce7df0f21827431fb7b357`],
  ['ALTER TABLE s7 DROP PARTITION (1, NULL)', ''],
  ['SELECT * FROM s7', '2\t3'],
  ['ALTER TABLE s7 UPDATE t = 4 WHERE 1', 420],
  ['ALTER TABLE s7 DELETE IN PARTITION (0, 3) WHERE 1 SETTINGS mutations_sync = 2', ''],
  ['SELECT * FROM s7', ''],
  ['CREATE TABLE q1 (k UInt32, t Array(Nullable(UInt8))) ENGINE = MergeTree ORDER BY k PARTITION BY t', 44],
  ['CREATE TABLE q2 (k UInt32, t Array(Nullable(UInt8))) ENGINE = MergeTree ORDER BY t', 44],
  ['CREATE TABLE q3 (k UInt32, t Map(String, Nullable(UInt8))) ENGINE = MergeTree ORDER BY t', 44],
  ['CREATE TABLE q4 (k UInt32, t Tuple(a UInt8, b Array(Nullable(UInt8)))) ENGINE = MergeTree ORDER BY t', 44],
  ['CREATE TABLE q5 (k UInt32, t Tuple(a Nullable(UInt8), b UInt8)) ENGINE = MergeTree ORDER BY t SETTINGS allow_nullable_key = 1', ''],
  ['INSERT INTO q5 VALUES (1, (NULL, 1)), (2, (1, 2)), (3, (0, 3))', ''],
  ['SELECT * FROM q5', `3	(0,3)
2	(1,2)
1	(NULL,1)`],
  ['SELECT k FROM q5 WHERE t = (1, 2)', '2'],
  ['SELECT k FROM q5 WHERE t.a IS NULL', '1'],
]);
