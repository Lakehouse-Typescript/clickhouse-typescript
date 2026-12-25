import { test } from 'node:test';
import { checkAnswers, checkErrors, withEngine } from './helpers/expressions.mjs';

/** Functions of whole blocks need an engine that evaluates them for a block of rows. */
async function checkBlockAnswers(context, answers) {
  let missing = false;
  await withEngine(async (engine) => {
    try { await engine.execute('SELECT blockSize()'); } catch (error) { missing = error.errorName === 'NOT_IMPLEMENTED'; }
  });
  if (missing) context.skip('the engine does not evaluate functions of blocks');
  else await checkAnswers(answers);
}

// The expected values come from ClickHouse 26.10.2.103.
test('formatRowNoNewline', () => checkAnswers({
  "SELECT formatRowNoNewline('JSONEachRow', number AS a, toDate(number) AS b) FROM numbers(2)":
    '{"a":0,"b":"1970-01-01"} | {"a":1,"b":"1970-01-02"}',
  "SELECT formatRowNoNewline('JSONEachRow', *, t.a AS z, a + 1) FROM (SELECT 1 AS a, 'x' AS b) AS t":
    '{"a":1,"b":"x","z":1,"plus(a, 1)":2}',
  "SELECT formatRowNoNewline('CSV', number, 'x') from numbers(2)": '0,"x" | 1,"x"',
  "formatRowNoNewline('CSV', 1, 'good')": 'String\t1,"good"',
}));

test('formatRow', () => checkAnswers({
  "SELECT formatRow('CSV', number, 'good') FROM numbers(3)": '0,"good"\\n | 1,"good"\\n | 2,"good"\\n',
  "SELECT formatRow('JSONEachRow', number+1 as x, number*2, 'good', [number], toString(number)) from numbers(2)":
    '{"x":1,"multiply(number, 2)":0,"\\\'good\\\'":"good","[number]":[0],"toString(number)":"0"}\\n | {"x":2,"multiply(number, 2)":2,"\\\'good\\\'":"good","[number]":[1],"toString(number)":"1"}\\n',
  "SELECT formatRow('CSVWithNames', number, 1.5, 1e3, 2, -1, 'a''b', NULL, true, number%2) from numbers(1)":
    '"number","1.5","1000.","2","-1","\\\'a\\\\\\\'b\\\'","NULL","true","modulo(number, 2)"\\n0,1.5,1000,2,-1,"a\\\'b",\\\\N,true,0\\n',
  "SELECT 1 as a, formatRow('CSVWithNames', a, a+1)": '1\t"a","plus(a, 1)"\\n1,2\\n',
  "WITH 5 as a select formatRow('CSVWithNames', a, a+1 as b, number) from numbers(1)": '"a","b","number"\\n5,6,0\\n',
  "SELECT formatRow('JSONEachRow', *) from (select 1 as a, 'x' as b)": '{"a":1,"b":"x"}\\n',
  "SELECT formatRow('CSVWithNames', number::String, cast(number,'String'), number != 1, LOWER('A')) from numbers(1)":
    '"CAST(number, \\\'String\\\')","CAST(number, \\\'String\\\')","notEquals(number, 1)","LOWER(\\\'A\\\')"\\n"0","0",1,"a"\\n',
  "SELECT formatRow('CSVWithNames', case number when 1 then 2 else 3 end) from numbers(1)":
    '"caseWithExpression(number, 1, 2, 3)"\\n3\\n',
  "SELECT formatRow('CSVWithNames', case when number=1 then 2 end) from numbers(1)":
    '"multiIf(equals(number, 1), 2, NULL)"\\n\\\\N\\n',
  "SELECT formatRow('CSVWithNames', number between 1 and 2, number in (1,2), number is null, not number, number >= 2 and 1 or 0) from numbers(1)":
    '"and(greaterOrEquals(number, 1), lessOrEquals(number, 2))","in(number, (1, 2))","isNull(number)","not(number)","or(and(greaterOrEquals(number, 2), 1), 0)"\\n0,0,0,1,0\\n',
  "formatRow('CSV', 1, 'good')": 'String\t1,"good"\\n',
  "formatRow('CSVWithNames', 1 as a)": 'String\t"a"\\n1\\n',
  "formatRow('Values', 1, 'a')": "String\t(1,\\'a\\')",
  "formatRow('JSONCompactEachRow', 1, NULL)": 'String\t[1, null]\\n',
  "formatRow('JSONStringsEachRow', 1, 2)": 'String\t{"1":"1","2":"2"}\\n',
  "formatRow('JSONObjectEachRow', 1, 2)": 'String\t{\\n\\t"row_1": {"1":1,"2":2}\\n}\\n',
}));

test('blockSerializedSize', (context) => checkBlockAnswers(context, {
  'SELECT blockSerializedSize()': '0',
  'SELECT blockSerializedSize(1)': '1',
  "SELECT blockSerializedSize(number, 'abc', toString(number)) from numbers(12)":
    '170 | 170 | 170 | 170 | 170 | 170 | 170 | 170 | 170 | 170 | 170 | 170',
  "SELECT blockSerializedSize(materialize(toLowCardinality(toNullable('a'))))": '3',
  'SELECT blockSerializedSize([NULL,1])': '12',
  "SELECT blockSerializedSize(materialize('a'), (1,[2,3]), map('k','v'))": '25',
  'SELECT blockSerializedSize(NULL)': '2',
  "SELECT blockSerializedSize(repeat('x', number*50)) from numbers(5)": '507 | 507 | 507 | 507 | 507',
  'blockSerializedSize(1)': 'UInt64\t1',
  "blockSerializedSize(materialize('abc'))": 'UInt64\t4',
  'blockSerializedSize([1,2])': 'UInt64\t10',
  "blockSerializedSize(toLowCardinality('a'))": 'LowCardinality(UInt64)\t2',
}));

test('blockSize', (context) => checkBlockAnswers(context, {
  'SELECT blockSize(), sum(number) from numbers(5) group by number order by number': '5\t0 | 5\t1 | 5\t2 | 5\t3 | 5\t4',
  'SELECT sum(blockSize()) from numbers(5)': '25',
  'SELECT blockSize() from numbers(7) limit 2': '2 | 2',
  'SELECT blockSize() from numbers(7) where number > 2': '4 | 4 | 4 | 4',
}));

test('dumpColumnStructure', (context) => checkBlockAnswers(context, {
  'SELECT dumpColumnStructure(1)': 'UInt8, Const(size = 1, UInt8(size = 1))',
  'SELECT dumpColumnStructure(number) from numbers(3)':
    'UInt64, UInt64(size = 3) | UInt64, UInt64(size = 3) | UInt64, UInt64(size = 3)',
  'SELECT dumpColumnStructure(toLowCardinality(toString(number%3))) from numbers(10) limit 1':
    'LowCardinality(String), LowCardinality(size = 1, UInt8(size = 1), Unique(size = 2, String(size = 2)))',
  'SELECT dumpColumnStructure(toLowCardinality(toNullable(toString(number%3)))) from numbers(10) limit 1':
    'LowCardinality(Nullable(String)), LowCardinality(size = 1, UInt8(size = 1), Unique(size = 3, String(size = 3)))',
  'SELECT dumpColumnStructure([number, 2]) from numbers(3)':
    'Array(UInt64), Array(size = 3, UInt64(size = 3), UInt64(size = 6)) | Array(UInt64), Array(size = 3, UInt64(size = 3), UInt64(size = 6)) | Array(UInt64), Array(size = 3, UInt64(size = 3), UInt64(size = 6))',
  'SELECT dumpColumnStructure(materialize(tuple()))': 'Tuple(), Tuple(size = 1)',
  'SELECT dumpColumnStructure(NULL)':
    'Nullable(Nothing), Const(size = 1, Nullable(size = 1, Nothing(size = 1), UInt8(size = 1)))',
  "SELECT dumpColumnStructure(materialize(toDateTime64('2020-01-01 00:00:00', 3)))": 'DateTime64(3), DateTime64(size = 1)',
  'SELECT dumpColumnStructure(materialize(toDecimal64(1, 3)))': 'Decimal(18, 3), Decimal64(size = 1)',
  "SELECT dumpColumnStructure(toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0'))": 'UUID, Const(size = 1, UUID(size = 1))',
  "SELECT toTypeName(dumpColumnStructure(toLowCardinality('a')))": 'String',
  'dumpColumnStructure(toNullable(1))':
    'String\tNullable(UInt8), Const(size = 1, Nullable(size = 1, UInt8(size = 1), UInt8(size = 1)))',
  "dumpColumnStructure(materialize(map('a',1)))":
    'String\tMap(String, UInt8), Map(size = 1, Array(size = 1, UInt64(size = 1), Tuple(size = 1, String(size = 1), UInt8(size = 1))))',
  "dumpColumnStructure(materialize(toLowCardinality('a')))":
    'String\tLowCardinality(String), LowCardinality(size = 1, UInt8(size = 1), Unique(size = 2, String(size = 2)))',
}));

test('format-row-functions errors', () => checkErrors({
  "formatRow('CSV')":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function formatRow requires at least two arguments: the format name and its output expression(s)'],
  "formatRow('X', 1)": ['UNKNOWN_FORMAT', 'Unknown format X'],
  'formatRow(1, 1)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument to formatRow must be a format name'],
  "formatRow('Pretty', 1)":
    ['BAD_ARGUMENTS', 'Cannot turn rows into a Pretty format strings. formatRow function supports only row output formats'],
  "formatRow('Native', 1 as a)":
    ['BAD_ARGUMENTS', 'Cannot turn rows into a Native format strings. formatRow function supports only row output formats'],
  "formatRow('Parquet', 1)":
    ['BAD_ARGUMENTS', 'Cannot turn rows into a Parquet format strings. formatRow function supports only row output formats'],
  'SELECT blockSize(1)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function blockSize doesn't match: passed 1, should be 0"],
  'SELECT dumpColumnStructure(1, 2)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function dumpColumnStructure doesn't match: passed 2, should be 1"],
  'dumpColumnStructure()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function dumpColumnStructure doesn't match: passed 0, should be 1"],
}));
