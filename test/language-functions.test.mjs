import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

// The expected values come from ClickHouse 26.10.2.103.
test('stem', () => checkAnswers({
  "stem('blessing', 'en')": 'String\tbless',
  "stem('Blessing', 'en')": 'String\tBless',
  "stem('', 'en')": 'String\t',
  "stem('blessing', NULL)": 'Nullable(Nothing)\t\\N',
  "stem('blessing', toNullable('en'))": 'Nullable(String)\tbless',
  "stem(toLowCardinality('blessing'), 'en')": 'LowCardinality(String)\tbless',
  "stem(toLowCardinality(toNullable('blessing')), 'en')": 'LowCardinality(Nullable(String))\tbless',
  "stem(['blessing', NULL, 'dogs'], 'en')": "Array(Nullable(String))\t['bless',NULL,'dog']",
  "stem([toFixedString('blessing', 10)], 'en')": "Array(String)\t['bless']",
  "stem('a\\0b', 'en')": 'String\ta\\0b',
  "SELECT stem(arrayJoin(['running', 'dogs', 'flies']), 'en')": 'run | dog | fli',
  "hex(stem('😀ings', 'en'))": 'String\tF09F9880696E67',
  "hex(stem('a😀bings', 'da'))": 'String\t61F09F988062696E67',
  "hex(stem('😀ende', 'da'))": 'String\tF09F9880656E64',
  "hex(stem('a😀ende', 'da'))": 'String\t61F09F9880656E64',
  "hex(stem('ab😀ende', 'da'))": 'String\t6162F09F9880',
  "hex(stem(unhex('80656E6465'), 'da'))": 'String\t80656E64',
  "hex(stem(unhex('6180656E6465'), 'da'))": 'String\t6180656E64',
  "hex(stem(unhex('618080656E6465'), 'da'))": 'String\t618080',
  "hex(stem(unhex('EDA080656E6465'), 'da'))": 'String\tEDA080656E64',
  "hex(stem('running\\0dogs', 'en'))": 'String\t72756E6E696E6700646F67',
  "hex(stem('running\\0', 'en'))": 'String\t72756E6E696E6700',
  "hex(stem('a\\x85b', 'en'))": 'String\t618562',
  "hex(stem('a\\x1cb', 'en'))": 'String\t611C62',
  "hex(stem(toFixedString('blessing\\0\\0x', 12), 'en'))": 'String\t626C657373696E67000078',
  "stem([toNullable(toFixedString('blessings', 10)), NULL], 'en')": "Array(Nullable(String))\t['bless',NULL]",
  "SELECT stem(if(number = 1, NULL, 'dogs'), 'en') FROM numbers(3)": 'dog | \\N | dog',
  "stem('moterys', 'lt')": 'String\tmot',
  "stem('häuser', 'deu')": 'String\thaus',
  "stem('городами', 'rus')": 'String\tгород',
  "stem('μέρες', 'ell')": 'String\tμερ',
  "SELECT stem(s, 'fr') FROM (SELECT arrayJoin(['chevaux', 'l\\'amour', 'finissant']) AS s)": 'cheval | amour | fin',
}));

test('lemmatize', () => checkAnswers({
  "SELECT lemmatize(NULL, 'wolves') settings allow_experimental_nlp_functions = 1": '\\N',
  "SELECT toTypeName(lemmatize('en', NULL)) settings allow_experimental_nlp_functions = 1": 'Nullable(Nothing)',
}));

test('detectCharset', () => checkAnswers({
  'SELECT detectCharset(NULL) settings allow_experimental_nlp_functions = 1': '\\N',
}));

test('naiveBayesNgrams', () => checkAnswers({
  "naiveBayesNgrams('the cat sat', 2, 'token')": "Array(String)\t['the cat','cat sat']",
  "arrayMap(x -> hex(x), naiveBayesNgrams('xy', 2, 'byte', '0x01', '0xFF'))": "Array(String)\t['0178','7879','79FF']",
  "naiveBayesNgrams('The, cat! sat. it\\'s a-b c_d', 1, 'token')": "Array(String)\t['The,','cat!','sat.','it\\'s','a-b','c_d']",
  "naiveBayesNgrams('a\\u00a0b\\u3000c', 1, 'token')": "Array(String)\t['a\\\\u00a0b\\\\u3000c']",
  "naiveBayesNgrams('', 2, 'token', 'a', 'b')": "Array(String)\t['a b']",
  "naiveBayesNgrams('x', 3, 'token', 'a', 'b')": "Array(String)\t['a a x','a x b','x b b']",
  "naiveBayesNgrams('x y z', 3, 'token', 'a')": "Array(String)\t['a a x','a x y','x y z']",
  "naiveBayesNgrams(NULL, 1, 'token')": 'Nullable(Nothing)\t\\N',
  "naiveBayesNgrams(toNullable('a b'), 1, 'token')": "Array(String)\t['a','b']",
  "naiveBayesNgrams('xyz', 2, 'byte', '65', '66')": "Array(String)\t['Ax','xy','yz','zB']",
  "naiveBayesNgrams('xyz', 2, 'codepoint', '233', '8364')": "Array(String)\t['éx','xy','yz','z€']",
  "arrayMap(x -> hex(x), naiveBayesNgrams('a\\xffb\\xe3\\x81', 1, 'codepoint'))": "Array(String)\t['61','FF','62','E381']",
  "arrayMap(x -> hex(x), naiveBayesNgrams('\\xed\\xa0\\x80a\\xc0\\x80', 1, 'codepoint'))":
    "Array(String)\t['EDA080','61','C080']",
  "SELECT naiveBayesNgrams(arrayJoin(['a b c', 'd e', '']), 2, 'token')": "['a b','b c'] | ['d e'] | []",
}));

test('language-functions errors', () => checkErrors({
  "SELECT groupArray(stem('en', x)) FROM (SELECT arrayJoin(['blessing', 'Running', 'generously', 'skis', 'ponies']) AS x)":
    ['ILLEGAL_COLUMN', "A value of illegal type was provided as 2nd argument 'language' to function 'stem'. Expected: const String, got: String"],
  "stem('two words', 'en')":
    ['BAD_ARGUMENTS', "Function stem requires each input to be a single word without whitespace, but got: 'two words'"],
  "stem('blessing', '')": ['ILLEGAL_TYPE_OF_ARGUMENT', "Language '' is not supported for function stem"],
  "stem('blessing', 'xx')": ['ILLEGAL_TYPE_OF_ARGUMENT', "Language 'xx' is not supported for function stem"],
  "stem(toFixedString('blessing', 10), toFixedString('en', 3))":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'language' to function 'stem'. Expected: const String, got:"],
  "lemmatize('en', 'wolves')":
    ['SUPPORT_IS_DISABLED', "Natural language processing function 'lemmatize' is experimental. Set `allow_experimental_nlp_functions` setting to"],
  "SELECT toTypeName(lemmatize('en', 'a')) settings allow_experimental_nlp_functions = 1":
    ['INVALID_CONFIG_PARAMETER', "Lemmatizer with the name 'en' was not found in the configuration"],
  "synonyms('en', 'wolves')":
    ['SUPPORT_IS_DISABLED', "Natural language processing function 'synonyms' is experimental. Set `allow_experimental_nlp_functions` setting to"],
  "SELECT synonyms('en', NULL) settings allow_experimental_nlp_functions = 1":
    ['INVALID_CONFIG_PARAMETER', "No synonims extensions specified in server config on prefix 'synonyms_extensions'"],
  "detectCharset('abc')":
    ['SUPPORT_IS_DISABLED', "Natural language processing function 'detectCharset' is experimental. Set `allow_experimental_nlp_functions` setting to"],
  'SELECT detectCharset() settings allow_experimental_nlp_functions = 1':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function detectCharset doesn't match: passed 0, should be 1"],
  "detectLanguageMixed('abc')":
    ['SUPPORT_IS_DISABLED', "Natural language processing function 'detectLanguageMixed' is experimental. Set `allow_experimental_nlp_functions`"],
  'SELECT detectLanguageMixed(1) settings allow_experimental_nlp_functions = 1':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument of function detectLanguageMixed. Must be String'],
  "detectLanguageUnknown('abc')":
    ['SUPPORT_IS_DISABLED', "Natural language processing function 'detectLanguageUnknown' is experimental. Set `allow_experimental_nlp_functions`"],
  'SELECT detectLanguageUnknown(1) settings allow_experimental_nlp_functions = 1':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of argument of function detectLanguageUnknown. Must be String'],
  "detectLanguage('abc')":
    ['SUPPORT_IS_DISABLED', "Natural language processing function 'detectLanguage' is experimental. Set `allow_experimental_nlp_functions` setting"],
  "SELECT detectLanguage(['a']) settings allow_experimental_nlp_functions = 1":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Array(String) of argument of function detectLanguage. Must be String'],
  "naiveBayesClassifierWithAllProbs('x')":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function naiveBayesClassifierWithAllProbs doesn't match: passed 1, should be 2"],
  "naiveBayesClassifierWithProb('x', 1)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'input_text' to function 'naiveBayesClassifierWithProb'. Expected:"],
  "naiveBayesClassifier('a')":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function naiveBayesClassifier doesn't match: passed 1, should be 2"],
  "naiveBayesClassifier(1, 'b')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'dictionary_name' to function 'naiveBayesClassifier'. Expected:"],
  "naiveBayesNgrams('x', 0, 'token')": ['BAD_ARGUMENTS', 'Function naiveBayesNgrams: n must be in range [1, 1024], got 0'],
  "naiveBayesNgrams('x', 1025, 'token')": ['BAD_ARGUMENTS', 'Function naiveBayesNgrams: n must be in range [1, 1024], got 1025'],
  "naiveBayesNgrams('x', -1, 'token')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'n' to function 'naiveBayesNgrams'. Expected: const UInt, got: Int8"],
  "naiveBayesNgrams('x', 1.5, 'token')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'n' to function 'naiveBayesNgrams'. Expected: const UInt, got:"],
  "naiveBayesNgrams('a b', 1, 'token', 'a', 1)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 5th argument 'end_token' to function 'naiveBayesNgrams'. Expected: const"],
  "naiveBayesNgrams('xyz', 2, 'byte', '0x4g')":
    ['BAD_ARGUMENTS', "NaiveBayes: start_token for 'byte' mode must be an integer between 0 and 255 (decimal or 0x hex), got '0x4g'"],
}));
