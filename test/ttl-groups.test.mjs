import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('TTL rules with GROUP BY combine expired rows', [
  ['CREATE TABLE g (k UInt32, d Date, x UInt64, y UInt64, s String) ENGINE = MergeTree ORDER BY k TTL d + INTERVAL 1 MONTH GROUP BY k SET x = sum(x), y = min(y)',
    ''],
  ['SHOW CREATE TABLE g', `CREATE TABLE demo.g
(
    \`k\` UInt32,
    \`d\` Date,
    \`x\` UInt64,
    \`y\` UInt64,
    \`s\` String
)
ENGINE = MergeTree
ORDER BY k
TTL d + toIntervalMonth(1) GROUP BY k SET x = sum(x), y = min(y)
SETTINGS index_granularity = 8192`],
  ['SELECT engine_full FROM system.tables WHERE database = currentDatabase() AND name = \'g\'',
    'MergeTree ORDER BY k TTL d + toIntervalMonth(1) GROUP BY k SET x = sum(x), y = min(y) SETTINGS index_granularity = 8192'],
  ['INSERT INTO g VALUES (1, \'2020-01-01\', 10, 5, \'a\'), (1, \'2020-01-02\', 20, 4, \'b\'), (1, \'2100-01-01\', 1, 1, \'c\'), (2, \'2020-01-02\', 7, 7, \'d\')',
    ''],
  ['OPTIMIZE TABLE g FINAL', ''],
  ['SELECT * FROM g ORDER BY ALL', `1	2020-01-01	30	4	a
1	2100-01-01	1	1	c
2	2020-01-02	7	7	d`],
  ['INSERT INTO g VALUES (1, \'2019-01-01\', 100, 100, \'e\'), (3, \'2100-01-01\', 1, 1, \'f\'), (3, \'2100-01-01\', 2, 2, \'g\')', ''],
  ['OPTIMIZE TABLE g FINAL', ''],
  ['SELECT k, x, y FROM g WHERE k > 1 ORDER BY ALL', `2	7	7
3	1	1
3	2	2`],
  ['CREATE TABLE t (k String, t DateTime(\'UTC\'), v Float64) ENGINE = MergeTree ORDER BY (k, toStartOfDay(t), t) TTL t + INTERVAL 1 DAY GROUP BY k, toStartOfDay(t) SET v = max(v), t = min(t)',
    ''],
  ['INSERT INTO t SELECT \'a\', toDateTime(\'2020-01-01 00:00:00\', \'UTC\') + number * 3600, number FROM numbers(48)', ''],
  ['OPTIMIZE TABLE t FINAL', ''],
  ['SELECT * FROM t ORDER BY ALL', `a	2020-01-01 00:00:00	23
a	2020-01-02 00:00:00	47`],
  ['SELECT * FROM t WHERE toStartOfDay(t) = \'2020-01-02 00:00:00\' ORDER BY ALL', 'a\t2020-01-02 00:00:00\t47'],
  ['CREATE TABLE a (k UInt32, d Date, x Array(UInt64), n Nullable(UInt32), l LowCardinality(String), small UInt8) ENGINE = MergeTree ORDER BY k TTL d + INTERVAL 1 MONTH GROUP BY k SET x = groupArrayArray(x), n = max(n), l = any(l), small = max(small) + 0',
    ''],
  ['INSERT INTO a VALUES (1, \'2020-01-01\', [1, 2], NULL, \'a\', 200), (1, \'2020-01-01\', [3], 7, \'b\', 100), (2, \'2020-01-01\', [], NULL, \'c\', 1)',
    ''],
  ['OPTIMIZE TABLE a FINAL', ''],
  ['SELECT * FROM a ORDER BY ALL', `1	2020-01-01	[1,2,3]	7	a	200
2	2020-01-01	[]	\\N	c	1`],
  ['CREATE TABLE m (k UInt32, d Date, x UInt64 TTL d + INTERVAL 5 DAY, y String, z UInt64 MATERIALIZED x * 2, e UInt64 ALIAS x + 1) ENGINE = MergeTree PARTITION BY k % 2 ORDER BY k TTL d + INTERVAL 1 MONTH GROUP BY k SET y = argMax(y, x), d + INTERVAL 1 YEAR DELETE WHERE k = 3',
    ''],
  ['SHOW CREATE TABLE m', `CREATE TABLE demo.m
(
    \`k\` UInt32,
    \`d\` Date,
    \`x\` UInt64 TTL d + toIntervalDay(5),
    \`y\` String,
    \`z\` UInt64 MATERIALIZED x * 2,
    \`e\` UInt64 ALIAS x + 1
)
ENGINE = MergeTree
PARTITION BY k % 2
ORDER BY k
TTL d + toIntervalMonth(1) GROUP BY k SET y = argMax(y, x), d + toIntervalYear(1) WHERE k = 3
SETTINGS index_granularity = 8192`],
  ['INSERT INTO m VALUES (1, \'2020-01-01\', 10, \'a\'), (1, \'2020-01-01\', 20, \'b\'), (2, \'2020-01-01\', 3, \'c\'), (4, \'2100-01-01\', 3, \'c\'), (4, \'2100-01-01\', 3, \'d\'), (3, \'2020-01-01\', 1, \'x\')',
    ''],
  ['OPTIMIZE TABLE m FINAL', ''],
  ['SELECT k, d, x, y, z, e FROM m ORDER BY ALL', `1	2020-01-01	0	b	0	1
2	2020-01-01	0	c	0	1
4	2100-01-01	3	c	6	4
4	2100-01-01	3	d	6	4`],
  ['CREATE TABLE r (k UInt32, d Date, x UInt64) ENGINE = ReplacingMergeTree ORDER BY k TTL d + INTERVAL 1 MONTH GROUP BY k SET x = sum(x)', ''],
  ['INSERT INTO r VALUES (1, \'2020-01-01\', 1), (2, \'2020-02-01\', 2)', ''],
  ['INSERT INTO r VALUES (1, \'2020-01-01\', 10), (2, \'2020-02-01\', 20)', ''],
  ['OPTIMIZE TABLE r FINAL', ''],
  ['SELECT * FROM r ORDER BY ALL', `1	2020-01-01	10
2	2020-02-01	20`],
  ['CREATE TABLE o (k UInt32, `a b` UInt64, d Date, `n.x` Array(UInt8)) ENGINE = MergeTree ORDER BY k TTL d + INTERVAL 1 DAY GROUP BY (k) SET `a b` = sum(`a b`), `n.x` = groupArrayArray(`n.x`), d + INTERVAL 1 YEAR GROUP BY k',
    ''],
  ['SHOW CREATE TABLE o', `CREATE TABLE demo.o
(
    \`k\` UInt32,
    \`a b\` UInt64,
    \`d\` Date,
    \`n.x\` Array(UInt8)
)
ENGINE = MergeTree
ORDER BY k
TTL d + toIntervalDay(1) GROUP BY (k) SET \`a b\` = sum(\`a b\`), \`n.x\` = groupArrayArray(\`n.x\`), d + toIntervalYear(1) GROUP BY k
SETTINGS index_granularity = 8192`],
  ['INSERT INTO o VALUES (1, 2, \'2020-01-01\', [1]), (1, 3, \'2020-01-01\', [2])', ''],
  ['OPTIMIZE TABLE o FINAL', ''],
  ['SELECT * FROM o', '1\t5\t2020-01-01\t[1,2]'],
  ['CREATE TABLE copy AS g', ''],
  ['SHOW CREATE TABLE copy', `CREATE TABLE demo.copy
(
    \`k\` UInt32,
    \`d\` Date,
    \`x\` UInt64,
    \`y\` UInt64,
    \`s\` String
)
ENGINE = MergeTree
ORDER BY k
TTL d + toIntervalMonth(1) GROUP BY k SET x = sum(x), y = min(y)
SETTINGS index_granularity = 8192`],
]);

testStatements('Checks of TTL rules with GROUP BY', [
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree PRIMARY KEY k ORDER BY (k, v) TTL d GROUP BY x SET x = sum(x)',
    450],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree PRIMARY KEY k ORDER BY (k, v) TTL d GROUP BY k, v SET x = sum(x)',
    450],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree ORDER BY tuple() TTL d GROUP BY k SET x = sum(x)',
    450],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree ORDER BY k TTL d GROUP BY k SET nope = sum(x)', 16],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree ORDER BY k TTL d GROUP BY k SET a = sum(x)', 16],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree ORDER BY k TTL d GROUP BY k SET x = x + 1', 450],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree ORDER BY k TTL d GROUP BY k SET x = 42', 450],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree ORDER BY k TTL d GROUP BY k SET x = sum(x), x = max(x)',
    450],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree ORDER BY k TTL d GROUP BY k SET x = sum(nope)', 47],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree ORDER BY k TTL d GROUP BY k SET x = sum(sum(x))', 184],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree ORDER BY k TTL d GROUP BY k SET x = max(x) OVER ()',
    47],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x String) ENGINE = MergeTree ORDER BY k TTL d GROUP BY k SET x = sum(x)', 43],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64, a UInt64 ALIAS x) ENGINE = MergeTree ORDER BY k TTL d DELETE GROUP BY k SET x = sum(x)',
    62],
  ['CREATE TABLE b (k UInt32, v UInt32, d Date, x UInt64) ENGINE = MergeTree ORDER BY k TTL d GROUP BY k SET x = sum(x) TO DISK \'default\'', 62],
  ['CREATE TABLE b (k UInt32, d Nullable(Date), x UInt64) ENGINE = MergeTree ORDER BY k TTL d', 450],
  ['CREATE TABLE b (k UInt32, d Date, x UInt64) ENGINE = Memory TTL d GROUP BY k SET x = sum(x)', 36],
]);

testStatements('ALTER TABLE with TTL rules that group rows', [
  ['CREATE TABLE c (k UInt32, d Date, x UInt64, s String) ENGINE = MergeTree ORDER BY k', ''],
  ['INSERT INTO c VALUES (1, \'2020-01-01\', 5, \'a\'), (1, \'2020-01-01\', 6, \'b\'), (2, \'2100-01-01\', 6, \'c\')', ''],
  ['ALTER TABLE c MODIFY TTL d + INTERVAL 1 DAY GROUP BY x SET x = sum(x)', 450],
  ['ALTER TABLE c MODIFY TTL d + INTERVAL 1 DAY GROUP BY k SET x = sum(nope)', 47],
  ['ALTER TABLE c MODIFY TTL d + INTERVAL 1 DAY GROUP BY k SET x = sum(x) SETTINGS materialize_ttl_after_modify = 0', ''],
  ['SELECT * FROM c ORDER BY ALL', `1	2020-01-01	5	a
1	2020-01-01	6	b
2	2100-01-01	6	c`],
  ['ALTER TABLE c MATERIALIZE TTL SETTINGS mutations_sync = 2', ''],
  ['SELECT *, _part FROM c ORDER BY ALL', `1	2020-01-01	11	a	all_1_1_0_2
2	2100-01-01	6	c	all_1_1_0_2`],
  ['ALTER TABLE c UPDATE x = x + 1 WHERE 1 SETTINGS mutations_sync = 2', ''],
  ['SELECT *, _part FROM c ORDER BY ALL', `1	2020-01-01	12	a	all_1_1_0_3
2	2100-01-01	7	c	all_1_1_0_3`],
  ['ALTER TABLE c DROP COLUMN x', 47],
  ['ALTER TABLE c RENAME COLUMN x TO x2', 47],
  ['ALTER TABLE c MODIFY COLUMN x String', 43],
  ['ALTER TABLE c RENAME COLUMN d TO d2', ''],
  ['SHOW CREATE TABLE c', `CREATE TABLE demo.c
(
    \`k\` UInt32,
    \`d2\` Date,
    \`x\` UInt64,
    \`s\` String
)
ENGINE = MergeTree
ORDER BY k
TTL d2 + toIntervalDay(1) GROUP BY k SET x = sum(x)
SETTINGS index_granularity = 8192`],
  ['ALTER TABLE c MODIFY TTL d2 + INTERVAL 1 DAY GROUP BY k SET x = max(x) * 2 SETTINGS mutations_sync = 2', ''],
  ['SELECT * FROM c ORDER BY ALL', `1	2020-01-01	24	a
2	2100-01-01	7	c`],
  ['ALTER TABLE c REMOVE TTL', ''],
  ['SHOW CREATE TABLE c', `CREATE TABLE demo.c
(
    \`k\` UInt32,
    \`d2\` Date,
    \`x\` UInt64,
    \`s\` String
)
ENGINE = MergeTree
ORDER BY k
SETTINGS index_granularity = 8192`],
  ['ALTER TABLE c DROP COLUMN x', ''],
]);

testStatements('Columns of AggregatingMergeTree outside of the sorting key', [
  ['CREATE TABLE d (k UInt32, w String, v SimpleAggregateFunction(max, Float64)) ENGINE = AggregatingMergeTree ORDER BY k', 36],
  ['CREATE TABLE d (k UInt32, w String, v SimpleAggregateFunction(max, Float64), m UInt32 MATERIALIZED k + 1) ENGINE = AggregatingMergeTree ORDER BY k SETTINGS allow_dimensions_outside_sorting_key = 1',
    ''],
  ['INSERT INTO d VALUES (1, \'b\', 5), (1, \'a\', 6)', ''],
  ['INSERT INTO d VALUES (1, \'c\', 7), (2, \'a\', 6)', ''],
  ['SELECT *, m FROM d FINAL ORDER BY ALL', `1	b	7	2
2	a	6	3`],
  ['CREATE TABLE e (k UInt32, t DateTime(\'UTC\'), v SimpleAggregateFunction(max, Float64)) ENGINE = AggregatingMergeTree ORDER BY (k, toStartOfDay(t)) TTL t + INTERVAL 1 DAY GROUP BY k SET v = max(v), t = max(t)',
    ''],
  ['INSERT INTO e VALUES (1, \'2020-01-01 05:00:00\', 5), (1, \'2020-01-01 03:00:00\', 6), (1, \'2020-01-03 07:00:00\', 1)', ''],
  ['OPTIMIZE TABLE e FINAL', ''],
  ['SELECT * FROM e', '1\t2020-01-03 07:00:00\t6'],
  ['CREATE TABLE f (k UInt32, w String, v SimpleAggregateFunction(max, Float64)) ENGINE = AggregatingMergeTree ORDER BY k PARTITION BY length(w)',
    ''],
  ['CREATE TABLE h (k UInt32, v Float64) ENGINE = AggregatingMergeTree ORDER BY k', ''],
  ['ALTER TABLE h ADD COLUMN w String', ''],
]);
