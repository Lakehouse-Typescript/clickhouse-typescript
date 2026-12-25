import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('Values of columns that parts do not store', [
  ['CREATE TABLE a (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO a VALUES (1), (2)', ''],
  ['ALTER TABLE a ADD COLUMN c1 Int8 DEFAULT 5, ADD COLUMN c3 Int8 DEFAULT c1 + 1', ''],
  ['SELECT * FROM a ORDER BY id', `1	5	6
2	5	6`],
  ['ALTER TABLE a MODIFY COLUMN c1 DEFAULT 7', ''],
  ['SELECT * FROM a ORDER BY id', `1	7	8
2	7	8`],
  ['INSERT INTO a (id) VALUES (3)', ''],
  ['SELECT * FROM a ORDER BY id', `1	7	8
2	7	8
3	7	8`],
  ['ALTER TABLE a MODIFY COLUMN c1 Int16', ''],
  ['SELECT * FROM a ORDER BY id', `1	7	8
2	7	8
3	7	8`],
  ['ALTER TABLE a MODIFY COLUMN c1 DEFAULT 9', ''],
  ['SELECT * FROM a ORDER BY id', `1	9	10
2	9	10
3	7	8`],
  ['ALTER TABLE a MODIFY COLUMN c1 String', 43],
  ['SELECT * FROM a ORDER BY id', `1	9	10
2	9	10
3	7	8`],
  ['ALTER TABLE a MODIFY COLUMN c1 String MATERIALIZED toString(id)', 43],
  ['SELECT *, c1 FROM a ORDER BY id', `1	9	10	9
2	9	10	9
3	7	8	7`],
  ['ALTER TABLE a MATERIALIZE COLUMN c1', ''],
  ['SELECT *, c1 FROM a ORDER BY id', `1	9	10	9
2	9	10	9
3	7	8	7`],
  ['ALTER TABLE a MODIFY COLUMN c1 String MATERIALIZED toString(id * 2)', 43],
  ['SELECT *, c1 FROM a ORDER BY id', `1	9	10	9
2	9	10	9
3	7	8	7`],
  ['CREATE TABLE b (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO b VALUES (1), (2)', ''],
  ['ALTER TABLE b ADD COLUMN c1 Int8 DEFAULT 5', ''],
  ['ALTER TABLE b MODIFY COLUMN c1 Int16 DEFAULT 6', ''],
  ['SELECT * FROM b ORDER BY id', `1	6
2	6`],
  ['OPTIMIZE TABLE b FINAL', ''],
  ['ALTER TABLE b MODIFY COLUMN c1 DEFAULT 7', ''],
  ['SELECT * FROM b ORDER BY id', `1	6
2	6`],
  ['INSERT INTO b (id) VALUES (3)', ''],
  ['OPTIMIZE TABLE b FINAL', ''],
  ['ALTER TABLE b MODIFY COLUMN c1 DEFAULT 8', ''],
  ['SELECT * FROM b ORDER BY id', `1	6
2	6
3	7`],
  ['ALTER TABLE b ADD COLUMN c2 Int8 DEFAULT c1 + 1', ''],
  ['SELECT * FROM b ORDER BY id', `1	6	7
2	6	7
3	7	8`],
  ['ALTER TABLE b UPDATE c1 = 1 WHERE id = 1 SETTINGS mutations_sync = 2', ''],
  ['SELECT * FROM b ORDER BY id', `1	1	2
2	6	7
3	7	8`],
  ['ALTER TABLE b UPDATE c2 = 1 WHERE id = 2 SETTINGS mutations_sync = 2', ''],
  ['SELECT * FROM b ORDER BY id', `1	1	2
2	6	1
3	7	8`],
  ['ALTER TABLE b UPDATE c1 = 100 WHERE id = 1 SETTINGS mutations_sync = 2', ''],
  ['SELECT * FROM b ORDER BY id', `1	100	2
2	6	1
3	7	8`],
  ['CREATE TABLE c (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO c VALUES (1), (2)', ''],
  ['ALTER TABLE c ADD COLUMN x Int8 DEFAULT id, ADD COLUMN y Int8 DEFAULT x + 1, ADD COLUMN z Int8 MATERIALIZED y + 1', ''],
  ['ALTER TABLE c UPDATE x = 50 WHERE id = 1 SETTINGS mutations_sync = 2', ''],
  ['SELECT *, z FROM c ORDER BY id', `1	50	51	52
2	2	3	4`],
  ['ALTER TABLE c MODIFY COLUMN y DEFAULT x + 2', ''],
  ['SELECT *, z FROM c ORDER BY id', `1	50	52	53
2	2	4	5`],
  ['ALTER TABLE c MODIFY COLUMN x DEFAULT 90', ''],
  ['SELECT *, z FROM c ORDER BY id', `1	50	52	53
2	2	4	5`],
  ['ALTER TABLE c MODIFY COLUMN y Int32', ''],
  ['SELECT *, z FROM c ORDER BY id', `1	50	52	53
2	2	4	5`],
  ['ALTER TABLE c MATERIALIZE COLUMN y SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE c MODIFY COLUMN x DEFAULT 3, MODIFY COLUMN y DEFAULT 4', ''],
  ['SELECT *, z FROM c ORDER BY id', `1	50	52	53
2	2	4	5`],
  ['ALTER TABLE c MODIFY COLUMN z REMOVE MATERIALIZED', ''],
  ['SELECT *, z FROM c ORDER BY id', `1	50	52	0	0
2	2	4	0	0`],
  ['ALTER TABLE c CLEAR COLUMN x SETTINGS mutations_sync = 2', ''],
  ['SELECT *, z FROM c ORDER BY id', `1	3	52	0	0
2	3	4	0	0`],
  ['CREATE TABLE d (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO d VALUES (1), (2)', ''],
  ['ALTER TABLE d ADD COLUMN x Int8 DEFAULT 5', ''],
  ['ALTER TABLE d MODIFY COLUMN x REMOVE DEFAULT', ''],
  ['SELECT * FROM d ORDER BY id', `1	0
2	0`],
  ['ALTER TABLE d MODIFY COLUMN x DEFAULT 6', ''],
  ['SELECT * FROM d ORDER BY id', `1	6
2	6`],
  ['DELETE FROM d WHERE id = 1', ''],
  ['ALTER TABLE d MODIFY COLUMN x DEFAULT 7', ''],
  ['SELECT * FROM d ORDER BY id', '2\t7'],
  ['ALTER TABLE d DELETE WHERE id = 5 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE d MODIFY COLUMN x DEFAULT 8', ''],
  ['SELECT * FROM d ORDER BY id', '2\t8'],
  ['ALTER TABLE d ADD INDEX i x TYPE minmax', ''],
  ['ALTER TABLE d MATERIALIZE INDEX i SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE d MODIFY COLUMN x DEFAULT 9', ''],
  ['SELECT * FROM d ORDER BY id', '2\t8'],
  ['SELECT * FROM d WHERE x = 9', ''],
]);

testStatements('Which columns a mutation writes', [
  ['CREATE TABLE a (id UInt32, d Date) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO a VALUES (1, \'2020-01-01\'), (2, \'2100-01-01\')', ''],
  ['ALTER TABLE a ADD COLUMN x Int8 DEFAULT 5', ''],
  ['ALTER TABLE a MODIFY TTL d + INTERVAL 1 DAY SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE a MODIFY COLUMN x DEFAULT 6', ''],
  ['SELECT * FROM a ORDER BY id', '2\t2100-01-01\t5'],
  ['CREATE TABLE b (id UInt32, d Date) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO b VALUES (1, \'2020-01-01\'), (2, \'2100-01-01\')', ''],
  ['ALTER TABLE b ADD COLUMN x Int8 DEFAULT 5, ADD COLUMN y Int8 DEFAULT x + 1, ADD COLUMN m Int8 MATERIALIZED id + 1', ''],
  ['ALTER TABLE b DELETE WHERE id = 1 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN x DEFAULT 6', ''],
  ['SELECT *, m FROM b ORDER BY id', '2\t2100-01-01\t5\t6\t3'],
  ['ALTER TABLE b UPDATE y = 40 WHERE id = 100 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN x DEFAULT 7', ''],
  ['SELECT *, m FROM b ORDER BY id', '2\t2100-01-01\t5\t6\t3'],
  ['ALTER TABLE b UPDATE d = \'2000-01-01\' WHERE 1 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN x DEFAULT 8, MODIFY COLUMN m MATERIALIZED id + 100', ''],
  ['SELECT *, m FROM b ORDER BY id', '2\t2000-01-01\t5\t6\t3'],
  ['INSERT INTO b (id, d) VALUES (3, \'2020-01-01\')', ''],
  ['ALTER TABLE b UPDATE d = \'2000-01-02\' WHERE 1 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN x DEFAULT 9, MODIFY COLUMN m MATERIALIZED id + 50', ''],
  ['SELECT *, m FROM b ORDER BY id', `2	2000-01-02	5	6	3
3	2000-01-02	8	9	103`],
  ['ALTER TABLE b UPDATE x = x WHERE id = 2 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN x DEFAULT 10', ''],
  ['SELECT *, m FROM b ORDER BY id', `2	2000-01-02	5	6	3
3	2000-01-02	8	9	103`],
  ['ALTER TABLE b MATERIALIZE COLUMN m SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN m MATERIALIZED id + 1', ''],
  ['SELECT *, m FROM b ORDER BY id', `2	2000-01-02	5	6	52
3	2000-01-02	8	9	53`],
  ['SELECT column FROM system.parts_columns WHERE database = currentDatabase() AND table = \'b\' AND active ORDER BY ALL', `d
d
id
id
m
m
x
x
y
y`],
  ['CREATE TABLE e (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO e VALUES (1), (2)', ''],
  ['ALTER TABLE e ADD COLUMN x UInt32 DEFAULT 5, ADD COLUMN m UInt32 MATERIALIZED x + 1', ''],
  ['ALTER TABLE e UPDATE x = 20 WHERE id = 1 SETTINGS mutations_sync = 2', ''],
  ['SELECT *, m FROM e ORDER BY id', `1	20	21
2	5	6`],
  ['ALTER TABLE e MODIFY COLUMN m MATERIALIZED x + 2', ''],
  ['SELECT *, m FROM e ORDER BY id', `1	20	21
2	5	6`],
  ['ALTER TABLE e MODIFY COLUMN x DEFAULT 6', ''],
  ['SELECT *, m FROM e ORDER BY id', `1	20	21
2	5	6`],
  ['DETACH TABLE e', ''],
  ['ATTACH TABLE e', ''],
  ['SELECT *, m FROM e ORDER BY id', `1	20	21
2	5	6`],
  ['ALTER TABLE e DETACH PARTITION tuple()', ''],
  ['ALTER TABLE e MODIFY COLUMN x DEFAULT 7, MODIFY COLUMN m MATERIALIZED x + 3', ''],
  ['ALTER TABLE e ATTACH PARTITION tuple()', ''],
  ['SELECT *, m FROM e ORDER BY id', `1	20	21
2	5	6`],
  ['CREATE TABLE f (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO f VALUES (1), (2)', ''],
  ['ALTER TABLE f ADD COLUMN x UInt32 DEFAULT 5', ''],
  ['ALTER TABLE f DETACH PARTITION tuple()', ''],
  ['ALTER TABLE f MODIFY COLUMN x DEFAULT 7', ''],
  ['ALTER TABLE f ATTACH PARTITION tuple()', ''],
  ['SELECT * FROM f ORDER BY id', `1	7
2	7`],
  ['CREATE TABLE g AS f', ''],
  ['ALTER TABLE g ATTACH PARTITION tuple() FROM f', ''],
  ['ALTER TABLE g MODIFY COLUMN x DEFAULT 8', ''],
  ['SELECT * FROM g ORDER BY id', `1	8
2	8`],
  ['ALTER TABLE g ADD COLUMN y UInt32 DEFAULT 1, ADD INDEX i y TYPE minmax', ''],
  ['INSERT INTO g (id) VALUES (3)', ''],
  ['SELECT * FROM g WHERE y = 1 ORDER BY id', `1	8	1
2	8	1
3	8	1`],
  ['ALTER TABLE g MODIFY COLUMN y DEFAULT 2', ''],
  ['SELECT * FROM g WHERE y = 1 ORDER BY id', '3\t8\t1'],
  ['SELECT * FROM g WHERE y = 2 ORDER BY id', `1	8	2
2	8	2`],
  ['ALTER TABLE g UPDATE x = 1 WHERE 1 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE g MODIFY COLUMN y DEFAULT 3', ''],
  ['SELECT * FROM g WHERE y = 1 ORDER BY id', '3\t1\t1'],
  ['SELECT * FROM g WHERE y = 3 ORDER BY id', `1	1	3
2	1	3`],
  ['DELETE FROM g WHERE id = 2', ''],
  ['OPTIMIZE TABLE g FINAL', ''],
  ['ALTER TABLE g MODIFY COLUMN y DEFAULT 4', ''],
  ['SELECT * FROM g ORDER BY id', `1	1	3
3	1	1`],
]);

testStatements('Mutations that change no row of a part', [
  ['CREATE TABLE a (id UInt32, d Date) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO a VALUES (1, \'2100-01-01\'), (2, \'2100-01-01\')', ''],
  ['ALTER TABLE a ADD COLUMN x Int8 DEFAULT 5', ''],
  ['ALTER TABLE a MODIFY TTL d + INTERVAL 1 DAY SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE a MODIFY COLUMN x DEFAULT 6', ''],
  ['SELECT * FROM a ORDER BY id', `1	2100-01-01	5
2	2100-01-01	5`],
  ['ALTER TABLE a UPDATE d = d + 1 WHERE id = 1 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE a MODIFY COLUMN x DEFAULT 7', ''],
  ['SELECT * FROM a ORDER BY id', `1	2100-01-02	5
2	2100-01-01	5`],
  ['CREATE TABLE b (id UInt32, n String) ENGINE = MergeTree ORDER BY id PARTITION BY id', ''],
  ['INSERT INTO b VALUES (1, \'a\'), (2, \'b\')', ''],
  ['ALTER TABLE b ADD COLUMN x Int8 DEFAULT 5', ''],
  ['ALTER TABLE b UPDATE n = \'c\', x = 1 WHERE id = 1 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b DELETE WHERE id = 2 AND x = 100 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN x DEFAULT 7', ''],
  ['SELECT * FROM b ORDER BY id', `1	c	1
2	b	7`],
  ['ALTER TABLE b UPDATE x = 6 WHERE id = 3 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN x DEFAULT 8', ''],
  ['SELECT * FROM b ORDER BY id', `1	c	1
2	b	8`],
  ['ALTER TABLE b UPDATE x = 6 WHERE 1 SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN x DEFAULT 9', ''],
  ['SELECT * FROM b ORDER BY id', `1	c	6
2	b	6`],
]);

testStatements('Clearing and materializing columns and indexes', [
  ['CREATE TABLE a (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO a VALUES (1), (2)', ''],
  ['ALTER TABLE a ADD COLUMN x Int8 DEFAULT 5, ADD COLUMN y Int8 DEFAULT x + 1, ADD COLUMN s String', ''],
  ['ALTER TABLE a MATERIALIZE COLUMN x SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE a MODIFY COLUMN y DEFAULT x + 2', ''],
  ['SELECT * FROM a ORDER BY id', `1	5	7	
2	5	7`],
  ['ALTER TABLE a CLEAR COLUMN x SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE a MODIFY COLUMN y DEFAULT x + 3', ''],
  ['SELECT * FROM a ORDER BY id', `1	5	8	
2	5	8`],
  ['ALTER TABLE a MODIFY COLUMN x DEFAULT 6', ''],
  ['SELECT * FROM a ORDER BY id', `1	6	9	
2	6	9`],
  ['ALTER TABLE a DROP COLUMN s', ''],
  ['ALTER TABLE a MODIFY COLUMN x DEFAULT 7', ''],
  ['SELECT * FROM a ORDER BY id', `1	7	10
2	7	10`],
  ['ALTER TABLE a MATERIALIZE COLUMN y SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE a MODIFY COLUMN x DEFAULT 8', ''],
  ['SELECT * FROM a ORDER BY id', `1	8	10
2	8	10`],
  ['ALTER TABLE a CLEAR COLUMN x SETTINGS mutations_sync = 2', ''],
  ['SELECT * FROM a ORDER BY id', `1	8	10
2	8	10`],
  ['CREATE TABLE b (id UInt32, c UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO b VALUES (1, 1), (2, 2)', ''],
  ['ALTER TABLE b ADD COLUMN x Int8 DEFAULT c, ADD COLUMN y Int8 MATERIALIZED x + 1', ''],
  ['ALTER TABLE b CLEAR COLUMN c SETTINGS mutations_sync = 2', ''],
  ['SELECT *, y FROM b ORDER BY id', `1	0	0	1
2	0	0	1`],
  ['ALTER TABLE b MODIFY COLUMN c DEFAULT 4', ''],
  ['SELECT *, y FROM b ORDER BY id', `1	4	4	5
2	4	4	5`],
  ['ALTER TABLE b MODIFY COLUMN c UInt64', ''],
  ['SELECT *, y FROM b ORDER BY id', `1	4	4	5
2	4	4	5`],
  ['ALTER TABLE b MODIFY COLUMN c DEFAULT 5', ''],
  ['SELECT *, y FROM b ORDER BY id', `1	5	5	6
2	5	5	6`],
  ['ALTER TABLE b ADD INDEX i x TYPE minmax, ADD INDEX j (x + 1) TYPE minmax', ''],
  ['ALTER TABLE b MATERIALIZE INDEX i SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN c DEFAULT 9', ''],
  ['SELECT *, y FROM b ORDER BY id', `1	9	5	6
2	9	5	6`],
  ['SELECT id FROM b WHERE x = 9 ORDER BY id', ''],
  ['SELECT id FROM b WHERE x = 5 ORDER BY id', `1
2`],
  ['ALTER TABLE b MATERIALIZE INDEX j SETTINGS mutations_sync = 2', ''],
  ['ALTER TABLE b MODIFY COLUMN x DEFAULT 11', ''],
  ['SELECT *, y FROM b ORDER BY id', `1	9	5	6
2	9	5	6`],
  ['SELECT id FROM b WHERE x + 1 = 12 ORDER BY id', ''],
  ['SELECT id FROM b WHERE x + 1 = 10 ORDER BY id', ''],
  ['SELECT id FROM b WHERE x + 1 = 6 ORDER BY id', `1
2`],
]);

testStatements('Part levels after OPTIMIZE FINAL', [
  ['CREATE TABLE p1 (k UInt32, p Nullable(UInt32)) ENGINE = MergeTree PARTITION BY p ORDER BY k SETTINGS allow_nullable_key = 1', ''],
  ['INSERT INTO p1 VALUES (1, 1), (2, NULL), (3, 2), (4, NULL)', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active ORDER BY ALL', `1_1_1_0
2_3_3_0
2b16b490a87466b6a6d34fd9027f3c3d_2_2_0`],
  ['INSERT INTO p1 VALUES (5, NULL)', ''],
  ['OPTIMIZE TABLE p1 PARTITION NULL', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active ORDER BY ALL', `1_1_1_0
2_3_3_0
2b16b490a87466b6a6d34fd9027f3c3d_2_4_1`],
  ['OPTIMIZE TABLE p1 PARTITION NULL FINAL', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active ORDER BY ALL', `1_1_1_0
2_3_3_0
2b16b490a87466b6a6d34fd9027f3c3d_2_4_2`],
  ['OPTIMIZE TABLE p1 PARTITION ID \'NULL\' FINAL', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active ORDER BY ALL', `1_1_1_0
2_3_3_0
2b16b490a87466b6a6d34fd9027f3c3d_2_4_2`],
  ['OPTIMIZE TABLE p1 PARTITION ID \'nosuch\' FINAL', ''],
  ['OPTIMIZE TABLE p1 FINAL', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active ORDER BY ALL', `1_1_1_1
2_3_3_1
2b16b490a87466b6a6d34fd9027f3c3d_2_4_3`],
  ['OPTIMIZE TABLE p1 FINAL', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active ORDER BY ALL', `1_1_1_2
2_3_3_2
2b16b490a87466b6a6d34fd9027f3c3d_2_4_4`],
  ['OPTIMIZE TABLE p1 FINAL SETTINGS optimize_skip_merged_partitions = 1', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active ORDER BY ALL', `1_1_1_2
2_3_3_2
2b16b490a87466b6a6d34fd9027f3c3d_2_4_4`],
  ['CREATE TABLE q (k UInt32) ENGINE = MergeTree ORDER BY k', ''],
  ['OPTIMIZE TABLE q FINAL', ''],
  ['INSERT INTO q VALUES (1)', ''],
  ['OPTIMIZE TABLE q FINAL SETTINGS optimize_skip_merged_partitions = 1', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active AND table = \'q\' ORDER BY ALL', 'all_1_1_1'],
  ['OPTIMIZE TABLE q FINAL SETTINGS optimize_skip_merged_partitions = 1', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active AND table = \'q\' ORDER BY ALL', 'all_1_1_1'],
  ['OPTIMIZE TABLE q FINAL DEDUPLICATE SETTINGS optimize_skip_merged_partitions = 1', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active AND table = \'q\' ORDER BY ALL', 'all_1_1_1'],
  ['INSERT INTO q VALUES (2)', ''],
  ['OPTIMIZE TABLE q', ''],
  ['SELECT name FROM system.parts WHERE database = currentDatabase() AND active AND table = \'q\' ORDER BY ALL', 'all_1_2_2'],
]);

testStatements('Default expressions that give NULL', [
  ['CREATE TABLE a (n Nullable(Int8), d Int32 DEFAULT n + 1, m Int32 MATERIALIZED n + 2, l Int32 ALIAS n + 3) ENGINE = MergeTree ORDER BY tuple()',
    ''],
  ['INSERT INTO a (n) VALUES (1)', ''],
  ['INSERT INTO a (n) VALUES (NULL)', 349],
  ['INSERT INTO a (n, d) VALUES (NULL, 5)', 349],
  ['SELECT *, m, l FROM a', '1\t2\t3\t4'],
  ['CREATE TABLE b (n Nullable(Int8), d Int32 DEFAULT n + 1) ENGINE = MergeTree ORDER BY tuple()', ''],
  ['INSERT INTO b (n) VALUES (NULL)', 349],
  ['INSERT INTO b (n) SELECT NULL', 349],
  ['INSERT INTO b VALUES (NULL, DEFAULT)', 349],
  ['INSERT INTO b VALUES (NULL, NULL)', 349],
  ['INSERT INTO b (n, d) VALUES (NULL, 5)', ''],
  ['SELECT * FROM b', '\\N\t5'],
  ['CREATE TABLE e (n Nullable(Int8), d Int32 DEFAULT n + 1) ENGINE = Memory', ''],
  ['INSERT INTO e (n) VALUES (NULL)', 349],
  ['SELECT * FROM e', ''],
  ['CREATE TABLE f (n Nullable(Int8), d LowCardinality(String) DEFAULT n::Nullable(String), x Array(Int8) DEFAULT [n]) ENGINE = Memory', ''],
  ['INSERT INTO f (n) VALUES (NULL)', 349],
  ['INSERT INTO f (n, x) VALUES (NULL, [])', 349],
  ['INSERT INTO f (n, d) VALUES (NULL, \'a\')', 349],
  ['SELECT * FROM f', ''],
]);
