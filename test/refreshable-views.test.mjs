import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('Definitions and first refreshes', [
  ['CREATE TABLE src (a UInt32) ENGINE = MergeTree ORDER BY a', ''],
  ['INSERT INTO src VALUES (1), (2), (3)', ''],
  ['CREATE MATERIALIZED VIEW r1 REFRESH EVERY 1 YEAR ENGINE = MergeTree ORDER BY a AS SELECT a, a * 2 AS b FROM src', ''],
  ['SHOW CREATE TABLE r1', `CREATE MATERIALIZED VIEW demo.r1
REFRESH EVERY 1 YEAR
(
    \`a\` UInt32,
    \`b\` UInt64
)
ENGINE = MergeTree
ORDER BY a
SETTINGS index_granularity = 8192
DEFINER = default SQL SECURITY DEFINER
AS SELECT
    a,
    a * 2 AS b
FROM demo.src`],
  ['SYSTEM WAIT VIEW r1', ''],
  ['SELECT * FROM r1 ORDER BY ALL', `1	2
2	4
3	6`],
  ['DESCRIBE TABLE system.view_refreshes', `database	String			The name of the database the table is in.		
view	String			Table name.		
uuid	UUID			Table uuid (Atomic database).		
status	String			Current state of the refresh.		
last_success_time	Nullable(DateTime)			Time when the latest successful refresh started. NULL if no successful refreshes happened since server startup or table creation.		
last_success_duration_ms	Nullable(UInt64)			How long the latest refresh took.		
last_refresh_time	Nullable(DateTime)			Time when the latest refresh attempt finished (if known) or started (if unknown or still running). NULL if no refresh attempts happened since server startup or table creation.		
last_refresh_replica	String			If coordination is enabled, name of the replica that made the current (if running) or previous (if not running) refresh attempt.		
next_refresh_time	Nullable(DateTime)			Time at which the next refresh is scheduled to start on this replica (unless another replica starts it first). NULL if the next refresh time is not currently known, e.g. when waiting for dependencies (status \`WaitingForDependencies\` or \`MissingDependencies\`).		
exception	String			Error message from previous attempt if it failed.		
retry	UInt64			How many failed attempts there were so far, for the current refresh. Not available if status is \`RunningOnAnotherReplica\`.		
progress	Nullable(Float64)			Progress of the current running or most recently completed refresh at the given replica, between 0 and 1. NULL if status is \`RunningOnAnotherReplica\` or the refresh is not running.		
read_rows	Nullable(UInt64)			Number of rows read by the current running or most recently completed refresh at the given replica. NULL if status is \`RunningOnAnotherReplica\`.		
read_bytes	Nullable(UInt64)			Number of bytes read by the current running or most recently completed refresh at the given replica. NULL if status is \`RunningOnAnotherReplica\`		
total_rows	Nullable(UInt64)			Estimated total number of rows that need to be read by the current running or most recently completed refresh at the given replica. NULL if status is \`RunningOnAnotherReplica\`		
written_rows	Nullable(UInt64)			Number of rows written by the current running or most recently completed refresh at the given replica. NULL if status is \`RunningOnAnotherReplica\`		
written_bytes	Nullable(UInt64)			Number of bytes written by the current running or most recently completed refresh at the given replica. NULL if status is \`RunningOnAnotherReplica\``],
  ['CREATE MATERIALIZED VIEW r2 REFRESH AFTER 1 HOUR ENGINE = MergeTree ORDER BY a EMPTY AS SELECT a, now() AS t FROM src', ''],
  ['SHOW CREATE TABLE r2', `CREATE MATERIALIZED VIEW demo.r2
REFRESH AFTER 1 HOUR
(
    \`a\` UInt32,
    \`t\` DateTime
)
ENGINE = MergeTree
ORDER BY a
SETTINGS index_granularity = 8192
DEFINER = default SQL SECURITY DEFINER
AS SELECT
    a,
    now() AS t
FROM demo.src`],
  ['SELECT count() FROM r2', '0'],
  ['SYSTEM REFRESH VIEW r2', ''],
  ['SYSTEM WAIT VIEW r2', ''],
  ['SELECT count() FROM r2', '3'],
  ['SYSTEM REFRESH VIEW r2', ''],
  ['SYSTEM WAIT VIEW r2', ''],
  ['SELECT count() FROM r2', '3'],
  ['CREATE MATERIALIZED VIEW r3 REFRESH EVERY 1 DAY OFFSET 2 HOUR RANDOMIZE FOR 1 HOUR APPEND ENGINE = MergeTree ORDER BY a AS SELECT a FROM src',
    ''],
  ['SHOW CREATE TABLE r3', `CREATE MATERIALIZED VIEW demo.r3
REFRESH EVERY 1 DAY OFFSET 2 HOUR RANDOMIZE FOR 1 HOUR APPEND
(
    \`a\` UInt32
)
ENGINE = MergeTree
ORDER BY a
SETTINGS index_granularity = 8192
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.src`],
  ['SYSTEM WAIT VIEW r3', ''],
  ['SYSTEM REFRESH VIEW r3', ''],
  ['SYSTEM WAIT VIEW r3', ''],
  ['SELECT count() FROM r3', '6'],
  ['CREATE TABLE target (a UInt32, b UInt64) ENGINE = MergeTree ORDER BY a', ''],
  ['INSERT INTO target VALUES (100, 100)', ''],
  ['CREATE MATERIALIZED VIEW r4 REFRESH EVERY 1 DAY TO target AS SELECT a, a + 1 AS b FROM src', ''],
  ['SHOW CREATE TABLE r4', `CREATE MATERIALIZED VIEW demo.r4
REFRESH EVERY 1 DAY TO demo.target
(
    \`a\` UInt32,
    \`b\` UInt64
)
DEFINER = default SQL SECURITY DEFINER
AS SELECT
    a,
    a + 1 AS b
FROM demo.src`],
  ['SYSTEM WAIT VIEW r4', ''],
  ['SELECT * FROM r4 ORDER BY ALL', `1	2
2	3
3	4`],
  ['SELECT * FROM target ORDER BY ALL', `1	2
2	3
3	4`],
  ['CREATE MATERIALIZED VIEW r5 REFRESH EVERY 1 DAY DEPENDS ON r1, r2 ENGINE = Memory AS SELECT a FROM r1', ''],
  ['SHOW CREATE TABLE r5', `CREATE MATERIALIZED VIEW demo.r5
REFRESH EVERY 1 DAY DEPENDS ON demo.r1, demo.r2
(
    \`a\` UInt32
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.r1`],
  ['CREATE MATERIALIZED VIEW r6 REFRESH AFTER 1 DAY DEPENDS ON r1 ENGINE = Memory AS SELECT a FROM r1', ''],
  ['CREATE MATERIALIZED VIEW r7 REFRESH EVERY 1 DAY APPEND TO target AS SELECT a + 1000 AS a FROM src', ''],
  ['SHOW CREATE TABLE r7', `CREATE MATERIALIZED VIEW demo.r7
REFRESH EVERY 1 DAY APPEND TO demo.target
(
    \`a\` UInt64
)
DEFINER = default SQL SECURITY DEFINER
AS SELECT a + 1000 AS a
FROM demo.src`],
  ['SYSTEM WAIT VIEW r7', ''],
  ['SELECT * FROM target ORDER BY ALL', `1	2
2	3
3	4
1001	0
1002	0
1003	0`],
  ['CREATE MATERIALIZED VIEW r8 REFRESH EVERY 1 DAY POPULATE ENGINE = Memory AS SELECT a FROM r1', 62],
  ['CREATE MATERIALIZED VIEW r9 REFRESH EVERY 1 DAY SETTINGS refresh_retries = 0, refresh_retry_initial_backoff_ms = 100 ENGINE = MergeTree ORDER BY a AS SELECT a FROM src',
    ''],
  ['SHOW CREATE TABLE r9', `CREATE MATERIALIZED VIEW demo.r9
REFRESH EVERY 1 DAY SETTINGS refresh_retries = 0, refresh_retry_initial_backoff_ms = 100
(
    \`a\` UInt32
)
ENGINE = MergeTree
ORDER BY a
SETTINGS index_granularity = 8192
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.src`],
  ['CREATE MATERIALIZED VIEW r10 REFRESH EVERY 0 DAY ENGINE = Memory AS SELECT a FROM r1', 36],
  ['CREATE MATERIALIZED VIEW r10 REFRESH AFTER 1 DAY OFFSET 1 HOUR ENGINE = Memory AS SELECT a FROM r1', 62],
  ['CREATE MATERIALIZED VIEW r10 REFRESH EVERY 1 DAY OFFSET 2 DAY ENGINE = Memory AS SELECT a FROM r1', 36],
  ['CREATE MATERIALIZED VIEW r10 REFRESH EVERY 1 DAY 2 HOUR OFFSET 1 HOUR 30 MINUTE ENGINE = Memory AS SELECT a FROM r1', ''],
  ['SHOW CREATE TABLE r10', `CREATE MATERIALIZED VIEW demo.r10
REFRESH EVERY 1 DAY 2 HOUR OFFSET 1 HOUR 30 MINUTE
(
    \`a\` UInt32
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.r1`],
  ['CREATE MATERIALIZED VIEW r11 REFRESH EVERY 1 MONTH 2 DAY ENGINE = Memory AS SELECT a FROM r1', 36],
  ['CREATE MATERIALIZED VIEW r12 REFRESH EVERY 1 DAY ENGINE = Memory AS SELECT a FROM nosuch', 60],
  ['CREATE MATERIALIZED VIEW r13 REFRESH EVERY 1 DAY ENGINE = Memory AS SELECT toUInt8(\'x\') AS e', 6],
  ['SYSTEM WAIT VIEW r13', 36],
  ['SELECT status, exception, retry, last_success_time FROM system.view_refreshes WHERE database = currentDatabase() AND view = \'r13\' FORMAT Vertical',
    ''],
  // A refresh that still runs has a temporary table.
  ['SYSTEM WAIT VIEW r10', ''],
  ['SELECT name, engine, engine_full, as_select, create_table_query FROM system.tables WHERE database = currentDatabase() AND name NOT LIKE \'.inner%\' ORDER BY name', `r1	MaterializedView		SELECT a, a * 2 AS b FROM demo.src	CREATE MATERIALIZED VIEW demo.r1 REFRESH EVERY 1 YEAR (\`a\` UInt32, \`b\` UInt64) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 8192 DEFINER = default SQL SECURITY DEFINER AS SELECT a, a * 2 AS b FROM demo.src
r10	MaterializedView		SELECT a FROM demo.r1	CREATE MATERIALIZED VIEW demo.r10 REFRESH EVERY 1 DAY 2 HOUR OFFSET 1 HOUR 30 MINUTE (\`a\` UInt32) ENGINE = Memory DEFINER = default SQL SECURITY DEFINER AS SELECT a FROM demo.r1
r2	MaterializedView		SELECT a, now() AS t FROM demo.src	CREATE MATERIALIZED VIEW demo.r2 REFRESH AFTER 1 HOUR (\`a\` UInt32, \`t\` DateTime) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 8192 DEFINER = default SQL SECURITY DEFINER AS SELECT a, now() AS t FROM demo.src
r3	MaterializedView		SELECT a FROM demo.src	CREATE MATERIALIZED VIEW demo.r3 REFRESH EVERY 1 DAY OFFSET 2 HOUR RANDOMIZE FOR 1 HOUR APPEND (\`a\` UInt32) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 8192 DEFINER = default SQL SECURITY DEFINER AS SELECT a FROM demo.src
r4	MaterializedView		SELECT a, a + 1 AS b FROM demo.src	CREATE MATERIALIZED VIEW demo.r4 REFRESH EVERY 1 DAY TO demo.target (\`a\` UInt32, \`b\` UInt64) DEFINER = default SQL SECURITY DEFINER AS SELECT a, a + 1 AS b FROM demo.src
r5	MaterializedView		SELECT a FROM demo.r1	CREATE MATERIALIZED VIEW demo.r5 REFRESH EVERY 1 DAY DEPENDS ON demo.r1, demo.r2 (\`a\` UInt32) ENGINE = Memory DEFINER = default SQL SECURITY DEFINER AS SELECT a FROM demo.r1
r6	MaterializedView		SELECT a FROM demo.r1	CREATE MATERIALIZED VIEW demo.r6 REFRESH AFTER 1 DAY DEPENDS ON demo.r1 (\`a\` UInt32) ENGINE = Memory DEFINER = default SQL SECURITY DEFINER AS SELECT a FROM demo.r1
r7	MaterializedView		SELECT a + 1000 AS a FROM demo.src	CREATE MATERIALIZED VIEW demo.r7 REFRESH EVERY 1 DAY APPEND TO demo.target (\`a\` UInt64) DEFINER = default SQL SECURITY DEFINER AS SELECT a + 1000 AS a FROM demo.src
r9	MaterializedView		SELECT a FROM demo.src	CREATE MATERIALIZED VIEW demo.r9 REFRESH EVERY 1 DAY SETTINGS refresh_retries = 0, refresh_retry_initial_backoff_ms = 100 (\`a\` UInt32) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 8192 DEFINER = default SQL SECURITY DEFINER AS SELECT a FROM demo.src
src	MergeTree	MergeTree ORDER BY a SETTINGS index_granularity = 8192		CREATE TABLE demo.src (\`a\` UInt32) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 8192
target	MergeTree	MergeTree ORDER BY a SETTINGS index_granularity = 8192		CREATE TABLE demo.target (\`a\` UInt32, \`b\` UInt64) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 8192`],
]);

testStatements('ALTER and SYSTEM statements', [
  ['CREATE TABLE src (a UInt32) ENGINE = MergeTree ORDER BY a', ''],
  ['INSERT INTO src VALUES (1), (2), (3)', ''],
  ['CREATE MATERIALIZED VIEW v REFRESH EVERY 36 HOUR OFFSET 90 MINUTE RANDOMIZE FOR 3661 SECOND (a UInt32) ENGINE = Memory AS SELECT a FROM src', ''],
  ['SHOW CREATE TABLE v', `CREATE MATERIALIZED VIEW demo.v
REFRESH EVERY 1 DAY 12 HOUR OFFSET 1 HOUR 30 MINUTE RANDOMIZE FOR 1 HOUR 1 MINUTE 1 SECOND
(
    \`a\` UInt32
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.src`],
  ['SYSTEM WAIT VIEW v', ''],
  ['ALTER TABLE v MODIFY REFRESH AFTER 14 DAY', ''],
  ['SHOW CREATE TABLE v', `CREATE MATERIALIZED VIEW demo.v
REFRESH AFTER 2 WEEK
(
    \`a\` UInt32
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.src`],
  ['ALTER TABLE v MODIFY REFRESH EVERY 24 MONTH', ''],
  ['SHOW CREATE TABLE v', `CREATE MATERIALIZED VIEW demo.v
REFRESH EVERY 2 YEAR
(
    \`a\` UInt32
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.src`],
  ['ALTER TABLE v MODIFY REFRESH EVERY 5 QUARTER OFFSET 40 DAY', ''],
  ['SHOW CREATE TABLE v', `CREATE MATERIALIZED VIEW demo.v
REFRESH EVERY 1 YEAR 3 MONTH OFFSET 5 WEEK 5 DAY
(
    \`a\` UInt32
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.src`],
  ['ALTER TABLE v MODIFY REFRESH EVERY 1 WEEK', ''],
  ['ALTER TABLE v MODIFY REFRESH EVERY 2 WEEK OFFSET 1 DAY', ''],
  ['ALTER TABLE v MODIFY REFRESH EVERY 7 HOUR', ''],
  ['ALTER TABLE v MODIFY REFRESH EVERY 5 DAY', ''],
  ['ALTER TABLE v MODIFY REFRESH EVERY 1 DAY APPEND', 48],
  ['ALTER TABLE v MODIFY REFRESH EVERY 1 DAY SETTINGS refresh_retries = 5', ''],
  ['SHOW CREATE TABLE v', `CREATE MATERIALIZED VIEW demo.v
REFRESH EVERY 1 DAY SETTINGS refresh_retries = 5
(
    \`a\` UInt32
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.src`],
  ['ALTER TABLE v MODIFY REFRESH EVERY 1 DAY SETTINGS nosuch = 5', 115],
  ['ALTER TABLE v MODIFY SETTING refresh_retries = 3', 48],
  ['ALTER TABLE v MODIFY REFRESH EVERY 1 DAY DEPENDS ON nosuch', ''],
  ['SHOW CREATE TABLE v', `CREATE MATERIALIZED VIEW demo.v
REFRESH EVERY 1 DAY DEPENDS ON demo.nosuch
(
    \`a\` UInt32
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.src`],
  ['ALTER TABLE v MODIFY REFRESH EVERY 1 DAY DEPENDS ON v', ''],
  ['SHOW CREATE TABLE v', `CREATE MATERIALIZED VIEW demo.v
REFRESH EVERY 1 DAY DEPENDS ON demo.v
(
    \`a\` UInt32
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.src`],
  ['ALTER TABLE src MODIFY REFRESH EVERY 1 DAY', 48],
  ['CREATE MATERIALIZED VIEW mv ENGINE = Memory AS SELECT a FROM src', ''],
  ['ALTER TABLE mv MODIFY REFRESH EVERY 1 DAY', 48],
  ['CREATE VIEW pv AS SELECT a FROM src', ''],
  ['ALTER TABLE pv MODIFY REFRESH EVERY 1 DAY', 48],
  ['SYSTEM REFRESH VIEW mv', 36],
  ['SYSTEM REFRESH VIEW pv', 36],
  ['SYSTEM REFRESH VIEW src', 36],
  ['SYSTEM REFRESH VIEW nosuch', 36],
  ['SYSTEM START VIEW mv', ''],
  ['SYSTEM STOP VIEW nosuch', ''],
  ['SYSTEM WAIT VIEW mv', 36],
  ['SYSTEM CANCEL VIEW mv', 36],
  ['SYSTEM STOP VIEW v', ''],
  ['INSERT INTO src VALUES (4)', ''],
  ['SYSTEM REFRESH VIEW v', ''],
  ['SYSTEM WAIT VIEW v', ''],
  ['SELECT * FROM v ORDER BY a', `1
2
3`],
  ['SYSTEM START VIEW v', ''],
  ['SYSTEM WAIT VIEW v', ''],
  ['SELECT * FROM v ORDER BY a', `1
2
3
4`],
  ['SYSTEM REFRESH VIEW v', ''],
  ['SYSTEM WAIT VIEW v', ''],
  ['SELECT * FROM v ORDER BY a', `1
2
3
4`],
  ['SYSTEM CANCEL VIEW v', ''],
  ['SELECT status, exception FROM system.view_refreshes WHERE database = currentDatabase()', 'Scheduled'],
  ['INSERT INTO v VALUES (100)', ''],
  ['SELECT * FROM v ORDER BY a', `1
2
3
4
100`],
  ['TRUNCATE TABLE v', ''],
  ['SELECT * FROM v ORDER BY a', ''],
  ['RENAME TABLE v TO w', ''],
  ['SELECT view, status FROM system.view_refreshes WHERE database = currentDatabase()', 'w\tMissingDependencies'],
  ['SYSTEM REFRESH VIEW w', ''],
  ['SYSTEM WAIT VIEW w', ''],
  ['SELECT * FROM w ORDER BY a', `1
2
3
4`],
  ['DETACH TABLE w', ''],
  ['SELECT view, status FROM system.view_refreshes WHERE database = currentDatabase()', ''],
  ['ATTACH TABLE w', ''],
  ['DROP TABLE w', ''],
  ['SELECT count() FROM system.view_refreshes WHERE database = currentDatabase()', '0'],
]);

testStatements('Failing refreshes and targets', [
  ['CREATE TABLE src (a UInt32) ENGINE = MergeTree ORDER BY a', ''],
  ['INSERT INTO src VALUES (1), (2), (3)', ''],
  ['CREATE MATERIALIZED VIEW f REFRESH EVERY 1 YEAR SETTINGS refresh_retries = 0 ENGINE = Memory EMPTY AS SELECT throwIf(a = 2, \'bad\') AS e, a FROM src',
    ''],
  ['SYSTEM REFRESH VIEW f', ''],
  ['SYSTEM WAIT VIEW f', 730],
  ['SELECT count() FROM f', '0'],
  ['CREATE MATERIALIZED VIEW g REFRESH EVERY 1 YEAR SETTINGS refresh_retries = 2, refresh_retry_initial_backoff_ms = 50, refresh_retry_max_backoff_ms = 100 ENGINE = Memory EMPTY AS SELECT throwIf(a = 2, \'bad\') AS e, a FROM src',
    ''],
  ['SYSTEM REFRESH VIEW g', ''],
  ['SYSTEM WAIT VIEW g', 730],
  ['CREATE TABLE t1 (a UInt32, x String DEFAULT \'q\', y UInt8 MATERIALIZED 3) ENGINE = MergeTree ORDER BY a', ''],
  ['CREATE MATERIALIZED VIEW h1 REFRESH EVERY 1 YEAR TO t1 AS SELECT a, a AS nope FROM src', 8],
  ['CREATE MATERIALIZED VIEW h2 REFRESH EVERY 1 YEAR TO t1 AS SELECT a FROM src', ''],
  ['SYSTEM WAIT VIEW h2', ''],
  ['SELECT *, y FROM t1 ORDER BY a', `1	q	3
2	q	3
3	q	3`],
  ['SELECT * FROM h2 ORDER BY a', `1
2
3`],
  ['CREATE MATERIALIZED VIEW h3 REFRESH EVERY 1 YEAR TO nosuch AS SELECT a FROM src', 60],
  ['CREATE MATERIALIZED VIEW h4 REFRESH EVERY 1 YEAR TO t1 (a UInt8) AS SELECT a FROM src', 36],
  ['CREATE MATERIALIZED VIEW h5 REFRESH EVERY 1 YEAR TO src AS SELECT a + 1 AS a FROM src', ''],
  ['SYSTEM WAIT VIEW h5', ''],
  ['SELECT * FROM src ORDER BY a', `2
3
4`],
  ['SYSTEM REFRESH VIEW h5', ''],
  ['SYSTEM WAIT VIEW h5', ''],
  ['SELECT * FROM src ORDER BY a', `3
4
5`],
  ['CREATE TABLE nul (a UInt32) ENGINE = Null', ''],
  ['CREATE MATERIALIZED VIEW h6 REFRESH EVERY 1 YEAR TO nul AS SELECT a FROM src', ''],
  ['CREATE MATERIALIZED VIEW h7 REFRESH EVERY 1 YEAR APPEND TO nul AS SELECT a FROM src', ''],
  ['CREATE MATERIALIZED VIEW h8 REFRESH EVERY 1 YEAR ENGINE = Null AS SELECT a FROM src', ''],
  ['CREATE MATERIALIZED VIEW h9 REFRESH EVERY 1 YEAR ENGINE = Log AS SELECT a FROM src', ''],
  ['SYSTEM WAIT VIEW h9', ''],
  ['SELECT * FROM h9 ORDER BY a', `3
4
5`],
  ['CREATE MATERIALIZED VIEW h10 REFRESH EVERY 1 YEAR ENGINE = Memory AS SELECT 1 AS a UNION ALL SELECT 2', ''],
  ['CREATE MATERIALIZED VIEW IF NOT EXISTS h10 REFRESH EVERY 1 YEAR ENGINE = Memory AS SELECT 1 AS a', ''],
  ['CREATE MATERIALIZED VIEW h10 REFRESH EVERY 1 YEAR ENGINE = Memory AS SELECT 1 AS a', 57],
  ['CREATE OR REPLACE MATERIALIZED VIEW h10 REFRESH EVERY 1 YEAR ENGINE = Memory AS SELECT 5 AS a', ''],
  ['SYSTEM WAIT VIEW h10', ''],
  ['SELECT * FROM h10', '5'],
  ['CREATE MATERIALIZED VIEW h11 REFRESH EVERY 1 YEAR SETTINGS nosuch = 1 ENGINE = Memory AS SELECT 5 AS a', 115],
  ['CREATE MATERIALIZED VIEW h12 REFRESH EVERY 1 YEAR DEPENDS ON nosuch ENGINE = Memory AS SELECT 5 AS a', ''],
  ['CREATE VIEW h13 REFRESH EVERY 1 YEAR AS SELECT 5 AS a', 62],
  ['CREATE MATERIALIZED VIEW h15 REFRESH EVERY 1 YEAR ENGINE = MergeTree ORDER BY a DEFINER = CURRENT_USER SQL SECURITY DEFINER AS SELECT 5 AS a',
    ''],
  ['SHOW CREATE TABLE h15', `CREATE MATERIALIZED VIEW demo.h15
REFRESH EVERY 1 YEAR
(
    \`a\` UInt8
)
ENGINE = MergeTree
ORDER BY a
SETTINGS index_granularity = 8192
DEFINER = default SQL SECURITY DEFINER
AS SELECT 5 AS a`],
  ['CREATE MATERIALIZED VIEW h16 REFRESH EVERY 1 YEAR ENGINE = Memory AS SELECT 5 AS a COMMENT \'c\'', ''],
  ['SHOW CREATE TABLE h16', `CREATE MATERIALIZED VIEW demo.h16
REFRESH EVERY 1 YEAR
(
    \`a\` UInt8
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
COMMENT 'c'
AS SELECT 5 AS a`],
  ['CREATE MATERIALIZED VIEW h17 REFRESH EVERY 1 YEAR ENGINE = Memory AS SELECT {p:UInt8} AS a', 456],
  ['SELECT name, database, dependencies_table, loading_dependencies_table FROM system.tables WHERE database = currentDatabase() AND name IN (\'src\', \'t1\', \'h2\', \'h10\', \'h12\') ORDER BY name', `h10	demo	[]	[]
h12	demo	[]	[]
h2	demo	[]	[]
src	demo	[]	[]
t1	demo	[]	[]`],
  ['ALTER TABLE h10 MODIFY QUERY SELECT 7 AS a', ''],
  ['SYSTEM REFRESH VIEW h10', ''],
  ['SYSTEM WAIT VIEW h10', ''],
  ['SELECT * FROM h10', '7'],
  ['ALTER TABLE h10 MODIFY QUERY SELECT 7 AS a, 8 AS b', 16],
]);

testStatements('Other tables and queries', [
  ['CREATE TABLE src (a UInt32) ENGINE = MergeTree ORDER BY a', ''],
  ['INSERT INTO src VALUES (1), (2)', ''],
  ['CREATE TABLE t (a UInt32) ENGINE = MergeTree ORDER BY a', ''],
  ['CREATE MATERIALIZED VIEW ap REFRESH EVERY 1 YEAR APPEND TO t AS SELECT a FROM src', ''],
  ['CREATE MATERIALIZED VIEW re REFRESH EVERY 1 YEAR TO t AS SELECT a + 10 AS a FROM src', ''],
  ['SYSTEM WAIT VIEW re', ''],
  ['ALTER TABLE ap MODIFY REFRESH EVERY 2 YEAR', 48],
  ['ALTER TABLE ap MODIFY REFRESH EVERY 2 YEAR APPEND', ''],
  ['SHOW CREATE TABLE ap', `CREATE MATERIALIZED VIEW demo.ap
REFRESH EVERY 2 YEAR APPEND TO demo.t
(
    \`a\` UInt32
)
DEFINER = default SQL SECURITY DEFINER
AS SELECT a
FROM demo.src`],
  ['CREATE MATERIALIZED VIEW x1 REFRESH AFTER 1 MONTH 2 DAY ENGINE = Memory AS SELECT 1 AS a', ''],
  ['SHOW CREATE TABLE x1', `CREATE MATERIALIZED VIEW demo.x1
REFRESH AFTER 1 MONTH 2 DAY
(
    \`a\` UInt8
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT 1 AS a`],
  ['CREATE MATERIALIZED VIEW x2 REFRESH EVERY 1 YEAR OFFSET 1 MONTH 2 DAY RANDOMIZE FOR 1 MONTH ENGINE = Memory AS SELECT 1 AS a', ''],
  ['SHOW CREATE TABLE x2', `CREATE MATERIALIZED VIEW demo.x2
REFRESH EVERY 1 YEAR OFFSET 1 MONTH 2 DAY RANDOMIZE FOR 1 MONTH
(
    \`a\` UInt8
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT 1 AS a`],
  ['CREATE MATERIALIZED VIEW x3 REFRESH EVERY 1 YEAR SETTINGS all_replicas = \'x\' ENGINE = Memory AS SELECT 1 AS a', 467],
  ['CREATE MATERIALIZED VIEW x4 REFRESH EVERY 1 YEAR SETTINGS all_replicas = true ENGINE = Memory AS SELECT 1 AS a', ''],
  ['SHOW CREATE TABLE x4', `CREATE MATERIALIZED VIEW demo.x4
REFRESH EVERY 1 YEAR SETTINGS all_replicas = true
(
    \`a\` UInt8
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT 1 AS a`],
  ['CREATE MATERIALIZED VIEW `x 5` REFRESH EVERY 1 YEAR DEPENDS ON `x 5`, x4 ENGINE = Memory AS SELECT 1 AS a', ''],
  ['SHOW CREATE TABLE `x 5`', `CREATE MATERIALIZED VIEW demo.\`x 5\`
REFRESH EVERY 1 YEAR DEPENDS ON demo.\`x 5\`, demo.x4
(
    \`a\` UInt8
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT 1 AS a`],
  ['CREATE MATERIALIZED VIEW x6 REFRESH EVERY 1 WEEK 1 DAY 25 HOUR ENGINE = Memory AS SELECT 1 AS a', ''],
  ['SHOW CREATE TABLE x6', `CREATE MATERIALIZED VIEW demo.x6
REFRESH EVERY 1 WEEK 2 DAY 1 HOUR
(
    \`a\` UInt8
)
ENGINE = Memory
DEFINER = default SQL SECURITY DEFINER
AS SELECT 1 AS a`],
  ['CREATE MATERIALIZED VIEW x7 REFRESH EVERY 1 DAY TO src AS SELECT 1 AS a UNION ALL SELECT 2', ''],
  ['CREATE MATERIALIZED VIEW x8 REFRESH EVERY 1 DAY ENGINE = MergeTree ORDER BY a PARTITION BY a % 2 TTL d + INTERVAL 1 YEAR AS SELECT 1 AS a, today() AS d',
    ''],
  ['SYSTEM WAIT VIEW x8', ''],
  ['SELECT a FROM x8', '1'],
  ['INSERT INTO x8 VALUES (5, today())', ''],
  ['SELECT a FROM x8 ORDER BY a', `1
5`],
  ['OPTIMIZE TABLE x8 FINAL', ''],
  ['SYSTEM REFRESH VIEW x8', ''],
  ['SYSTEM WAIT VIEW x8', ''],
  ['SELECT a FROM x8 ORDER BY a', '1'],
  ['CREATE MATERIALIZED VIEW x9 REFRESH EVERY 1 DAY ENGINE = AggregatingMergeTree ORDER BY k AS SELECT a % 2 AS k, sumState(a) AS s FROM src GROUP BY k',
    ''],
  ['SYSTEM WAIT VIEW x9', ''],
  ['SELECT k, sumMerge(s) FROM x9 GROUP BY k ORDER BY k', `0	2
1	1`],
  ['CREATE MATERIALIZED VIEW x10 REFRESH EVERY 1 DAY ENGINE = Join(ANY, LEFT, a) AS SELECT a, a * 2 AS b FROM src', ''],
  ['SYSTEM WAIT VIEW x10', ''],
  ['CREATE MATERIALIZED VIEW x11 REFRESH EVERY 1 DAY TO x8 AS SELECT 3 AS a, today() AS d', ''],
  ['SYSTEM WAIT VIEW x11', ''],
  ['CREATE VIEW v AS SELECT a + 100 AS a FROM src', ''],
  ['CREATE MATERIALIZED VIEW x12 REFRESH EVERY 1 DAY ENGINE = MergeTree ORDER BY a AS WITH c AS (SELECT a FROM v) SELECT a, count() OVER () AS n FROM c',
    ''],
  ['SYSTEM WAIT VIEW x12', ''],
  ['SELECT * FROM x12 ORDER BY a', `101	2
102	2`],
  ['ALTER TABLE x12 MODIFY QUERY SELECT a, 0::UInt64 AS n FROM src', ''],
  ['SHOW CREATE TABLE x12', `CREATE MATERIALIZED VIEW demo.x12
REFRESH EVERY 1 DAY
(
    \`a\` UInt64,
    \`n\` UInt64
)
ENGINE = MergeTree
ORDER BY a
SETTINGS index_granularity = 8192
DEFINER = default SQL SECURITY DEFINER
AS SELECT
    a,
    CAST('0', 'UInt64') AS n
FROM demo.src`],
  ['SYSTEM REFRESH VIEW x12', ''],
  ['SYSTEM WAIT VIEW x12', ''],
  ['SELECT * FROM x12 ORDER BY a', `1	0
2	0`],
  ['ALTER TABLE x12 MODIFY COMMENT \'text\'', ''],
  ['SHOW CREATE TABLE x12', `CREATE MATERIALIZED VIEW demo.x12
REFRESH EVERY 1 DAY
(
    \`a\` UInt64,
    \`n\` UInt64
)
ENGINE = MergeTree
ORDER BY a
SETTINGS index_granularity = 8192
DEFINER = default SQL SECURITY DEFINER
COMMENT 'text'
AS SELECT
    a,
    CAST('0', 'UInt64') AS n
FROM demo.src`],
  ['DROP TABLE src', ''],
  ['SYSTEM REFRESH VIEW x12', ''],
  ['SYSTEM WAIT VIEW x12', 730],
  ['SELECT * FROM x12 ORDER BY a', `1	0
2	0`],
  ['CREATE TABLE src (a UInt32) ENGINE = MergeTree ORDER BY a', ''],
  ['SYSTEM REFRESH VIEW x12', ''],
  ['SYSTEM WAIT VIEW x12', ''],
  ['SELECT count() FROM x12', '0'],
  ['EXCHANGE TABLES x4 AND x6', ''],
]);

testStatements('Views after their dependencies', [
  ['CREATE TABLE log0 (n String) ENGINE = MergeTree ORDER BY n', ''],
  ['CREATE MATERIALIZED VIEW p REFRESH EVERY 1 YEAR APPEND TO log0 AS SELECT \'p\' AS n', ''],
  ['SYSTEM WAIT VIEW p', ''],
  ['CREATE MATERIALIZED VIEW d REFRESH DEPENDS ON p APPEND TO log0 AS SELECT \'d\' AS n', ''],
  ['SYSTEM WAIT VIEW d', ''],
  ['CREATE MATERIALIZED VIEW f REFRESH DEPENDS ON p APPEND TO log0 EMPTY AS SELECT \'f\' AS n', ''],
  ['CREATE MATERIALIZED VIEW g REFRESH AFTER 1 YEAR DEPENDS ON p APPEND TO log0 AS SELECT \'g\' AS n', ''],
  ['SELECT view, status FROM system.view_refreshes WHERE database = currentDatabase() ORDER BY view', `d	WaitingForDependencies
f	WaitingForDependencies
g	Scheduled
p	Scheduled`],
  ['SELECT n, count() FROM log0 GROUP BY n ORDER BY n', `d	1
p	1`],
  ['DROP TABLE p', ''],
  ['SELECT view, status FROM system.view_refreshes WHERE database = currentDatabase() ORDER BY view', `d	MissingDependencies
f	MissingDependencies
g	MissingDependencies`],
  ['SYSTEM REFRESH VIEW f', ''],
  ['SYSTEM WAIT VIEW f', ''],
  ['SELECT n, count() FROM log0 GROUP BY n ORDER BY n', `d	1
f	1
p	1`],
]);

testStatements('Other table engines', [
  ['CREATE TABLE src (a UInt32) ENGINE = MergeTree ORDER BY a', ''],
  ['INSERT INTO src VALUES (1), (2)', ''],
  ['CREATE MATERIALIZED VIEW x10 REFRESH EVERY 1 DAY SETTINGS refresh_retries = 0 ENGINE = Join(ANY, LEFT, a) AS SELECT a, a * 2 AS b FROM src', ''],
  ['SYSTEM WAIT VIEW x10', ''],
  ['SELECT * FROM x10 ORDER BY a', `1	2
2	4`],
  ['CREATE MATERIALIZED VIEW x11 REFRESH EVERY 1 DAY SETTINGS refresh_retries = 0 ENGINE = Set AS SELECT a FROM src', ''],
  ['SYSTEM WAIT VIEW x11', ''],
  ['CREATE MATERIALIZED VIEW x12 REFRESH EVERY 1 DAY SETTINGS refresh_retries = 0 ENGINE = StripeLog AS SELECT a FROM src', ''],
  ['SYSTEM WAIT VIEW x12', ''],
  ['SELECT * FROM x12 ORDER BY a', `1
2`],
  ['CREATE MATERIALIZED VIEW x13 REFRESH EVERY 1 DAY SETTINGS refresh_retries = 0 ENGINE = Null AS SELECT a FROM src', ''],
  ['SYSTEM WAIT VIEW x13', ''],
  ['CREATE MATERIALIZED VIEW x14 REFRESH EVERY 1 DAY SETTINGS refresh_retries = 0 ENGINE = ReplacingMergeTree(b) ORDER BY a PARTITION BY a AS SELECT a, 1::UInt8 AS b FROM src',
    ''],
  ['SYSTEM WAIT VIEW x14', ''],
  ['SELECT * FROM x14 ORDER BY a', `1	1
2	1`],
  ['INSERT INTO src VALUES (3)', ''],
  ['SYSTEM REFRESH VIEW x10', ''],
  ['SYSTEM WAIT VIEW x10', ''],
  ['SYSTEM REFRESH VIEW x11', ''],
  ['SYSTEM WAIT VIEW x11', ''],
  ['SYSTEM REFRESH VIEW x12', ''],
  ['SYSTEM WAIT VIEW x12', ''],
  ['SELECT * FROM x12 ORDER BY a', `1
2
3`],
  ['SYSTEM REFRESH VIEW x14', ''],
  ['SYSTEM WAIT VIEW x14', ''],
  ['SELECT * FROM x14 ORDER BY a', `1	1
2	1
3	1`],
  ['TRUNCATE TABLE src', ''],
  ['SYSTEM REFRESH VIEW x14', ''],
  ['SYSTEM WAIT VIEW x14', ''],
  ['SELECT * FROM x14 ORDER BY a', ''],
  ['SYSTEM REFRESH VIEW x12', ''],
  ['SYSTEM WAIT VIEW x12', ''],
  ['SELECT * FROM x12 ORDER BY a', ''],
]);
