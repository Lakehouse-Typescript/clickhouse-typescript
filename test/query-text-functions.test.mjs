import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

// The expected values come from ClickHouse 26.10.2.103.
test('formatQuerySingleLineOrNull', () => checkAnswers({
  "SELECT formatQuerySingleLineOrNull(concat('select ', toString(number), if(number = 1, ' +', ''))) FROM numbers(3)":
    'SELECT 0 | \\N | SELECT 2',
  "formatQuerySingleLineOrNull('selec 1')": 'Nullable(String)\t\\N',
  "formatQuerySingleLineOrNull('select   1')": 'Nullable(String)\tSELECT 1',
}));

test('formatQuerySingleLine', () => checkAnswers({
  "formatQuerySingleLine('alter table t add column if not exists x String after y, drop partition 201901, update a=1 where b')":
    'String\tALTER TABLE t (ADD COLUMN IF NOT EXISTS `x` String AFTER y), (DROP PARTITION 201901), (UPDATE  a = 1 WHERE b)',
  "formatQuerySingleLine('insert into t (a, b) select 1::UInt8, [1,2,3][1], (1,2).1, x -> x + 1')":
    "String\tINSERT INTO t (a, b) SELECT CAST(\\'1\\', \\'UInt8\\'), [1, 2, 3][1], (1, 2).1, (x -> (x + 1))",
  "formatQuerySingleLine('select 1,2 from t')": 'String\tSELECT 1, 2 FROM t',
}));

test('formatQueryOrNull', () => checkAnswers({
  "formatQueryOrNull('select from where')": 'Nullable(String)\t\\N',
  'formatQueryOrNull(NULL)': 'Nullable(Nothing)\t\\N',
  "formatQueryOrNull(toLowCardinality('select 1'))": 'LowCardinality(Nullable(String))\tSELECT 1',
}));

test('formatQueryFromJSON', () => checkAnswers({
  "formatQueryFromJSON(parseQueryToJSON('select a, count() from t final where a > 1 group by a with totals having count() > 2 order by a'))":
    'String\tSELECT a, count() FROM t FINAL WHERE a > 1 GROUP BY a WITH TOTALS HAVING count() > 2 ORDER BY a ASC',
  "formatQueryFromJSON(parseQueryToJSON('select a, b from t where x = 1 order by a'))":
    'String\tSELECT a, b FROM t WHERE x = 1 ORDER BY a ASC',
  'formatQueryFromJSON(NULL)': 'Nullable(Nothing)\t\\N',
  'toTypeName(formatQueryFromJSON(NULL))': 'String\tNullable(Nothing)',
  "formatQueryFromJSON(toNullable(parseQueryToJSON('select 1')))": 'Nullable(String)\tSELECT 1',
  "toTypeName(formatQueryFromJSON(toLowCardinality(parseQueryToJSON('select 1'))))": 'String\tLowCardinality(String)',
  'formatQueryFromJSON(\'{"type":"Function","name":"f"}\')': 'String\tf()',
  'formatQueryFromJSON(\'{"type":"SetQuery","changes":[{"name":"a","value":{"field_type":"UInt64","value":1}}]}\')':
    'String\ta = 1',
}));

test('parseQueryToJSON', () => checkAnswers({
  "parseQueryToJSON('select 1')":
    'String\t{"type":"SelectWithUnionQuery","union_mode":"UNION_DEFAULT","list_of_selects":{"type":"ExpressionList","children":[{"type":"SelectQuery","select":{"type":"ExpressionList","children":[{"type":"Literal","value":{"field_type":"UInt64","value":1}}]}}]},"is_outfile_append":false,"is_outfile_truncate":false,"is_into_outfile_with_stdout":false}',
  'parseQueryToJSON(NULL)': 'Nullable(Nothing)\t\\N',
  "parseQueryToJSON(toNullable('select 1'))":
    'Nullable(String)\t{"type":"SelectWithUnionQuery","union_mode":"UNION_DEFAULT","list_of_selects":{"type":"ExpressionList","children":[{"type":"SelectQuery","select":{"type":"ExpressionList","children":[{"type":"Literal","value":{"field_type":"UInt64","value":1}}]}}]},"is_outfile_append":false,"is_outfile_truncate":false,"is_into_outfile_with_stdout":false}',
  "toTypeName(parseQueryToJSON(toLowCardinality('select 1')))": 'String\tLowCardinality(String)',
  "parseQueryToJSON('insert into t format TSV')":
    'String\t{"type":"InsertQuery","table":{"type":"Identifier","name":"t"},"format":"TSV"}',
}));

test('formatQuery', () => checkAnswers({
  "formatQuery('select a,b as c from t where x=1 and not y in (1,2) group by all order by a desc limit 3 by b limit 5')":
    'String\tSELECT\\n    a,\\n    b AS c\\nFROM t\\nWHERE (x = 1) AND (NOT (y IN (1, 2)))\\nGROUP BY ALL\\nORDER BY a DESC\\nLIMIT 3 BY b\\nLIMIT 5',
  "formatQuery('create table if not exists d.t on cluster c (a UInt8 default 1 comment \\'x\\', index i a type minmax granularity 2) engine=MergeTree order by (a,b) ttl d + interval 1 day settings x=1')":
    "String\tCREATE TABLE IF NOT EXISTS d.t ON CLUSTER c\\n(\\n    `a` UInt8 DEFAULT 1 COMMENT \\'x\\',\\n    INDEX i a TYPE minmax GRANULARITY 2\\n)\\nENGINE = MergeTree\\nORDER BY (a, b)\\nTTL d + toIntervalDay(1)\\nSETTINGS x = 1",
  "formatQuery('with recursive x as (select 1) select * from x left any join y using (a) union all select sum(a) over (partition by b order by c rows between 1 preceding and current row) from z')":
    'String\tWITH RECURSIVE\\n    x AS\\n    (\\n        SELECT 1\\n    )\\nSELECT *\\nFROM x\\nANY LEFT JOIN y USING (a)\\nUNION ALL\\nSELECT sum(a) OVER (PARTITION BY b ORDER BY c ASC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)\\nFROM z',
  "formatQuery('select 1')": 'String\tSELECT 1',
  "formatQuery('select 1,2 from t')": 'String\tSELECT\\n    1,\\n    2\\nFROM t',
  'formatQuery(NULL)': 'Nullable(Nothing)\t\\N',
  "formatQuery('select a in (1,)')": 'String\tSELECT a IN tuple(1)',
  "formatQuery(toLowCardinality('select 1'))": 'LowCardinality(String)\tSELECT 1',
  "formatQuery(toNullable('select 1'))": 'Nullable(String)\tSELECT 1',
  "formatQuery('select \\'é\\', `ü`')": "String\tSELECT\\n    \\'é\\',\\n    `ü`",
  'formatQuery(\'insert into t format CSV 1,"a\')': 'String\tINSERT INTO t FORMAT CSV',
  "formatQuery('insert into t (a, b) values (1, 2); select 1')": 'String\tINSERT INTO t (a, b) FORMAT Values',
  "formatQuery('insert into t settings a=1 values')": 'String\tINSERT INTO t\\nSETTINGS a = 1\\nFORMAT Values',
  "formatQuery('select (a), from t')": 'String\tSELECT (a)\\nFROM t',
}));

test('normalizeQueryKeepNames', () => checkAnswers({
  "normalizeQueryKeepNames(unhex('73656c6563742031'))": 'String\tselect ?',
  "normalizeQueryKeepNames(unhex('73656c65637420312c322c332c2061'))": 'String\tselect ?.., a',
  "normalizeQueryKeepNames(unhex('73656c65637420612c2031202c2062'))": 'String\tselect a, ?, b',
  "normalizeQueryKeepNames(unhex('73656c65637420313b'))": 'String\tselect ?;',
  "normalizeQueryKeepNames(unhex('73656c6563742060616263'))": 'String\tselect ',
  "normalizeQueryKeepNames(unhex('696e7365727420696e746f20742076616c7565732028312c32292c28332c3429'))":
    'String\tinsert into t values (?..),(?..)',
  "normalizeQueryKeepNames(unhex('73656c656374203120617320c3a9'))": 'String\tselect ? as ',
  "normalizeQueryKeepNames(unhex('73656c6563742031202b20312c20312b312c20312d312c20612d2d31'))":
    'String\tselect ? + ?..+?..-?, a ',
}));

test('normalizeQuery', () => checkAnswers({
  "normalizeQuery(unhex('73656c6563742031'))": 'String\tselect ?',
  "normalizeQuery(unhex('73656c6563742020202f2a2063202a2f2020312020202d2d2078'))": 'String\tselect ? ',
  "normalizeQuery(unhex('73656c65637420612e312e322c20615b315d2c20615b312c325d2c20696e2028312c32292c2028312c292c20282c31292c20312c2c32'))":
    'String\tselect a.?.?, a[?], a[?..], in (?..), (?,), (,?), ?..',
  "normalizeQuery(unhex('73656c6563742031202b20312c20312b312c20312d312c20612d2d31'))": 'String\tselect ? + ?..+?..-?, a ',
  'normalizeQuery(NULL)': 'Nullable(Nothing)\t\\N',
  "normalizeQuery(toLowCardinality('a 1'))": 'LowCardinality(String)\ta ?',
  "normalizeQuery(unhex('312c2d283229'))": 'String\t?,(?)',
  "normalizeQuery(unhex('31202d20322c2033'))": 'String\t? - ?..',
}));

test('normalizedQueryHashKeepNames', () => checkAnswers({
  "normalizedQueryHashKeepNames(unhex('73656c6563742031'))": 'UInt64\t6943869770405427504',
  "normalizedQueryHashKeepNames(unhex('73656c65637420312c322c332c2061'))": 'UInt64\t5317789197435378695',
  "normalizedQueryHashKeepNames(unhex('73656c65637420612c2031202c2062'))": 'UInt64\t5691752136520314452',
  "normalizedQueryHashKeepNames(unhex('73656c65637420313b2073656c6563742032'))": 'UInt64\t17405570110686976538',
  "normalizedQueryHashKeepNames(unhex('73656c6563742060616263'))": 'UInt64\t5192177278435405050',
  "normalizedQueryHashKeepNames(unhex('696e7365727420696e746f20742076616c7565732028312c32292c28332c3429'))":
    'UInt64\t17745335908823430693',
  "normalizedQueryHashKeepNames(unhex('73656c656374203120617320c3a9'))": 'UInt64\t10812097058476041544',
  "normalizedQueryHashKeepNames(unhex('73656c6563742031202b20312c20312b312c20312d312c20612d2d31'))": 'UInt64\t748045547912656773',
}));

test('normalizedQueryHashUnordered', () => checkAnswers({
  "normalizedQueryHashUnordered(unhex('73656c6563742031'))": 'UInt64\t15233528423624929927',
  "normalizedQueryHashUnordered(unhex('73656c65637420612c2031202c2062'))": 'UInt64\t9295457904014582242',
  "normalizedQueryHashUnordered(unhex('73656c6563742060616263'))": 'UInt64\t3119736795297653182',
  "normalizedQueryHashUnordered(unhex('73656c65637420c3a9'))": 'UInt64\t11524591920736996882',
  "normalizedQueryHashUnordered(unhex('622c2d31'))": 'UInt64\t16932968428898707983',
  "normalizedQueryHashUnordered(unhex('312c202d61'))": 'UInt64\t10525328143037096308',
  "normalizedQueryHashUnordered(unhex('312c322c202d61'))": 'UInt64\t2119935214517069569',
  "normalizedQueryHashUnordered(unhex('312c2c202d32'))": 'UInt64\t9703424825196676280',
}));

test('normalizedQueryHash', () => checkAnswers({
  "SELECT uniqExact(normalizedQueryHash(concat('select ', toString(number)))) FROM numbers(5)": '1',
  "normalizedQueryHash(unhex('73656c6563742031'))": 'UInt64\t6943869770405427504',
  "normalizedQueryHash(unhex('73656c6563742078273431272c2024246124242c206e756c6c2c20747275652c20316535'))":
    'UInt64\t13500002763298328776',
  "normalizedQueryHash(unhex('622c2d31'))": 'UInt64\t17872577475272344729',
  'normalizedQueryHash(NULL)': 'Nullable(Nothing)\t\\N',
  "normalizedQueryHash(toNullable('a'))": 'Nullable(UInt64)\t10863254463029944905',
  "normalizedQueryHash(toLowCardinality('a'))": 'LowCardinality(UInt64)\t10863254463029944905',
  "normalizedQueryHash(unhex('312c322c202d61'))": 'UInt64\t1285960514678933438',
}));

test('tokenizeQuery', () => checkAnswers({
  'tokenizeQuery(NULL)': 'Nullable(Nothing)\t\\N',
}));

test('highlightQuery', () => checkAnswers({
  "toTypeName(highlightQuery('select 1'))":
    "String\tArray(Tuple(\\n    begin UInt64,\\n    end UInt64,\\n    type Enum8(\\'none\\' = 0, \\'keyword\\' = 1, \\'identifier\\' = 2, \\'function\\' = 3, \\'alias\\' = 4, \\'substitution\\' = 5, \\'number\\' = 6, \\'string\\' = 7, \\'string_escape\\' = 8, \\'string_metacharacter\\' = 9)))",
  "SELECT highlightQuery('select f(a) as b, {x:UInt8}, 1.5, \\'x\\\\n\\' from t where s like \\'%a_\\' -- c')":
    "[(0,6,'keyword'),(7,8,'function'),(9,10,'identifier'),(12,14,'keyword'),(15,16,'alias'),(18,27,'substitution'),(29,32,'number'),(34,36,'string'),(36,37,'string_escape'),(37,39,'string'),(40,44,'keyword'),(45,46,'identifier'),(47,52,'keyword'),(53,54,'identifier'),(55,59,'keyword'),(60,61,'string'),(61,62,'string_metacharacter'),(62,63,'string'),(63,64,'string_metacharacter'),(64,65,'string')]",
  "SELECT highlightQuery(concat('select ', repeat('a', number), ' + 1')) FROM numbers(1, 2)":
    "[(0,6,'keyword'),(7,8,'identifier'),(11,12,'number')] | [(0,6,'keyword'),(7,9,'identifier'),(12,13,'number')]",
  'highlightQuery(NULL)': 'Nullable(Nothing)\t\\N',
  "SELECT highlightQuery('')": '[]',
}));

test('obfuscateQueryWithSeed', () => checkAnswers({
  "obfuscateQueryWithSeed('sumIf SUMIF sumif sumIF SUMIf uniqExactIf uniqexactIf quantilesArrayMerge sumStateMergeState sumIfIf xIf anyLastDistinct medianIf', 1)":
    'String\tsumIf COURTHOUSE singer playgroundDIARIST SUMIf uniqExactIf finerHarvest quantilesArrayMerge sumStateMergeState sumIfIf landingHarvest anyLastDistinct medianIf',
  'obfuscateQueryWithSeed(\'"foo bar" `foo-bar` "sum" `a.b` `` "1abc" "élan vital" `foo`\', 3)':
    'String\t"workbench" `humanity` "tell" `forearm` `` "roadway" "threat" `aquifer`',
  "obfuscateQueryWithSeed('0 1 2 3 4 10 100 200 2000000 18446744073709551615 99999999999999999999 1.25 2e10 2e100000 0x2F 0b11 2_000 3.e5 .5', 3)":
    'String\t0 1 2 2 6 10 100 206 1473084 18141015263595927335 6155664784882519709 1.26 2e10 2e-31072 0xE6 0b00 2_000 2.e5 .6',
  "obfuscateQueryWithSeed('select \\'abc', 3)": "String\tselect \\'abc",
  "obfuscateQueryWithSeed('foo', -1)": 'String\tyolk',
  "obfuscateQueryWithSeed('foo', '1')": 'String\tarcher',
  "obfuscateQueryWithSeed('foo', '12345678')": 'String\tdickey',
  "obfuscateQueryWithSeed('foo', NULL)": 'Nullable(Nothing)\t\\N',
  "obfuscateQueryWithSeed('foo', toNullable(1))": 'Nullable(String)\tanthropology',
  "obfuscateQueryWithSeed(toLowCardinality('foo'), 1)": 'LowCardinality(String)\tanthropology',
}));

test('obfuscateQuery', () => checkAnswers({
  'obfuscateQuery(NULL)': 'Nullable(Nothing)\t\\N',
}));

test('query-text-functions errors', () => checkErrors({
  'formatQueryOrNull(1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'query' to function 'formatQueryOrNull'. Expected: String, got:"],
  'formatQueryFromJSON()': ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function formatQueryFromJSON takes 1 or 2 arguments, got 0'],
  "formatQueryFromJSON('a', 'b', 'c')":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function formatQueryFromJSON takes 1 or 2 arguments, got 3'],
  'formatQueryFromJSON(1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument of function formatQueryFromJSON must be String, got UInt8'],
  "formatQueryFromJSON('{}', 1)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Second argument of function formatQueryFromJSON must be String, got UInt8'],
  'formatQueryFromJSON(\'{"type":"Literal"}\')':
    ['BAD_ARGUMENTS', "Missing required 'value' key for Literal during AST JSON deserialization"],
  'formatQueryFromJSON(\'{"type":"Identifier","name":1}\')':
    ['BAD_ARGUMENTS', "Expected a string for key 'name' during AST JSON deserialization"],
  'formatQueryFromJSON(\'{"type":"ExpressionList","children":[1]}\')':
    ['BAD_ARGUMENTS', "Null element at index 0 in 'children' array during AST JSON deserialization"],
  'formatQueryFromJSON(\'{"type":"SelectQuery","select":1}\')':
    ['BAD_ARGUMENTS', "Expected JSON object for key 'select' during AST JSON deserialization"],
  "parseQueryToJSON('select 1; select 2')":
    ['SYNTAX_ERROR', 'Syntax error (Multi-statements are not allowed): failed at position 9 (end of query): ; select 2. '],
  "parseQueryToJSON('select 1', 2)":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function parseQueryToJSON doesn't match: passed 2, should be 1"],
  'parseQueryToJSON(1)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Argument of function parseQueryToJSON must be String, got UInt8'],
  "formatQuery('selec 1')": ['SYNTAX_ERROR', 'Syntax error: failed at position 1 (selec): selec 1. '],
  'formatQuery(1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'query' to function 'formatQuery'. Expected: String, got: UInt8"],
  'formatQuery()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function formatQuery doesn't match: passed 0, should be 1"],
  "normalizeQuery(toFixedString('a',2))": ['ILLEGAL_COLUMN', 'Cannot apply function normalizeQuery to fixed string'],
  'normalizeQuery(1)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument of function normalizeQuery'],
  'normalizedQueryHash(1)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument of function normalizedQueryHash'],
  "normalizedQueryHash(toFixedString('a',2))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type FixedString(2) of argument of function normalizedQueryHash'],
  'tokenizeQuery(1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'query' to function 'tokenizeQuery'. Expected: String, got: UInt8"],
  'tokenizeQuery()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function tokenizeQuery doesn't match: passed 0, should be 1"],
  "obfuscateQueryWithSeed('foo', toFixedString('ab', 4))":
    ['ILLEGAL_COLUMN', 'Second argument of function obfuscateQueryWithSeed must be an integer type or String'],
  "obfuscateQueryWithSeed(toFixedString('foo', 5), 1)":
    ['ILLEGAL_COLUMN', 'First argument of function obfuscateQueryWithSeed must be String'],
  "obfuscateQuery(toFixedString('foo', 3))": ['ILLEGAL_COLUMN', 'First argument of function obfuscateQuery must be String'],
  "fuzzQuery('select 1')":
    ['SUPPORT_IS_DISABLED', 'Function `fuzzQuery` is disabled. Set `allow_fuzz_query_functions` to 1 to enable it'],
}));
