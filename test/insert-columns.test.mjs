import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('the column list of INSERT accepts matchers', [
  ['CREATE TABLE a (a Int8, b Int8 DEFAULT 5, c Int8 DEFAULT b + 1, m Int8 MATERIALIZED 3, al Int8 ALIAS 4) ENGINE = MergeTree ORDER BY a', ''],
  ['INSERT INTO a (* EXCEPT c) VALUES (1, 2)', ''],
  ['INSERT INTO a (* EXCEPT(b, c)) VALUES (2)', ''],
  ['INSERT INTO a (*) VALUES (3, 4, 5)', ''],
  ['INSERT INTO a (COLUMNS(\'^[ab]$\')) VALUES (6, 7)', ''],
  ['INSERT INTO a (a.*) VALUES (7, 7, 8)', ''],
  ['INSERT INTO a (COLUMNS(a, c)) VALUES (8, 9)', ''],
  ['INSERT INTO a (* EXCEPT a) SELECT 12, 13', ''],
  ['INSERT INTO TABLE a (a) VALUES (23) (24)', ''],
  ['SELECT * FROM a ORDER BY ALL', `0	12	13
1	2	3
2	5	6
3	4	5
6	7	8
7	7	8
8	5	9
23	5	6
24	5	6`],
  ['INSERT INTO a (* EXCEPT nosuch) VALUES (3, 4, 5)', ''],
  ['INSERT INTO a (COLUMNS(\'^z$\')) VALUES (6, 7)', 90],
  ['INSERT INTO a (a, a) VALUES (1, 1)', 15],
  ['INSERT INTO a (nosuch) VALUES (1)', 16],
  ['INSERT INTO a (m) VALUES (1)', 44],
  ['SELECT count() FROM a', '10'],
]);

testStatements('aliases of tables in GROUP BY keep the names of the columns', [
  ['CREATE TABLE t (id UInt32, s String) ENGINE = Memory', ''],
  ['INSERT INTO t VALUES (1, \'a\'), (1, \'b\'), (2, \'c\')', ''],
  ['SELECT id FROM t AS x GROUP BY x.id ORDER BY id', `1
2`],
  ['SELECT x.id, count() FROM t AS x GROUP BY id ORDER BY id', `1	2
2	1`],
  ['SELECT s FROM t AS x GROUP BY x.id', 215],
  ['SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = currentDatabase()', 't\tFOREIGN TABLE'],
  ['SELECT column_name, ordinal_position, data_type FROM information_schema.columns WHERE table_schema = currentDatabase() ORDER BY ordinal_position', `id	1	UInt32
s	2	String`],
]);
