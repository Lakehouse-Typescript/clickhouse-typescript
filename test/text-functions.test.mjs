import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

// The expected values come from ClickHouse 26.10.2.103.
test('alphaTokens', () => checkAnswers({
  "alphaTokens('abca1abc',1)": "Array(String)\t['abca']",
  "alphaTokens('abca1abc',-1)": "Array(String)\t['abca','abc']",
  "alphaTokens(toNullable('a b'))": "Array(String)\t['a','b']",
  'alphaTokens(NULL)': 'Nullable(Nothing)\t\\N',
  "alphaTokens('')": 'Array(String)\t[]',
  "SELECT alphaTokens('a b c',2) SETTINGS splitby_max_substrings_includes_remaining_string=1": "['a','b c']",
  "SELECT alphaTokens('1a1b2',2) SETTINGS splitby_max_substrings_includes_remaining_string=1": "['a','b2']",
  "SELECT alphaTokens('1a1b',2) SETTINGS splitby_max_substrings_includes_remaining_string=1": "['a','b']",
}));

test('appendTrailingCharIfAbsent', () => checkAnswers({
  "appendTrailingCharIfAbsent('','/')": 'String\t',
  "appendTrailingCharIfAbsent(toNullable('a'),'b')": 'Nullable(String)\tab',
  "appendTrailingCharIfAbsent(NULL,'b')": 'Nullable(Nothing)\t\\N',
  "appendTrailingCharIfAbsent(toLowCardinality('a'),'b')": 'LowCardinality(String)\tab',
  "appendTrailingCharIfAbsent(materialize('ab'),'b')": 'String\tab',
}));

test('convertCharset', () => checkAnswers({
  "hex(convertCharset('日本語 é', 'utf-8', 'euc-jp'))": 'String\tC6FCCBDCB8EC208FABB1',
  "hex(convertCharset('日本語 é', 'utf-8', 'shift_jis'))": 'String\t93FA967B8CEA20FCFC',
  "hex(convertCharset('漢字 €', 'utf-8', 'gb18030'))": 'String\t9D68D7D620A2E3',
  "hex(convertCharset('한국어', 'utf-8', 'euc-kr'))": 'String\tC7D1B1B9BEEE',
  "hex(convertCharset(unhex('8FA1418FB0A18EB1'), 'euc-jp', 'utf-8'))": 'String\t1A1A41E4B882EFBDB1',
  "hex(convertCharset('a€', 'utf-8', 'utf-16'))": 'String\tFFFE6100AC20',
  "SELECT groupArray(convertCharset(char(65 + number, 192 + number), 'windows-1251', 'utf-8')) FROM numbers(3)":
    "['AА','BБ','CВ']",
  "convertCharset(NULL, 'latin1', 'utf-8')": 'Nullable(Nothing)\t\\N',
}));

test('splitByWhitespace', () => checkAnswers({
  "SELECT splitByWhitespace(' a  b c ',2) SETTINGS splitby_max_substrings_includes_remaining_string=1": "['a','b c ']",
  "SELECT splitByWhitespace(' a  b   c d ',2) SETTINGS splitby_max_substrings_includes_remaining_string=1": "['a','b   c d ']",
  "SELECT splitByWhitespace('  a  b   c d ',1) SETTINGS splitby_max_substrings_includes_remaining_string=1": "['a  b   c d ']",
  "SELECT splitByWhitespace('  a b  ',2) SETTINGS splitby_max_substrings_includes_remaining_string=1": "['a','b  ']",
  "SELECT splitByWhitespace('  a b  ',3) SETTINGS splitby_max_substrings_includes_remaining_string=1": "['a','b']",
  "SELECT splitByWhitespace('  ',1) SETTINGS splitby_max_substrings_includes_remaining_string=1": '[]',
  "splitByWhitespace('a\\tb\\nc\\x0bd\\x0ce\\rf\\0g')": "Array(String)\t['a','b','c','d','e','f\\0g']",
  "splitByWhitespace(toNullable('a b'))": "Array(String)\t['a','b']",
}));

test('naturalSortKey', () => checkAnswers({
  "naturalSortKey('a1')": 'String\ta01',
  "naturalSortKey('a0')": 'String\ta00',
  "naturalSortKey('a12345678901234567890123')": 'String\ta92212345678901234567890123',
  'naturalSortKey(NULL)': 'Nullable(Nothing)\t\\N',
  "naturalSortKey(toNullable('a1'))": 'Nullable(String)\ta01',
  "naturalSortKey(toLowCardinality('a1'))": 'LowCardinality(String)\ta01',
  "hex(naturalSortKey('0001'))": 'String\t3031',
  "hex(naturalSortKey('é٣1'))": 'String\tC3A9D9A33031',
}));

test('reverseBySeparator', () => checkAnswers({
  "reverseBySeparator('a::b::::c','::')": 'String\tc::::b::a',
  "reverseBySeparator('a:::b','::')": 'String\t:b::a',
  "reverseBySeparator('','.')": 'String\t',
  "reverseBySeparator('a.b',NULL)": 'Nullable(Nothing)\t\\N',
  "reverseBySeparator(toNullable('a.b'),'.')": 'Nullable(String)\tb.a',
  "reverseBySeparator(toLowCardinality('a.b'),'.')": 'LowCardinality(String)\tb.a',
}));

test('digits', () => checkAnswers({
  'digits(1234567890, 1, 0)': 'UInt64\t0',
  'digits(1234567890, -20, 13)': 'UInt64\t123',
  'digits(-1234567890, 3, 2)': 'UInt64\t34',
  'digits(true, 1)': 'UInt64\t1',
  'digits(NULL, 1)': 'Nullable(UInt64)\t\\N',
  'digits(toNullable(123), 1)': 'Nullable(UInt64)\t123',
  'digits(toLowCardinality(123), 1)': 'LowCardinality(UInt64)\t123',
  'digits(materialize(12345), materialize(2), materialize(2))': 'UInt64\t23',
}));

test('stringBytesUniq', () => checkAnswers({
  "stringBytesUniq('')": 'UInt16\t0',
  'stringBytesUniq(NULL)': 'Nullable(Nothing)\t\\N',
  "stringBytesUniq(toNullable('aé'))": 'Nullable(UInt16)\t3',
  "stringBytesUniq(toLowCardinality('aé'))": 'LowCardinality(UInt16)\t3',
}));

test('stringBytesEntropy', () => checkAnswers({
  "stringBytesEntropy('')": 'Float64\t0',
  "stringBytesEntropy('ab')": 'Float64\t1',
  "stringBytesEntropy(toNullable('aé'))": 'Nullable(Float64)\t1.584962500721156',
  "stringBytesEntropy(toLowCardinality('aé'))": 'LowCardinality(Float64)\t1.584962500721156',
  "stringBytesEntropy(repeat('abcdefghij',7))": 'Float64\t3.321928094887362',
  "stringBytesEntropy('The quick brown fox jumps over the lazy dog')": 'Float64\t4.431965045349459',
}));

test('highlight', () => checkAnswers({
  "highlight('abcabc',['ab','bc'])": 'String\t<em>abcabc</em>',
  "highlight('aXbxc',['x'])": 'String\ta<em>X</em>b<em>x</em>c',
  "highlight('éÉ',['é'])": 'String\t<em>é</em>É',
  "highlight('aaaa',['aa'])": 'String\t<em>aaaa</em>',
  "highlight(NULL,['b'])": 'Nullable(Nothing)\t\\N',
  "highlight(toNullable('abc'),['b'])": 'Nullable(String)\ta<em>b</em>c',
  "highlight(toLowCardinality('abc'),['b'])": 'LowCardinality(String)\ta<em>b</em>c',
  "highlight('ab ab',['a','b'],'[',']')": 'String\t[ab] [ab]',
}));

test('prettyPrintJSON', () => checkAnswers({
  'prettyPrintJSON(\'{"a":[1,2,{"b":[]},{}],"c":null,"d":1.50,"e":"\\\\u00e9\\\\n/"}\')':
    'String\t{\\n    "a": [\\n        1,\\n        2,\\n        {\\n            "b": []\\n        },\\n        {}\\n    ],\\n    "c": null,\\n    "d": 1.5,\\n    "e": "é\\\\n/"\\n}',
  "prettyPrintJSON('[]')": 'String\t[]',
  'prettyPrintJSON(\'"a"\')': 'String\t"a"',
  'prettyPrintJSON(\'{"a":1}\',NULL)': 'Nullable(Nothing)\t\\N',
  'prettyPrintJSON(toNullable(\'{"a":1}\'))': 'Nullable(String)\t{\\n    "a": 1\\n}',
  'prettyPrintJSON(toLowCardinality(\'{"a":1}\'))': 'LowCardinality(String)\t{\\n    "a": 1\\n}',
  'prettyPrintJSON(\' { "a" : 1e5 , "b":12345678901234567890123, "c":-0.0, "a":2, "é":"é\\\\"\\\\\\\\\\\\t"} \')':
    'String\t{\\n    "a": 100000.0,\\n    "b": 1.2345678901234568e22,\\n    "c": -0.0,\\n    "a": 2,\\n    "é": "é\\\\"\\\\\\\\\\\\t"\\n}',
  "prettyPrintJSON('null')": 'String\tnull',
}));

test('extractTextFromHTML', () => checkAnswers({
  "extractTextFromHTML('a<b>c</b>d')": 'String\ta c d',
  "extractTextFromHTML('<script>a<b>c</script>d')": 'String\td',
  'extractTextFromHTML(NULL)': 'Nullable(Nothing)\t\\N',
  "extractTextFromHTML(toNullable('a <b>'))": 'Nullable(String)\ta',
  "extractTextFromHTML(toLowCardinality('a <b>c'))": 'LowCardinality(String)\ta c',
  "extractTextFromHTML('a<![CDATA[b]]>')": 'String\tab',
  "extractTextFromHTML('a\\x0bb\\x0cc')": 'String\ta b c',
  "extractTextFromHTML('x<b><![CDATA[y]]>z')": 'String\txy z',
}));

test('toDecimalString', () => checkAnswers({
  'toDecimalString(2.1456,2)': 'String\t2.15',
  'toDecimalString(nan,2)': 'String\tnan',
  'toDecimalString(5,77)': 'String\t5.00000000000000000000000000000000000000000000000000000000000000000000000000000',
  'toDecimalString(5,NULL)': 'Nullable(Nothing)\t\\N',
  'toDecimalString(toNullable(5),1)': 'Nullable(String)\t5.0',
  'toDecimalString(toLowCardinality(5),1)': 'LowCardinality(String)\t5.0',
  'toDecimalString(materialize(5.55),1)': 'String\t5.5',
  'toDecimalString(1.5,0)': 'String\t2',
}));

test('nested', () => checkAnswers({
  "nested(['a'],[1,2])": 'Array(Tuple(\\n    a UInt8))\t[(1),(2)]',
  "nested(['a b'],[1])": 'Array(Tuple(\\n    `a b` UInt8))\t[(1)]',
  "nested(['a'],[NULL,1])": 'Array(Tuple(\\n    a Nullable(UInt8)))\t[(NULL),(1)]',
  "nested(['a','b'],materialize([1,2]),['x','y'])": "Array(Tuple(\\n    a UInt8,\\n    b String))\t[(1,'x'),(2,'y')]",
  "nested(['1'],[1])": 'Array(Tuple(\\n    `1` UInt8))\t[(1)]',
  "nested(['a','b'],[],[])": 'Array(Tuple(\\n    a Nothing,\\n    b Nothing))\t[]',
  "nested(['a'],NULL)": 'Nullable(Nothing)\t\\N',
  "nested(['a.b'],[1])": 'Array(Tuple(\\n    `a.b` UInt8))\t[(1)]',
}));

test('validateNestedArraySizes', () => checkAnswers({
  'validateNestedArraySizes(1,[1],[2])': 'UInt8\t1',
  'validateNestedArraySizes(NULL,[1],[2])': 'Nullable(Nothing)\t\\N',
  'validateNestedArraySizes(toNullable(1),[1],[2])': 'Nullable(UInt8)\t1',
  'SELECT validateNestedArraySizes(number%2, [1], range(number)) FROM numbers(2)': '1 | 1',
}));

test('notHas', () => checkAnswers({
  "notHas(map('a', 1), 'a')": 'UInt8\t0',
  'notHas([1, 2], 2)': 'UInt8\t0',
  'notHas([1, NULL], NULL)': 'UInt8\t0',
}));

test('text-functions errors', () => checkErrors({
  "alphaTokens(toFixedString('ab c',5))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 's' to function 'alphaTokens'. Expected: String, got:"],
  'alphaTokens(1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 's' to function 'alphaTokens'. Expected: String, got: UInt8"],
  "appendTrailingCharIfAbsent('a','')":
    ['BAD_ARGUMENTS', 'Second argument of function appendTrailingCharIfAbsent must be a one-character string'],
  "appendTrailingCharIfAbsent(toFixedString('a',3),'b')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 's' to function 'appendTrailingCharIfAbsent'. Expected: String,"],
  "hex(convertCharset('é', 'UTF-8', 'ebcdic-us'))":
    ['CANNOT_CREATE_CHARSET_CONVERTER', 'Cannot create UConverter with charset ebcdic-us, error: U_FILE_ACCESS_ERROR'],
  "convertCharset('Café', 'foo', 'latin1')":
    ['CANNOT_CREATE_CHARSET_CONVERTER', 'Cannot create UConverter with charset foo, error: U_FILE_ACCESS_ERROR'],
  "splitByWhitespace('a b',2,3)":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "An incorrect number of arguments was specified for function 'splitByWhitespace'. Expected 1 mandatory argument and 1"],
  'splitByWhitespace([1])':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 's' to function 'splitByWhitespace'. Expected: String, got:"],
  "naturalSortKey(toFixedString('a1',4))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type FixedString(4) of argument of function naturalSortKey'],
  'naturalSortKey(1)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument of function naturalSortKey'],
  "reverseBySeparator(toFixedString('a.b',4))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'First argument for function reverseBySeparator must be String, got FixedString(4)'],
  "reverseBySeparator('a.b',materialize('.'))":
    ['ILLEGAL_COLUMN', 'Argument at index 1 for function reverseBySeparator must be constant'],
  'digits(1234567890, 0)': ['ZERO_ARRAY_OR_TUPLE_INDEX', 'Indices in number are 1-based'],
  'digits(12.5, 1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'number' to function 'digits'. Expected:"],
  "stringBytesUniq(toFixedString('ab',4))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type FixedString(4) of argument of function stringBytesUniq'],
  'stringBytesUniq(1)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument of function stringBytesUniq'],
  "stringBytesEntropy(toFixedString('abc',7))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type FixedString(7) of argument of function stringBytesEntropy'],
  'stringBytesEntropy(1)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument of function stringBytesEntropy'],
  "highlight('aXbxc',['x'],'<')": ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function highlight requires 2 or 4 arguments, got 3'],
  "highlight('abc',[])":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Array(Nothing) of second argument of function highlight, expected const Array(String)'],
  "prettyPrintJSON('')": ['BAD_ARGUMENTS', 'Invalid JSON string in function prettyPrintJSON: The document is empty'],
  'prettyPrintJSON(\'{"a":\')': ['BAD_ARGUMENTS', 'Invalid JSON string in function prettyPrintJSON: Invalid value'],
  "extractTextFromHTML(toFixedString('a',2))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type FixedString(2) of argument of function extractTextFromHTML'],
  'extractTextFromHTML(1)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument of function extractTextFromHTML'],
  'SELECT groupArray(toDecimalString(number / 3, number)) FROM numbers(4)':
    ['ILLEGAL_COLUMN', "A value of illegal type was provided as 2nd argument 'precision' to function 'toDecimalString'. Expected: const"],
  'toDecimalString(0.1,61)':
    ['CANNOT_PRINT_FLOAT_OR_DOUBLE_NUMBER', 'Too high precision requested for Float, must not be more than 60, got 61'],
  "nested(['a','b'],[1,2],[3])":
    ['SIZES_OF_ARRAYS_DONT_MATCH', 'The argument 2 and argument 3 of function nested have different array offsets'],
  "nested(['a','b'],[1,2])":
    ['BAD_ARGUMENTS', 'Size of nested names array for function nested does not match arrays arguments size. Actual 2. Expected 1'],
  'validateNestedArraySizes(1,[1],[2,3])': ['SIZES_OF_ARRAYS_DONT_MATCH', "Elements '[1]' and '[2,"],
  'validateNestedArraySizes(1,[1])':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Function validateNestedArraySizes needs more than two arguments; passed 2'],
}));
