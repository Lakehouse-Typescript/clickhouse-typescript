import { testStatements } from './helpers/statement-sequence.mjs';

testStatements('SHOW TABLES filters, limits and prints kinds', [
  ['CREATE TABLE a (id UInt32) ENGINE = MergeTree ORDER BY id', ''],
  ['CREATE TABLE ab (x Int8) ENGINE = Memory', ''],
  ['CREATE TABLE B (y Int8) ENGINE = Memory', ''],
  ['CREATE VIEW v AS SELECT 1 AS one', ''],
  ['SHOW TABLES', `B
a
ab
v`],
  ['SHOW TABLES LIKE \'a%\'', `a
ab`],
  ['SHOW TABLES NOT LIKE \'a%\'', `B
v`],
  ['SHOW TABLES ILIKE \'b%\'', 'B'],
  ['SHOW TABLES WHERE engine = \'Memory\' LIMIT 1', 'B'],
  ['SHOW TABLES LIMIT 1 + 1', `B
a`],
  ['SHOW FULL TABLES LIKE \'%b\'', 'ab\tMemory'],
  ['SHOW FULL TABLES WHERE name = \'v\'', 'v\tView'],
  ['SHOW TABLES LIKE \'a%\' FORMAT JSONEachRow', `{"name":"a"}
{"name":"ab"}`],
  ['SHOW TABLES FROM nodb', 81],
  ['SHOW TABLES WHERE foo = 1', 47],
]);

testStatements('SHOW COLUMNS and SHOW INDEXES describe keys and defaults', [
  ['CREATE TABLE a (id UInt32, s String DEFAULT \'x\' COMMENT \'the s\', d Date, n Nullable(Int64), m UInt8 MATERIALIZED 5, al UInt8 ALIAS 6, INDEX i1 (id, d) TYPE minmax GRANULARITY 3, INDEX i2 lower(s) TYPE bloom_filter) ENGINE = MergeTree PARTITION BY d PRIMARY KEY id ORDER BY (id, lower(s))',
    ''],
  ['SHOW COLUMNS FROM a', `al	UInt8	NO		6	
d	Date	NO		\\N	
id	UInt32	NO	PRI SOR	\\N	
m	UInt8	NO		5	
n	Nullable(Int64)	YES		\\N	
s	String	NO	SOR	'x'`],
  ['SHOW FULL COLUMNS FROM a LIKE \'s\'', 's\tString\tNO\tSOR\t\'x\'\t\t\\N\tthe s'],
  ['SHOW COLUMNS FROM a NOT LIKE \'%d%\'', `al	UInt8	NO		6	
m	UInt8	NO		5	
n	Nullable(Int64)	YES		\\N	
s	String	NO	SOR	'x'`],
  ['SHOW COLUMNS FROM a WHERE field = \'s\'', 's\tString\tNO\tSOR\t\'x\''],
  ['SHOW COLUMNS FROM a LIMIT 2', `al	UInt8	NO		6	
d	Date	NO		\\N`],
  ['SHOW COLUMNS FROM nope', ''],
  ['SHOW INDEXES FROM a', `a	1	i2	1		\\N	0	\\N	\\N	\\N	BLOOM_FILTER			YES	lower(s)
a	1	i1	1		\\N	0	\\N	\\N	\\N	MINMAX			YES	id, d
a	1	PRIMARY	1	id	A	0	\\N	\\N	\\N	PRIMARY			YES`],
  ['SHOW KEYS FROM a WHERE key_name = \'i1\'', 'a\t1\ti1\t1\t\t\\N\t0\t\\N\t\\N\t\\N\tMINMAX\t\t\tYES\tid, d'],
  ['SHOW INDEXES FROM nope', ''],
]);

testStatements('DESCRIBE lists columns, comments, codecs and subcolumns', [
  ['CREATE TABLE d (id UInt32 CODEC(ZSTD(1)), s String DEFAULT \'x\' COMMENT \'the s\', t Tuple(x Int8, y Array(String)), e Int8 ALIAS id + 1, dt DateTime TTL dt + INTERVAL 1 DAY) ENGINE = MergeTree ORDER BY id',
    ''],
  ['DESCRIBE TABLE d', `id	UInt32				ZSTD(1)	
s	String	DEFAULT	'x'	the s		
t	Tuple(
    x Int8,
    y Array(String))					
e	Int8	ALIAS	id + 1			
dt	DateTime					dt + toIntervalDay(1)`],
  ['DESC d SETTINGS describe_compact_output = 1', `id	UInt32
s	String
t	Tuple(
    x Int8,
    y Array(String))
e	Int8
dt	DateTime`],
  ['DESCRIBE d SETTINGS print_pretty_type_names = 0', `id	UInt32				ZSTD(1)	
s	String	DEFAULT	'x'	the s		
t	Tuple(x Int8, y Array(String))					
e	Int8	ALIAS	id + 1			
dt	DateTime					dt + toIntervalDay(1)`],
  ['DESCRIBE (SELECT id, s AS q, t.x FROM d)', `id	UInt32					
q	String					
t.x	Int8`],
  ['DESCRIBE numbers(3)', 'number\tUInt64'],
  ['DESCRIBE TABLE nope', 60],
]);

testStatements('SHOW CREATE prints the formatted definition', [
  ['CREATE TABLE a (id UInt32, s String DEFAULT \'x\' COMMENT \'the s\', d Date DEFAULT today(), n Nullable(Int64), INDEX i1 (id, d) TYPE minmax GRANULARITY 3, CONSTRAINT c CHECK id > 0, PROJECTION p (SELECT s ORDER BY s)) ENGINE = MergeTree PARTITION BY d PRIMARY KEY id ORDER BY (id, lower(s)) TTL d + INTERVAL 1 YEAR SETTINGS index_granularity = 100 COMMENT \'tab\'',
    ''],
  ['SHOW CREATE TABLE a', `CREATE TABLE demo.a
(
    \`id\` UInt32,
    \`s\` String DEFAULT 'x' COMMENT 'the s',
    \`d\` Date DEFAULT today(),
    \`n\` Nullable(Int64),
    INDEX i1 (id, d) TYPE minmax GRANULARITY 3,
    CONSTRAINT c CHECK id > 0,
    PROJECTION p
    (
        SELECT s
        ORDER BY s
    )
)
ENGINE = MergeTree
PARTITION BY d
PRIMARY KEY id
ORDER BY (id, lower(s))
TTL d + toIntervalYear(1)
SETTINGS index_granularity = 100
COMMENT 'tab'`],
  ['SHOW CREATE a', `CREATE TABLE demo.a
(
    \`id\` UInt32,
    \`s\` String DEFAULT 'x' COMMENT 'the s',
    \`d\` Date DEFAULT today(),
    \`n\` Nullable(Int64),
    INDEX i1 (id, d) TYPE minmax GRANULARITY 3,
    CONSTRAINT c CHECK id > 0,
    PROJECTION p
    (
        SELECT s
        ORDER BY s
    )
)
ENGINE = MergeTree
PARTITION BY d
PRIMARY KEY id
ORDER BY (id, lower(s))
TTL d + toIntervalYear(1)
SETTINGS index_granularity = 100
COMMENT 'tab'`],
  ['CREATE TABLE m (x Int8) ENGINE = Memory COMMENT \'it\'\'s\'', ''],
  ['SHOW CREATE TABLE m', `CREATE TABLE demo.m
(
    \`x\` Int8
)
ENGINE = Memory
COMMENT 'it\\'s'`],
  ['CREATE VIEW v AS SELECT id, s FROM a WHERE id > 1 ORDER BY id LIMIT 3', ''],
  ['SHOW CREATE VIEW v', `CREATE VIEW demo.v
(
    \`id\` UInt32,
    \`s\` String
)
AS SELECT
    id,
    s
FROM demo.a
WHERE id > 1
ORDER BY id ASC
LIMIT 3`],
  ['CREATE DICTIONARY dict (id UInt64, s String DEFAULT \'none\') PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE \'a\')) LAYOUT(HASHED()) LIFETIME(MIN 1 MAX 10) COMMENT \'words\'',
    ''],
  ['SHOW CREATE DICTIONARY dict', `CREATE DICTIONARY demo.dict
(
    \`id\` UInt64,
    \`s\` String DEFAULT 'none'
)
PRIMARY KEY id
SOURCE(CLICKHOUSE(TABLE 'a'))
LIFETIME(MIN 1 MAX 10)
LAYOUT(HASHED())
COMMENT 'words'`],
  ['SELECT name, comment FROM system.dictionaries WHERE database = currentDatabase()', 'dict\twords'],
  ['SHOW DICTIONARIES', 'dict'],
  ['SHOW CREATE VIEW a', 36],
  ['SHOW CREATE DICTIONARY a', 36],
  ['SHOW CREATE TABLE nope', 390],
  ['SHOW CREATE DATABASE nope', 81],
]);

testStatements('EXISTS and settings', [
  ['CREATE TABLE a (id UInt32) ENGINE = Memory', ''],
  ['CREATE VIEW v AS SELECT 1 AS x', ''],
  ['EXISTS TABLE a', '1'],
  ['EXISTS a', '1'],
  ['EXISTS VIEW a', '0'],
  ['EXISTS VIEW v', '1'],
  ['EXISTS DICTIONARY a', '0'],
  ['EXISTS TABLE nope', '0'],
  ['EXISTS DATABASE nope', '0'],
  ['SHOW SETTING max_block_size', '65409'],
  ['SHOW SETTING nope_setting', ''],
  ['SHOW FUNCTIONS LIKE \'plus\'', `plus	0	0			System	
Calculates the sum of two values \`x\` and \`y\`. Alias: \`x + y\` (operator).
It is possible to add an integer and a date or date with time. The former
operation increments the number of days in the date, the latter operation
increments the number of seconds in the date with time.
It is also possible to add a date and a time. Adding a \`Date\` and a \`Time\`
produces a \`DateTime\`. Adding a \`Date\` and a \`Time64\`, or a \`Date32\` and
a \`Time\` or \`Time64\`, produces a \`DateTime64\`.
Adding a \`Time\` or \`Time64\` to a \`DateTime\` or \`DateTime64\` applies the time
value as an offset in seconds. \`DateTime\` plus \`Time\` produces a \`DateTime\`,
any combination involving \`DateTime64\` or \`Time64\` produces a \`DateTime64\`
with the maximum scale of the two arguments.
    	plus(x, y)	- \`x\` — Left hand operand. - \`y\` — Right hand operand. 		Returns the sum of x and y	**Adding two numbers**

\`\`\`sql title=Query
SELECT plus(5,5)
\`\`\`

\`\`\`response title=Response
10
\`\`\`

**Adding an integer and a date**

\`\`\`sql title=Query
SELECT plus(toDate('2025-01-01'),5)
\`\`\`

\`\`\`response title=Response
2025-01-06
\`\`\`

**Adding a date and time**

\`\`\`sql title=Query
SELECT toDate('2025-01-01') + CAST('14:30:25', 'Time')
\`\`\`

\`\`\`response title=Response
2025-01-01 14:30:25
\`\`\`

	1.1.0	Arithmetic	1	0`],
  ['SHOW FOO', 62],
]);
