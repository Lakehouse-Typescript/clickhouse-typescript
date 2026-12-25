import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('a Nested column is one value in queries, defaults and mutations', [
  ['CREATE TABLE n1 (id UInt32, y Nested(a UInt8, b String)) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO n1 VALUES (1, [1, 2], [\'x\', \'y\']), (2, [], [])', ''],
  ['SELECT y FROM n1 ORDER BY id', `[(1,'x'),(2,'y')]
[]`],
  ['SELECT id, y AS z, toTypeName(y) FROM n1 ORDER BY id', `1	[(1,'x'),(2,'y')]	Array(Tuple(
    a UInt8,
    b String))
2	[]	Array(Tuple(
    a UInt8,
    b String))`],
  ['SELECT y[1] FROM n1 ORDER BY id', `(1,'x')
(0,'')`],
  ['SELECT y[1].1, y[1].a FROM n1 ORDER BY id', `1	1
0	0`],
  ['SELECT length(y), arrayMap(x -> x.2, y) FROM n1 ORDER BY id', `2	['x','y']
0	[]`],
  ['SELECT y.a, y FROM n1 ORDER BY id', `[1,2]	[(1,'x'),(2,'y')]
[]	[]`],
  ['SELECT id FROM n1 WHERE notEmpty(y)', '1'],
  ['SELECT id, v FROM n1 ARRAY JOIN y AS v ORDER BY id', `1	(1,'x')
1	(2,'y')`],
  ['SELECT id, y FROM n1 ARRAY JOIN y ORDER BY id', `1	(1,'x')
1	(2,'y')`],
  ['SELECT id, y.a, y.b FROM n1 ARRAY JOIN y ORDER BY id', `1	1	x
1	2	y`],
  ['SELECT t.y FROM n1 AS t ORDER BY t.id', `[(1,'x'),(2,'y')]
[]`],
  ['SELECT n1.y FROM n1 ORDER BY id', `[(1,'x'),(2,'y')]
[]`],
  ['SELECT * FROM (SELECT y FROM n1) ORDER BY ALL', `[]
[(1,'x'),(2,'y')]`],
  ['SELECT y FROM (SELECT * FROM n1) ORDER BY ALL', `[]
[(1,'x'),(2,'y')]`],
  ['SELECT count() FROM n1 GROUP BY y ORDER BY ALL', `1
1`],
  ['SELECT groupArray(y) FROM (SELECT y FROM n1 ORDER BY id)', '[[(1,\'x\'),(2,\'y\')],[]]'],
  ['SELECT id FROM n1 ORDER BY y DESC', `1
2`],
  ['SELECT y FROM n1 WHERE id = 1 FORMAT JSONEachRow', '{"y":[{"a":1,"b":"x"},{"a":2,"b":"y"}]}'],
  ['CREATE TABLE n2 (id UInt32, y Array(Tuple(a UInt8, b String))) ENGINE = Memory', ''],
  ['INSERT INTO n2 SELECT id, y FROM n1', ''],
  ['SELECT * FROM n2 ORDER BY id', `1	[(1,'x'),(2,'y')]
2	[]`],
  ['CREATE TABLE n3 (`x.a` Array(UInt8), `x.b` Array(UInt8), id UInt8) ENGINE = Memory', ''],
  ['INSERT INTO n3 VALUES ([1], [2], 3)', ''],
  ['SELECT x FROM n3', '[(1,2)]'],
  ['SELECT toTypeName(x) FROM n3', `Array(Tuple(
    a UInt8,
    b UInt8))`],
  ['CREATE TABLE n4 (`x.a` UInt8, `x.b` UInt8, id UInt8) ENGINE = Memory', ''],
  ['SELECT x FROM n4', 47],
  ['CREATE TABLE n5 (`x.a` Array(UInt8), id UInt8) ENGINE = Memory', ''],
  ['INSERT INTO n5 VALUES ([1, 5], 3)', ''],
  ['SELECT x, toTypeName(x) FROM n5', `[(1),(5)]	Array(Tuple(
    a UInt8))`],
  ['CREATE TABLE n6 (`x.a` Array(UInt8), `x.b` UInt8, id UInt8) ENGINE = Memory', ''],
  ['INSERT INTO n6 VALUES ([1, 5], 3, 4)', ''],
  ['SELECT x, toTypeName(x) FROM n6', `[(1),(5)]	Array(Tuple(
    a UInt8))`],
  ['SELECT y FROM n1 AS l JOIN n3 AS r ON l.id = r.id', ''],
  ['SELECT l.y, r.x FROM n1 AS l JOIN n5 AS r ON l.id < r.id ORDER BY l.id', `[(1,'x'),(2,'y')]	[(1),(5)]
[]	[(1),(5)]`],
  ['SELECT x FROM n3 AS a, n5 AS b', '[(1,2)]'],
  ['CREATE VIEW n7 AS SELECT id, y FROM n1', ''],
  ['SELECT * FROM n7 ORDER BY id', `1	[(1,'x'),(2,'y')]
2	[]`],
  ['DESCRIBE TABLE n7', `id	UInt32					
y	Array(Tuple(
    a UInt8,
    b String))`],
  ['SELECT columns(\'y\') FROM n1 ORDER BY id', `[1,2]	['x','y']
[]	[]`],
  ['SELECT * EXCEPT y FROM n1 ORDER BY id', `1	[1,2]	['x','y']
2	[]	[]`],
  ['SELECT * EXCEPT (y) FROM n1 ORDER BY id', `1	[1,2]	['x','y']
2	[]	[]`],
  ['SELECT nope FROM n1', 47],
  ['SELECT y.c FROM n1', 47],
  ['INSERT INTO n1 (id, y) VALUES (3, [(1, \'q\')])', 16],
  ['INSERT INTO n1 (id, y) SELECT 4, [(5, \'z\')]', 16],
  ['INSERT INTO n1 (id, y.a, y.b) VALUES (5, [1], [\'k\'])', ''],
  ['SELECT * FROM n1 ORDER BY id', `1	[1,2]	['x','y']
2	[]	[]
5	[1]	['k']`],
  ['SELECT id, y FROM n1 PREWHERE length(y) = 1 ORDER BY id', '5\t[(1,\'k\')]'],
  ['SELECT x, id FROM n5 ORDER BY x', '[(1),(5)]\t3'],
  ['CREATE TABLE n8 (id UInt32, y Nested(a UInt8, b String), c UInt64 ALIAS length(y), d UInt64 MATERIALIZED length(y.a)) ENGINE = MergeTree ORDER BY id',
    ''],
  ['INSERT INTO n8 (id, y.a, y.b) VALUES (1, [1, 2], [\'x\', \'y\'])', ''],
  ['SELECT id, y, c, d FROM n8', '1\t[(1,\'x\'),(2,\'y\')]\t2\t2'],
  ['SELECT id, y, c, d FROM n8 WHERE c = 2', '1\t[(1,\'x\'),(2,\'y\')]\t2\t2'],
  ['ALTER TABLE n1 UPDATE `y.b` = arrayMap(e -> e.2, y) WHERE 1 SETTINGS mutations_sync = 2', ''],
  ['DELETE FROM n1 WHERE length(y) = 0', ''],
  ['SELECT * FROM n1 ORDER BY id', `1	[1,2]	['x','y']
5	[1]	['k']`],
  ['SELECT y FROM n1 ORDER BY id SETTINGS enable_analyzer = 0', `[(1,'x'),(2,'y')]
[(1,'k')]`],
  ['SELECT n FROM (SELECT [1, 2] AS `n.a`, [\'a\', \'b\'] AS `n.b`)', '[(1,\'a\'),(2,\'b\')]'],
  ['WITH y AS q SELECT q FROM n1 ORDER BY id', `[(1,'x'),(2,'y')]
[(1,'k')]`],
  ['SELECT y FROM merge(currentDatabase(), \'^n1$\') ORDER BY id', `[(1,'x'),(2,'y')]
[(1,'k')]`],
]);

testStatements('whole Nested columns in joins, groups and views', [
  ['CREATE TABLE n1 (id UInt32, y Nested(a UInt8, b String)) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO n1 VALUES (1, [1, 2], [\'x\', \'y\']), (2, [], [])', ''],
  ['SELECT COLUMNS(\'y\') FROM n1 ORDER BY id', `[1,2]	['x','y']
[]	[]`],
  ['SELECT COLUMNS(\'i\') FROM n1 ORDER BY id', `1
2`],
  ['SELECT COLUMNS(\'.a\') FROM n1 ORDER BY id', `[1,2]
[]`],
  ['SELECT columns(\'i\') FROM n1 ORDER BY id', `1
2`],
  ['SELECT l.y, r.y FROM n1 AS l JOIN n1 AS r ON l.id = r.id ORDER BY l.id', `[(1,'x'),(2,'y')]	[(1,'x'),(2,'y')]
[]	[]`],
  ['SELECT l.y AS a, r.y AS b, a = b FROM n1 AS l JOIN n1 AS r USING id ORDER BY id', `[(1,'x'),(2,'y')]	[(1,'x'),(2,'y')]	1
[]	[]	1`],
  ['SELECT id FROM n1 AS l JOIN n1 AS r ON l.y = r.y ORDER BY l.id', `1
2`],
  ['SELECT id, (SELECT max(length(y)) FROM n1) AS m FROM n1 ORDER BY id', `1	2
2	2`],
  ['SELECT length(y) AS y FROM n1 ORDER BY id', `2
0`],
  ['SELECT id, y.a FROM n1 ARRAY JOIN y AS v, y.a AS w ORDER BY id', `1	[1,2]
1	[1,2]`],
  ['SELECT id, v.a, v.b, v, y FROM n1 ARRAY JOIN y AS v ORDER BY id', `1	1	x	(1,'x')	[(1,'x'),(2,'y')]
1	2	y	(2,'y')	[(1,'x'),(2,'y')]`],
  ['SELECT id, v FROM n1 LEFT ARRAY JOIN y AS v ORDER BY id', `1	(1,'x')
1	(2,'y')
2	(0,'')`],
  ['SELECT id, n, v FROM n1 ARRAY JOIN y AS v, arrayEnumerate(y.a) AS n ORDER BY id', `1	1	(1,'x')
1	2	(2,'y')`],
  ['SELECT id, z FROM n1 ARRAY JOIN arrayReverse(y) AS z ORDER BY id', `1	(2,'y')
1	(1,'x')`],
  ['SELECT id, any(y), max(y), uniqExact(y) FROM n1 GROUP BY id ORDER BY id', `1	[(1,'x'),(2,'y')]	[(1,'x'),(2,'y')]	1
2	[]	[]	1`],
  ['SELECT y, count() FROM n1 GROUP BY y ORDER BY y', `[]	1
[(1,'x'),(2,'y')]	1`],
  ['SELECT row_number() OVER (ORDER BY y) AS r, id FROM n1 ORDER BY id', `2	1
1	2`],
  ['SELECT y FROM n1 FINAL ORDER BY id LIMIT 1 BY y', 181],
  ['SELECT DISTINCT y FROM n1 ORDER BY y', `[]
[(1,'x'),(2,'y')]`],
  ['SELECT tuple(y) FROM n1 ORDER BY id', `([(1,'x'),(2,'y')])
([])`],
  ['SELECT (y AS q)[1], q FROM n1 ORDER BY id', `(1,'x')	[(1,'x'),(2,'y')]
(0,'')	[]`],
  ['SELECT y.size0, y.a.size0 FROM n1 ORDER BY id', 47],
  ['SELECT id, y FROM n1 WHERE y = [(1, \'x\'), (2, \'y\')]', '1\t[(1,\'x\'),(2,\'y\')]'],
  ['SELECT id FROM n1 WHERE (1, \'x\') IN y', '1'],
  ['SELECT id FROM n1 WHERE has(y, (1, \'x\'))', '1'],
  ['SELECT id FROM n1 WHERE y != [] AND id IN (SELECT id FROM n1 WHERE notEmpty(y))', '1'],
  ['CREATE MATERIALIZED VIEW mv ENGINE = Memory AS SELECT id, y FROM n1', ''],
  ['INSERT INTO n1 VALUES (3, [7], [\'z\'])', ''],
  ['SELECT * FROM mv', '3\t[(7,\'z\')]'],
  ['DESCRIBE TABLE (SELECT id, y FROM n1)', `id	UInt32					
y	Array(Tuple(
    a UInt8,
    b String))`],
  ['SELECT * FROM (SELECT id, y FROM n1 UNION ALL SELECT id, y FROM n1) ORDER BY ALL LIMIT 1', '1\t[(1,\'x\'),(2,\'y\')]'],
]);

testStatements('column matchers know Nested columns by their full names', [
  ['CREATE TABLE n1 (id UInt32, y Nested(a UInt8, b String)) ENGINE = MergeTree ORDER BY id', ''],
  ['INSERT INTO n1 VALUES (1, [1, 2], [\'x\', \'y\']), (2, [], [])', ''],
  ['SELECT * EXCEPT (`y.a`) FROM n1 ORDER BY id', `1	['x','y']
2	[]`],
  ['SELECT * EXCEPT (\'y\') FROM n1 ORDER BY id', `1
2`],
  ['SELECT * EXCEPT a FROM n1 ORDER BY id', `1	[1,2]	['x','y']
2	[]	[]`],
  ['SELECT * EXCEPT COLUMNS(\'b\') FROM n1 ORDER BY id', 62],
  ['SELECT * REPLACE (length(y.a) AS `y.a`) FROM n1 ORDER BY id', `1	2	['x','y']
2	0	[]`],
  ['SELECT * LIKE \'y%\' FROM n1 ORDER BY id', `[1,2]	['x','y']
[]	[]`],
  ['SELECT COLUMNS(y.a, id) FROM n1 ORDER BY id', `[1,2]	1
[]	2`],
  ['SELECT COLUMNS(\'^y\') APPLY length FROM n1 ORDER BY id', `2	2
0	0`],
  ['SELECT n1.COLUMNS(\'a$\') FROM n1 ORDER BY id', `[1,2]
[]`],
  ['SELECT l.COLUMNS(\'^y\'), r.* FROM n1 AS l JOIN n1 AS r ON l.id = r.id ORDER BY l.id', `[1,2]	['x','y']	1	[1,2]	['x','y']
[]	[]	2	[]	[]`],
]);

testStatements('fields of stored tuples and of arrays of tuples', [
  ['CREATE TABLE q5 (k UInt32, t Tuple(a Nullable(UInt8), b UInt8, c Tuple(d String, e Date)), n Array(Tuple(x UInt8, y String)), m Tuple(UInt8, String)) ENGINE = MergeTree ORDER BY k',
    ''],
  ['INSERT INTO q5 VALUES (1, (NULL, 1, (\'x\', \'2024-01-01\')), [(1, \'p\'), (2, \'q\')], (5, \'z\')), (2, (3, 2, (\'y\', \'2024-01-02\')), [], (6, \'w\'))',
    ''],
  ['SELECT t.b FROM q5 ORDER BY k', `1
2`],
  ['SELECT k, t.a, t.c, t.c.d FROM q5 ORDER BY k', `1	\\N	('x','2024-01-01')	x
2	3	('y','2024-01-02')	y`],
  ['SELECT k FROM q5 WHERE t.a IS NULL', '1'],
  ['SELECT k FROM q5 WHERE t.c.e = \'2024-01-02\'', '2'],
  ['SELECT q5.t.b, q5.t.c.d FROM q5 ORDER BY k', `1	x
2	y`],
  ['SELECT a.t.b FROM q5 AS a ORDER BY a.t.b DESC', `2
1`],
  ['SELECT t.c.d, count() FROM q5 GROUP BY t.c.d ORDER BY t.c.d', `x	1
y	1`],
  ['SELECT m.1, m.2 FROM q5 ORDER BY k', `5	z
6	w`],
  ['SELECT n.x, n.y FROM q5 ORDER BY k', `[1,2]	['p','q']
[]	[]`],
  ['SELECT t.b, l.k FROM q5 AS l JOIN q5 AS r ON l.k = r.k ORDER BY l.k', `1	1
2	2`],
  ['SELECT l.t.b, r.t.a FROM q5 AS l JOIN q5 AS r ON l.t.b = r.t.b ORDER BY l.k', `1	\\N
2	3`],
  ['SELECT t.zz FROM q5', 47],
  ['SELECT t FROM q5 WHERE t.b = 1', '(NULL,1,(\'x\',\'2024-01-01\'))'],
  ['ALTER TABLE q5 UPDATE m = tuple(t.b, t.c.d) WHERE t.b = 2 SETTINGS mutations_sync = 2', ''],
  ['SELECT k, m FROM q5 ORDER BY k', `1	(5,'z')
2	(2,'y')`],
  ['ALTER TABLE q5 ADD COLUMN w UInt64 DEFAULT t.b * 10, ADD COLUMN v String ALIAS t.c.d', ''],
  ['SELECT k, w, v FROM q5 ORDER BY k', `1	10	x
2	20	y`],
  ['CREATE TABLE q6 (k UInt32, t Tuple(a UInt8, b UInt8)) ENGINE = MergeTree ORDER BY t.b PARTITION BY t.a', ''],
  ['INSERT INTO q6 VALUES (1, (1, 9)), (2, (1, 8)), (3, (2, 7))', ''],
  ['SELECT * FROM q6 ORDER BY k', `1	(1,9)
2	(1,8)
3	(2,7)`],
  ['SELECT partition FROM system.parts WHERE database = currentDatabase() AND table = \'q6\' AND active ORDER BY 1', `1
2`],
  ['SELECT k FROM q6 WHERE t.b = 8', '2'],
  ['SHOW CREATE TABLE q6', `CREATE TABLE demo.q6
(
    \`k\` UInt32,
    \`t\` Tuple(
        a UInt8,
        b UInt8)
)
ENGINE = MergeTree
PARTITION BY t.a
ORDER BY t.b
SETTINGS index_granularity = 8192`],
  ['SELECT k, n.x FROM q5 WHERE notEmpty(n.x) ORDER BY k', '1\t[1,2]'],
  ['SELECT k, x FROM q5 ARRAY JOIN n.x AS x ORDER BY ALL', `1	1
1	2`],
  ['SELECT k, n.x FROM q5 ARRAY JOIN n ORDER BY ALL', `1	1
1	2`],
  ['SELECT k, z.x, z.y FROM q5 ARRAY JOIN n AS z ORDER BY ALL', `1	1	p
1	2	q`],
  ['SELECT a.n.y FROM q5 AS a ORDER BY k', `['p','q']
[]`],
  ['SELECT n.x[1] FROM q5 ORDER BY k', `1
0`],
  ['SELECT sum(arraySum(n.x)) FROM q5', '3'],
]);
