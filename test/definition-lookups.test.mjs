import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('default expressions and constraints look up dictionaries, Join and Set tables', [
  ['CREATE TABLE src (id UInt64, name String, v Float64) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO src VALUES (1, \'one\', 1.5), (2, \'two\', 2.5)', ''],
  ['CREATE DICTIONARY dic (id UInt64, name String DEFAULT \'none\', v Float64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE \'src\')) LAYOUT(FLAT()) LIFETIME(0)',
    ''],
  ['CREATE TABLE jt (id UInt64, w String, n Nullable(Int32)) ENGINE = Join(ANY, LEFT, id)', ''],
  ['INSERT INTO jt VALUES (1, \'j1\', 10), (3, \'j3\', NULL)', ''],
  ['CREATE TABLE st (id UInt64) ENGINE = Set', ''],
  ['INSERT INTO st VALUES (1), (5)', ''],
  ['CREATE TABLE t1 (id UInt64, a String DEFAULT dictGet(\'dic\', \'name\', id), b String MATERIALIZED dictGetOrDefault(\'demo.dic\', \'name\', id, \'x\'), c UInt8 ALIAS dictHas(\'dic\', id)) ENGINE = MergeTree ORDER BY id',
    ''],
  ['SHOW CREATE TABLE t1', `CREATE TABLE demo.t1
(
    \`id\` UInt64,
    \`a\` String DEFAULT dictGet('demo.dic', 'name', id),
    \`b\` String MATERIALIZED dictGetOrDefault('demo.dic', 'name', id, 'x'),
    \`c\` UInt8 ALIAS dictHas('demo.dic', id)
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['INSERT INTO t1 (id) VALUES (1), (2), (3)', ''],
  ['SELECT id, a, b, c FROM t1 ORDER BY id', `1	one	one	1
2	two	two	1
3	none	x	0`],
  ['SELECT * FROM t1 ORDER BY id', `1	one
2	two
3	none`],
  ['INSERT INTO t1 (id, a) VALUES (4, \'own\')', ''],
  ['INSERT INTO t1 (id) SELECT number + 1 FROM numbers(2)', ''],
  ['SELECT id, a, b, c FROM t1 ORDER BY id, a', `1	one	one	1
1	one	one	1
2	two	two	1
2	two	two	1
3	none	x	0
4	own	x	0`],
  ['CREATE TABLE t2 (id UInt64, a String DEFAULT joinGet(\'jt\', \'w\', id), n Nullable(Int32) DEFAULT joinGet(\'demo.jt\', \'n\', id), m Nullable(String) MATERIALIZED joinGetOrNull(\'jt\', \'w\', id)) ENGINE = MergeTree ORDER BY id',
    ''],
  ['SHOW CREATE TABLE t2', `CREATE TABLE demo.t2
(
    \`id\` UInt64,
    \`a\` String DEFAULT joinGet('demo.jt', 'w', id),
    \`n\` Nullable(Int32) DEFAULT joinGet('demo.jt', 'n', id),
    \`m\` Nullable(String) MATERIALIZED joinGetOrNull('demo.jt', 'w', id)
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['INSERT INTO t2 (id) VALUES (1), (2), (3)', ''],
  ['SELECT id, a, n, m FROM t2 ORDER BY id', `1	j1	10	j1
2		\\N	\\N
3	j3	\\N	j3`],
  ['CREATE TABLE t3 (id UInt64, s UInt8 DEFAULT id IN st, CONSTRAINT c1 CHECK id NOT IN (100, 200)) ENGINE = MergeTree ORDER BY id', ''],
  ['SHOW CREATE TABLE t3', `CREATE TABLE demo.t3
(
    \`id\` UInt64,
    \`s\` UInt8 DEFAULT id IN (demo.st),
    CONSTRAINT c1 CHECK id NOT IN (100, 200)
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['INSERT INTO t3 (id) VALUES (1), (2), (5)', ''],
  ['SELECT * FROM t3 ORDER BY id', `1	1
2	0
5	1`],
  ['CREATE TABLE t4 (id UInt64, s UInt8 DEFAULT id IN demo.st) ENGINE = MergeTree ORDER BY id', ''],
  ['SHOW CREATE TABLE t4', `CREATE TABLE demo.t4
(
    \`id\` UInt64,
    \`s\` UInt8 DEFAULT id IN (demo.st)
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['INSERT INTO t4 (id) VALUES (1), (2), (5)', ''],
  ['SELECT * FROM t4 ORDER BY id', `1	1
2	0
5	1`],
  ['CREATE TABLE t5 (id UInt64, CONSTRAINT known CHECK dictHas(\'dic\', id)) ENGINE = MergeTree ORDER BY id', ''],
  ['SHOW CREATE TABLE t5', `CREATE TABLE demo.t5
(
    \`id\` UInt64,
    CONSTRAINT known CHECK dictHas('demo.dic', id)
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['INSERT INTO t5 VALUES (1)', ''],
  ['INSERT INTO t5 VALUES (9)', 469],
  ['CREATE TABLE t6 (id UInt64, CONSTRAINT known CHECK id IN demo.st) ENGINE = MergeTree ORDER BY id', ''],
  ['SHOW CREATE TABLE t6', `CREATE TABLE demo.t6
(
    \`id\` UInt64,
    CONSTRAINT known CHECK id IN (demo.st)
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['INSERT INTO t6 VALUES (1)', ''],
  ['INSERT INTO t6 VALUES (9)', 469],
  ['CREATE TABLE t7 (id UInt64, CONSTRAINT known CHECK joinGet(\'jt\', \'w\', id) = \'j1\') ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO t7 VALUES (1)', ''],
  ['INSERT INTO t7 VALUES (3)', 469],
  ['SELECT name, dependencies_database, dependencies_table FROM system.tables WHERE database = currentDatabase() ORDER BY name', `dic	[]	[]
jt	[]	[]
src	[]	[]
st	[]	[]
t1	[]	[]
t2	[]	[]
t3	[]	[]
t4	[]	[]
t5	[]	[]
t6	[]	[]
t7	[]	[]`],
  ['DROP DICTIONARY dic', 630],
  ['DROP TABLE dic', 520],
  ['DROP TABLE jt', 630],
  ['DROP TABLE st', 630],
  ['DROP TABLE src', 630],
  ['RENAME TABLE st TO st9', 630],
  ['RENAME TABLE jt TO jt9', 630],
  ['RENAME DICTIONARY dic TO dic9', 630],
  ['RENAME TABLE src TO src9', 630],
  ['TRUNCATE TABLE st', ''],
  ['INSERT INTO t3 (id) VALUES (1)', ''],
  ['DROP TABLE t1', ''],
  ['DROP TABLE t5', ''],
  ['DROP DICTIONARY dic', ''],
  ['DROP TABLE t2', ''],
  ['DROP TABLE jt', 630],
  ['DROP TABLE t7', ''],
  ['DROP TABLE jt', ''],
  ['CREATE TABLE e1 (id UInt64, a String DEFAULT dictGet(\'nodict\', \'name\', id)) ENGINE = MergeTree ORDER BY id', 36],
  ['INSERT INTO e1 (id) VALUES (1)', 60],
  ['CREATE TABLE e2 (id UInt64, a String DEFAULT joinGet(\'nojoin\', \'w\', id)) ENGINE = MergeTree ORDER BY id', 60],
  ['CREATE TABLE e3 (id UInt64, a UInt8 DEFAULT id IN noset) ENGINE = MergeTree ORDER BY id', 47],
  ['CREATE TABLE e4 (id UInt64, a UInt8 DEFAULT id IN (SELECT 1)) ENGINE = MergeTree ORDER BY id', 116],
  ['CREATE TABLE e5 (id UInt64, CONSTRAINT c CHECK id IN (SELECT 1)) ENGINE = MergeTree ORDER BY id', ''],
  ['CREATE TABLE e6 (id UInt64, a UInt8 DEFAULT id IN src) ENGINE = MergeTree ORDER BY id', 20],
  ['CREATE TABLE e7 (id UInt64, a UInt8 DEFAULT id IN st) ENGINE = Memory', ''],
  ['INSERT INTO st VALUES (7)', ''],
  ['INSERT INTO e7 (id) VALUES (7), (8)', ''],
  ['SELECT * FROM e7 ORDER BY id', `7	1
8	0`],
  ['ALTER TABLE t4 ADD COLUMN z UInt8 DEFAULT id IN st', ''],
  ['SELECT * FROM t4 ORDER BY id', `1	1	0
2	0	0
5	1	0`],
  ['ALTER TABLE t4 MATERIALIZE COLUMN z', ''],
  ['SELECT * FROM t4 ORDER BY id', `1	1	0
2	0	0
5	1	0`],
]);

testStatements('lookups in all kinds of columns, in views and after changes of the table', [
  ['CREATE TABLE one (id UInt64) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO one VALUES (1), (5)', ''],
  ['CREATE TABLE st (id UInt64) ENGINE = Set', ''],
  ['CREATE TABLE jt (id UInt64, w String) ENGINE = Join(ANY, LEFT, id)', ''],
  ['CREATE DICTIONARY dic (id UInt64, name String DEFAULT \'none\') PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY \'SELECT id, toString(id) AS name FROM demo.one\')) LAYOUT(FLAT()) LIFETIME(0)',
    ''],
  ['CREATE TABLE b1 (id UInt64, a String DEFAULT dictGet(dic, \'name\', id), b String DEFAULT joinGet(jt, \'w\', id), c String DEFAULT joinGet(demo.jt, \'w\', id), s UInt8 DEFAULT in(id, st), n UInt8 DEFAULT id NOT IN (st), g UInt8 DEFAULT id GLOBAL IN st) ENGINE = MergeTree ORDER BY id',
    ''],
  ['SHOW CREATE TABLE b1', `CREATE TABLE demo.b1
(
    \`id\` UInt64,
    \`a\` String DEFAULT dictGet(demo.dic, 'name', id),
    \`b\` String DEFAULT joinGet(demo.jt, 'w', id),
    \`c\` String DEFAULT joinGet(demo.jt, 'w', id),
    \`s\` UInt8 DEFAULT in(id, demo.st),
    \`n\` UInt8 DEFAULT id NOT IN (demo.st),
    \`g\` UInt8 DEFAULT id GLOBAL IN (demo.st)
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['INSERT INTO b1 (id) VALUES (1)', ''],
  ['SELECT * FROM b1', '1\t1\t\t\t0\t1\t0'],
  ['CREATE TABLE b9 (id UInt64, d Date) ENGINE = MergeTree ORDER BY id TTL d + INTERVAL 1 DAY DELETE WHERE dictHas(\'dic\', id)', ''],
  ['SHOW CREATE TABLE b9', `CREATE TABLE demo.b9
(
    \`id\` UInt64,
    \`d\` Date
)
ENGINE = MergeTree
ORDER BY id
TTL d + toIntervalDay(1) WHERE dictHas('dic', id)
SETTINGS index_granularity = 8192`],
  ['INSERT INTO b9 VALUES (1, \'2000-01-01\'), (2, \'2000-01-01\')', 36],
  ['OPTIMIZE TABLE b9 FINAL', ''],
  ['SELECT * FROM b9 ORDER BY id', ''],
  ['SELECT name, loading_dependencies_table FROM system.tables WHERE database = currentDatabase() ORDER BY name', `b1	['dic','jt','st']
b9	['dic']
dic	['one']
jt	[]
one	[]
st	[]`],
  ['CREATE TABLE b10 (id UInt64, d Date) ENGINE = MergeTree ORDER BY id TTL d + INTERVAL 1 DAY DELETE WHERE id IN st', 60],
  ['CREATE TABLE b11 (id UInt64, x UInt64, y UInt8 DEFAULT id IN (x)) ENGINE = MergeTree ORDER BY id', 47],
  ['CREATE TABLE b12 (id UInt64, x UInt64, y UInt8 DEFAULT id IN x) ENGINE = MergeTree ORDER BY id', 47],
  ['CREATE TABLE b13 (id UInt64, x Array(UInt64), y UInt8 DEFAULT id IN x) ENGINE = MergeTree ORDER BY id', 47],
  ['CREATE TABLE b14 (id UInt64, w LowCardinality(String) DEFAULT if(id IN st, \'in\', dictGet(\'dic\', \'name\', id))) ENGINE = MergeTree ORDER BY id',
    ''],
  ['INSERT INTO b14 (id) VALUES (1), (2)', ''],
  ['SELECT * FROM b14 ORDER BY id', `1	1
2	none`],
  ['CREATE TABLE b15 (id UInt64, e String EPHEMERAL dictGet(\'dic\', \'name\', id), f String DEFAULT e) ENGINE = MergeTree ORDER BY id', ''],
  ['SHOW CREATE TABLE b15', `CREATE TABLE demo.b15
(
    \`id\` UInt64,
    \`e\` String EPHEMERAL dictGet('demo.dic', 'name', id),
    \`f\` String DEFAULT e
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['INSERT INTO b15 (id) VALUES (1), (2)', ''],
  ['SELECT * FROM b15 ORDER BY id', `1	1
2	none`],
  ['CREATE TABLE b16 (id UInt64, a DEFAULT dictGet(\'dic\', \'name\', id), j DEFAULT joinGet(\'jt\', \'w\', id), s DEFAULT id IN st) ENGINE = MergeTree ORDER BY id',
    ''],
  ['DESCRIBE b16', `id	UInt64					
a	String	DEFAULT	dictGet('demo.dic', 'name', id)			
j	String	DEFAULT	joinGet('demo.jt', 'w', id)			
s	UInt8	DEFAULT	id IN (demo.st)`],
  ['ALTER TABLE b16 MODIFY COLUMN a String DEFAULT dictGetOrDefault(\'dic\', \'name\', id, \'zz\')', ''],
  ['INSERT INTO b16 (id) VALUES (1), (2)', ''],
  ['SELECT * FROM b16 ORDER BY id', `1	1		0
2	zz		0`],
  ['SELECT id, dictGet(\'dic\', \'name\', id) = a FROM b16 ORDER BY id', `1	1
2	0`],
  ['CREATE TABLE b17 (id UInt64, c String ALIAS dictGet(\'dic\', \'name\', id)) ENGINE = Memory', ''],
  ['INSERT INTO b17 VALUES (1), (2)', ''],
  ['SELECT id, c, length(c) FROM b17 WHERE c != \'\' ORDER BY c', `1	1	1
2	none	4`],
  ['SELECT c, count() FROM b17 GROUP BY c ORDER BY c', `1	1
none	1`],
  ['CREATE VIEW v17 AS SELECT c FROM b17', ''],
  ['SELECT * FROM v17 ORDER BY c', `1
none`],
  ['ALTER TABLE b16 UPDATE id = 1 WHERE 0', 420],
  ['ALTER TABLE b16 ADD CONSTRAINT z CHECK id IN (SELECT id FROM one)', ''],
  ['SHOW CREATE TABLE b16', `CREATE TABLE demo.b16
(
    \`id\` UInt64,
    \`a\` String DEFAULT dictGetOrDefault('demo.dic', 'name', id, 'zz'),
    \`j\` String DEFAULT joinGet('demo.jt', 'w', id),
    \`s\` UInt8 DEFAULT id IN (demo.st),
    CONSTRAINT z CHECK id IN (
        SELECT id
        FROM demo.one
    )
)
ENGINE = MergeTree
ORDER BY id
SETTINGS index_granularity = 8192`],
  ['INSERT INTO b16 (id) VALUES (1)', ''],
  ['INSERT INTO b16 (id) VALUES (2)', 469],
  ['CREATE TABLE b18 (id UInt64, CONSTRAINT q CHECK id IN (SELECT o.id FROM one AS o LEFT JOIN st USING id)) ENGINE = Memory', ''],
  ['CREATE TABLE b19 (id UInt64, CONSTRAINT q CHECK id IN one) ENGINE = Memory', ''],
  ['INSERT INTO b19 VALUES (1)', ''],
  ['INSERT INTO b19 VALUES (2)', 469],
  ['CREATE TABLE d1 (id UInt64) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO d1 VALUES (1), (2)', ''],
  ['ALTER TABLE d1 ADD COLUMN a String DEFAULT dictGet(\'dic\', \'name\', id), ADD COLUMN m String MATERIALIZED concat(\'m\', dictGet(\'dic\', \'name\', id))',
    ''],
  ['SELECT id, a, m FROM d1 ORDER BY id', `1	1	m1
2	none	mnone`],
  ['INSERT INTO d1 (id) VALUES (5)', ''],
  ['SELECT id, a, m FROM d1 ORDER BY id', `1	1	m1
2	none	mnone
5	5	m5`],
  ['OPTIMIZE TABLE d1 FINAL', ''],
  ['SELECT id, a, m FROM d1 WHERE a = \'5\' ORDER BY id', '5\t5\tm5'],
  ['INSERT INTO one VALUES (2)', ''],
  ['SELECT id, a, m FROM d1 ORDER BY id', `1	1	m1
2	none	mnone
5	5	m5`],
  ['ALTER TABLE d1 UPDATE a = \'z\' WHERE id = 2 SETTINGS mutations_sync = 1', ''],
  ['SELECT id, a, m FROM d1 ORDER BY id', `1	1	m1
2	z	mnone
5	5	m5`],
  ['ALTER TABLE d1 MATERIALIZE COLUMN m SETTINGS mutations_sync = 1', ''],
  ['SELECT id, a, m FROM d1 ORDER BY id', `1	1	m1
2	z	mnone
5	5	m5`],
  ['CREATE TABLE d2 (id UInt64, r UInt8 DEFAULT if(id IN (1, 2), 1, 0), s UInt8 DEFAULT id IN (demo.st)) ENGINE = Log', ''],
  ['INSERT INTO d2 (id) VALUES (1), (3)', ''],
  ['SELECT * FROM d2 ORDER BY id', `1	1	0
3	0	0`],
  ['INSERT INTO d2 SELECT id, 1, 1 FROM one', ''],
  ['SELECT * FROM d2 ORDER BY id', `1	1	0
1	1	1
2	1	1
3	0	0
5	1	1`],
  ['CREATE TABLE d3 (id UInt64, a String DEFAULT dictGet(\'demo.dic\', \'name\', id)) ENGINE = Memory', ''],
  ['INSERT INTO d2 (id) VALUES (5)', ''],
  ['SELECT * FROM d3', ''],
  ['ALTER TABLE d3 MODIFY COLUMN a DEFAULT \'plain\'', ''],
  ['SHOW CREATE TABLE d3', `CREATE TABLE demo.d3
(
    \`id\` UInt64,
    \`a\` String DEFAULT 'plain'
)
ENGINE = Memory`],
  ['ALTER TABLE d3 ADD COLUMN q String DEFAULT dictGet(\'nope\', \'name\', id)', 36],
  ['ALTER TABLE d1 ADD CONSTRAINT q CHECK dictHas(\'nope\', id)', ''],
  ['CREATE TABLE d5 (id UInt64, a String DEFAULT dictGet(\'dic\', \'name\', id)) ENGINE = Join(ANY, LEFT, id)', ''],
  ['CREATE TABLE d6 (id UInt64, a String TTL toDate(\'2000-01-01\') + id) ENGINE = MergeTree ORDER BY id', ''],
  ['CREATE OR REPLACE TABLE d3 (id UInt64, a String DEFAULT joinGet(\'jt\', \'w\', id)) ENGINE = Memory', ''],
  ['INSERT INTO jt VALUES (77, \'later\')', ''],
  ['INSERT INTO d3 (id) VALUES (77), (78)', ''],
  ['SELECT * FROM d3 ORDER BY id', `77	later
78`],
  ['EXCHANGE TABLES d3 AND d2', ''],
  ['RENAME TABLE d3 TO d33', ''],
  ['SELECT * FROM d33 ORDER BY id', `1	1	0
1	1	1
2	1	1
3	0	0
5	1	1
5	0	0`],
]);

testStatements('constraints look up their objects when rows are written', [
  ['CREATE TABLE q1 (id UInt64, CONSTRAINT q CHECK dictHas(\'nope\', id)) ENGINE = Memory', ''],
  ['SHOW CREATE TABLE q1', `CREATE TABLE demo.q1
(
    \`id\` UInt64,
    CONSTRAINT q CHECK dictHas('nope', id)
)
ENGINE = Memory`],
  ['INSERT INTO q1 VALUES (1)', 36],
  ['CREATE TABLE q2 (id UInt64, CONSTRAINT q CHECK joinGet(\'nojoin\', \'w\', id) = \'a\') ENGINE = Memory', ''],
  ['SHOW CREATE TABLE q2', `CREATE TABLE demo.q2
(
    \`id\` UInt64,
    CONSTRAINT q CHECK joinGet('demo.nojoin', 'w', id) = 'a'
)
ENGINE = Memory`],
  ['INSERT INTO q2 VALUES (1)', 60],
  ['CREATE TABLE q3 (id UInt64, CONSTRAINT q CHECK id IN noset) ENGINE = Memory', ''],
  ['SHOW CREATE TABLE q3', `CREATE TABLE demo.q3
(
    \`id\` UInt64,
    CONSTRAINT q CHECK id IN (demo.noset)
)
ENGINE = Memory`],
  ['INSERT INTO q3 VALUES (1)', 60],
  ['CREATE TABLE q4 (id UInt64, CONSTRAINT q CHECK id IN (SELECT x FROM nosource)) ENGINE = Memory', ''],
  ['SHOW CREATE TABLE q4', `CREATE TABLE demo.q4
(
    \`id\` UInt64,
    CONSTRAINT q CHECK id IN (
        SELECT x
        FROM demo.nosource
    )
)
ENGINE = Memory`],
  ['INSERT INTO q4 VALUES (1)', 60],
  ['CREATE TABLE q5 (id UInt64, CONSTRAINT q CHECK dictHas(\'nope\', idd)) ENGINE = Memory', 47],
  ['SELECT name, loading_dependencies_database, loading_dependencies_table FROM system.tables WHERE database = currentDatabase() ORDER BY name', `q1	['demo']	['nope']
q2	['demo']	['nojoin']
q3	['demo']	['noset']
q4	[]	[]`],
]);
