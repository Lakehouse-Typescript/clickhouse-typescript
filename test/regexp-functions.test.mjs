import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

// The expected values come from ClickHouse 26.10.2.103.
test('notILike', () => checkAnswers({
  "notILike('A','a')": 'UInt8\t0',
}));

test('notLike', () => checkAnswers({
  "notLike('A','a')": 'UInt8\t1',
}));

test('ilike', () => checkAnswers({
  "ilike('A','a')": 'UInt8\t1',
  "ilike('İ','i')": 'UInt8\t0',
}));

test('like', () => checkAnswers({
  "SELECT like(concat('a', toString(number)), 'a%2') FROM numbers(4)": '0 | 0 | 1 | 0',
  "like('abc', 'a%')": 'UInt8\t1',
  "like(NULL,'a')": 'Nullable(Nothing)\t\\N',
  "like(toLowCardinality('a'),'a')": 'LowCardinality(UInt8)\t1',
  "like(materialize(toNullable('a')),materialize('a'))": 'Nullable(UInt8)\t1',
  "like(toLowCardinality(toNullable('a')),'a')": 'LowCardinality(Nullable(UInt8))\t1',
  "like('A','a')": 'UInt8\t0',
}));

test('notMatchCaseInsensitive', () => checkAnswers({
  "notMatchCaseInsensitive('ABC','b')": 'UInt8\t0',
}));

test('matchCaseInsensitive', () => checkAnswers({
  "matchCaseInsensitive('ABC','b')": 'UInt8\t1',
}));

test('notMatch', () => checkAnswers({
  "notMatch('a','b')": 'UInt8\t1',
  "notMatch('a.b',')')": 'UInt8\t0',
  "notMatch('a',NULL)": 'Nullable(Nothing)\t\\N',
  "notMatch(toLowCardinality('a'),'a')": 'LowCardinality(UInt8)\t0',
}));

test('notSimilarTo', () => checkAnswers({
  "notSimilarTo('a','b')": 'UInt8\t1',
}));

test('similarTo', () => checkAnswers({
  "similarTo('abc','abc')": 'UInt8\t1',
  "similarTo('abc','ab')": 'UInt8\t0',
}));

test('multiMatchAnyIndex', () => checkAnswers({
  "SELECT multiMatchAnyIndex(concat('x', toString(number)), ['x1', 'x[23]']) FROM numbers(5)": '0 | 1 | 2 | 2 | 0',
  "multiMatchAnyIndex('abc', ['x','a'])": 'UInt64\t2',
  "multiMatchAnyIndex('abc', ['a','b','c'])": 'UInt64\t1',
  "multiMatchAnyIndex('abc', ['c','b','a'])": 'UInt64\t3',
  "SELECT multiMatchAnyIndex(materialize('abc'), CAST([],'Array(String)'))": '0',
}));

test('multiMatchAllIndices', () => checkAnswers({
  "multiMatchAllIndices('abc', ['','b'])": 'Array(UInt64)\t[1,2]',
  "multiMatchAllIndices('abcdef', ['f','bcd','cd','x','d','a','abcd'])": 'Array(UInt64)\t[6,2,3,5,7,1]',
  "multiMatchAllIndices('hello', ['l+','o','h.*o','hell','^h','o$','e'])": 'Array(UInt64)\t[5,7,1,4,2,3,6]',
  "multiMatchAllIndices('', ['a*','b'])": 'Array(UInt64)\t[1]',
  "multiMatchAllIndices('aaaa', ['a{2}','a{3,}','a','aaaa'])": 'Array(UInt64)\t[3,1,2,4]',
  "multiMatchAllIndices('ClickHouse', ['e','se','use','ouse','House','kHouse','ckHouse','ickHouse','lickHouse','ClickHouse'])":
    'Array(UInt64)\t[1,2,3,4,5,6,7,8,9,10]',
  "multiMatchAllIndices('abcdefghijklm', ['[a-m]+m','l[m]','m$','m'])": 'Array(UInt64)\t[1,2,4,3]',
  "SELECT multiMatchAllIndices(materialize('abc'), arrayPopBack(materialize(['x'])))": '[]',
}));

test('multiMatchAny', () => checkAnswers({
  "multiMatchAny('abc', ['a','x'])": 'UInt8\t1',
  "multiMatchAny(NULL, ['b'])": 'Nullable(Nothing)\t\\N',
  "multiMatchAny(toNullable('abc'), ['b'])": 'Nullable(UInt8)\t1',
  "multiMatchAny(toLowCardinality('abc'), ['b'])": 'LowCardinality(UInt8)\t1',
  "SELECT multiMatchAny('a', ['a{51}']) SETTINGS reject_expensive_hyperscan_regexps=0": '0',
  "SELECT multiMatchAny(materialize('abc'), materialize(['x','c']))": '1',
}));

test('multiFuzzyMatchAnyIndex', () => checkAnswers({
  "multiFuzzyMatchAnyIndex('abcdefgh', 1, ['xbc','bcx','ef'])": 'UInt64\t1',
}));

test('multiFuzzyMatchAllIndices', () => checkAnswers({
  "multiFuzzyMatchAllIndices('ClickHouse', 2, ['ClickHouse', 'ClckHouse', 'ClickHose', 'House'])": 'Array(UInt64)\t[3,1,4,2]',
  "multiFuzzyMatchAllIndices('ClickHouse', 1, ['ClickHouse', 'ClckHouse', 'ClickHose', 'House'])": 'Array(UInt64)\t[1,4,2,3]',
  "multiFuzzyMatchAllIndices('hello world', 1, ['hexlo','worlt','^world','held$','wrld'])": 'Array(UInt64)\t[1,2,5]',
  "multiFuzzyMatchAllIndices('hello world', 2, ['hexlo','worlt','^world','held$','wrld'])": 'Array(UInt64)\t[1,2,5,4]',
}));

test('multiFuzzyMatchAny', () => checkAnswers({
  "multiFuzzyMatchAny('abc', 1, ['abd'])": 'UInt8\t1',
  "multiFuzzyMatchAny('abc', 0, ['abd'])": 'UInt8\t0',
  "multiFuzzyMatchAny('abc', NULL, ['abd'])": 'Nullable(Nothing)\t\\N',
  "SELECT multiFuzzyMatchAny('abc', toUInt32(1), ['abd'])": '1',
}));

test('extractGroups', () => checkAnswers({
  "extractGroups('ab','(a)(x)?(b)')": "Array(String)\t['a','','b']",
  "extractGroups('zz','(a)(x)?(b)')": 'Array(String)\t[]',
  "extractGroups(toNullable('ab'),'(a)')": "Array(String)\t['a']",
  "extractGroups(toFixedString('ab',3),'(..)(.)')": "Array(String)\t['ab','\\0']",
  "extractGroups('a\\nb','(.+)')": "Array(String)\t['a\\nb']",
  "extractGroups('','(a*)')": "Array(String)\t['']",
}));

test('extractAllGroupsVertical', () => checkAnswers({
  "extractAllGroupsVertical('a1b2','([a-z])(\\\\d)')": "Array(Array(String))\t[['a','1'],['b','2']]",
  "extractAllGroupsVertical('a1b2','([a-z])')": "Array(Array(String))\t[['a'],['b']]",
  "extractAllGroupsVertical('xx','(a)')": 'Array(Array(String))\t[]',
  "extractAllGroupsVertical('abc','()')": "Array(Array(String))\t[[''],[''],['']]",
  "extractAllGroupsVertical('aéb😀cb','(b|x*)')": "Array(Array(String))\t[[''],[''],[''],['b'],[''],[''],[''],[''],[''],['b']]",
  "extractAllGroupsVertical('é1b😀2','(\\\\D)(\\\\d)')": "Array(Array(String))\t[['é','1'],['😀','2']]",
  "extractAllGroupsVertical('foo bar  baz','\\\\b(\\\\w)')": "Array(Array(String))\t[['f'],['b'],['b']]",
  "extractAllGroupsVertical('foo bar  baz','^(\\\\w)')": "Array(Array(String))\t[['f']]",
}));

test('extractAllGroupsHorizontal', () => checkAnswers({
  "extractAllGroupsHorizontal('xx','(a)(b)')": 'Array(Array(String))\t[[],[]]',
  "extractAllGroupsHorizontal('a1b2','([a-z])(\\\\d)?')": "Array(Array(String))\t[['a','b'],['1','2']]",
  "extractAllGroupsHorizontal('abc','(x*)')": "Array(Array(String))\t[['','','']]",
  "extractAllGroupsHorizontal('a1b2',NULL)": 'Nullable(Nothing)\t\\N',
  "extractAllGroupsHorizontal(toNullable('a1b2'),'(a)')": "Array(Array(String))\t[['a']]",
  "extractAllGroupsHorizontal('','(a*)')": 'Array(Array(String))\t[[]]',
}));

test('regexpExtract', () => checkAnswers({
  "SELECT groupArray(regexpExtract(concat('k', toString(number), '=', toString(number * 7)), 'k(\\\\d)=(\\\\d+)', number % 3)) FROM numbers(6)":
    "['k0=0','1','14','k3=21','4','35']",
  "regexpExtract('100-200','(\\\\d+)-(\\\\d+)',2)": 'String\t200',
  "regexpExtract('100-200','\\\\d+',0)": 'String\t100',
  "regexpExtract('100-200','x',0)": 'String\t',
  "regexpExtract('100-200','(\\\\d+)',NULL)": 'Nullable(Nothing)\t\\N',
}));

test('regexpPosition', () => checkAnswers({
  "regexpPosition('hello world','o')": 'UInt64\t5',
  "regexpPosition('hello world','o',6)": 'UInt64\t8',
  "regexpPosition('a\\nb','^b',1,1,0,'m')": 'UInt64\t3',
  "regexpPosition('aaa','',1,2)": 'UInt64\t2',
  "regexpPosition(NULL,'a')": 'Nullable(Nothing)\t\\N',
  "regexpPosition(toNullable('a'),'a')": 'Nullable(UInt64)\t1',
  "regexpPosition(toLowCardinality('a'),'a')": 'LowCardinality(UInt64)\t1',
  "regexpPosition('foo123bar456', '([a-z]+)([0-9]+)', 1, 2, 0, '', 2)": 'UInt64\t10',
}));

test('regexpQuoteMeta', () => checkAnswers({
  "regexpQuoteMeta('a\\0b\\\\c|d(e)f^g$h.i[j]k?l*m+n{o}p:q-r/s,t<u>v=w#x y\\n')":
    'String\ta\\\\\\0b\\\\\\\\c\\\\|d\\\\(e\\\\)f\\\\^g\\\\$h\\\\.i\\\\[j\\\\]k\\\\?l\\\\*m\\\\+n\\\\{o}p\\\\:q\\\\-r/s,t<u>v=w#x y\\n',
  "regexpQuoteMeta('')": 'String\t',
  'regexpQuoteMeta(NULL)': 'Nullable(Nothing)\t\\N',
  "regexpQuoteMeta(toLowCardinality('a.b'))": 'LowCardinality(String)\ta\\\\.b',
}));

test('tokensForLikePattern', () => checkAnswers({
  "tokensForLikePattern('%test1,test2,test3%')": "Array(String)\t['test2']",
  "tokensForLikePattern('%hello%world foo%','ngrams',3)":
    "Array(String)\t['hel','ell','llo','wor','orl','rld','ld ','d f',' fo','foo']",
  "tokensForLikePattern(toFixedString('ab cd ef',10))": "Array(String)\t['ab','cd','ef']",
  'tokensForLikePattern(NULL)': 'Nullable(Nothing)\t\\N',
  "tokensForLikePattern('éàb%cdé','ngrams',2)": "Array(String)\t['éà','àb','cd','dé']",
  "tokensForLikePattern('hello wo\\\\_rld foobar','sparseGrams',3,10)":
    "Array(String)\t['hel','ell','hell','llo','hello','lo ','o w',' wo','o wo','lo wo','rld','ld ','d f',' fo','foo',' foo','oob',' foob','oba','bar','obar']",
  "tokensForLikePattern(materialize('ab cd%'),'splitByNonAlpha')": "Array(String)\t['ab']",
  "tokensForLikePattern('a b:%','asciiCJK')": "Array(String)\t['a','b']",
}));

test('regexp-functions errors', () => checkErrors({
  "like(1, 'a')": ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument of function like'],
  "like('a')":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function like doesn't match: passed 1, should be 2 "],
  "notMatch('a','(')":
    ['CANNOT_COMPILE_REGEXP', 'OptimizedRegularExpression: cannot compile re2: (, error: missing ): (. Look at'],
  "notMatch('a','.\\\\u0061')":
    ['CANNOT_COMPILE_REGEXP', 'OptimizedRegularExpression: cannot compile re2: .\\u0061, error: invalid escape sequence: \\u. Look at'],
  "similarTo('abc','(')":
    ['CANNOT_COMPILE_REGEXP', 'OptimizedRegularExpression: cannot compile re2: ^(?:()$, error: missing ): ^(?:()$. Look at'],
  "similarTo('mabc','%#mabc%','#')":
    ['CANNOT_PARSE_ESCAPE_SEQUENCE', "Invalid escape sequence '#m' in SIMILAR TO pattern '%#mabc%': the escape character must be followed by a SIMILAR TO"],
  "multiMatchAny(toFixedString('abc',4), ['a','x'])":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type FixedString(4) of argument of function multiMatchAny'],
  "multiMatchAny('abc', [])": ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Array(Nothing) of argument of function multiMatchAny'],
  "multiFuzzyMatchAny('abc', -1, ['abd'])":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Int8 of argument of function multiFuzzyMatchAny'],
  "multiFuzzyMatchAny('abc', 256, ['abd'])": ['BAD_ARGUMENTS', "Pattern 'abd' failed with error 'Edit distance is too big.'"],
  "extractGroups('ab',materialize('(a)'))":
    ['ILLEGAL_COLUMN', "A value of illegal type was provided as 2nd argument 'needle' to function 'extractGroups'. Expected: const String or"],
  "extractGroups('ab','(a')":
    ['CANNOT_COMPILE_REGEXP', 'OptimizedRegularExpression: cannot compile re2: (a, error: missing ): (a. Look at'],
  "extractAllGroupsHorizontal('ab','x')": ['BAD_ARGUMENTS', 'There are no groups in regexp: x'],
  "extractAllGroupsHorizontal(1,'(a)')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'haystack' to function 'extractAllGroupsHorizontal'. Expected:"],
  "regexpExtract('100-200','(\\\\d+)-(\\\\d+)',3)":
    ['INDEX_OF_POSITIONAL_ARGUMENT_IS_OUT_OF_RANGE', 'Index value 3 for regexp pattern `(\\d+)-(\\d+)` in function regexpExtract is out-of-range, should be in [0, 3)'],
  "regexpExtract('100-200','(\\\\d+)-(\\\\d+)',-1)":
    ['INDEX_OF_POSITIONAL_ARGUMENT_IS_OUT_OF_RANGE', 'Index value -1 for regexp pattern `(\\d+)-(\\d+)` in function regexpExtract is out-of-range, should be in [0, 3)'],
  "regexpPosition('hello world','o',0)": ['BAD_ARGUMENTS', "Argument 'position' for function regexpPosition must be >= 1, got 0"],
  "regexpPosition('hello world','o',-1)":
    ['BAD_ARGUMENTS', "Argument 'position' for function regexpPosition must be >= 1, got -1"],
  'regexpQuoteMeta(1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of 1 argument of function regexpQuoteMeta. Must be String'],
  "regexpQuoteMeta(toFixedString('a.b',5))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type FixedString(5) of 1 argument of function regexpQuoteMeta. Must be String'],
  "tokensForLikePattern('%a, b, c%','splitByString',[', '])":
    ['BAD_ARGUMENTS', "Tokenizer 'splitByString' does not support LIKE pattern tokenization"],
  "tokensForLikePattern('abc','array')": ['BAD_ARGUMENTS', "Tokenizer 'array' does not support LIKE pattern tokenization"],
}));
