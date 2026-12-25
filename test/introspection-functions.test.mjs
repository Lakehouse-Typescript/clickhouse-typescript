import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

// The expected values come from ClickHouse 26.10.2.103.
test('demangle', () => checkAnswers({
  "SELECT demangle('_ZN2DB9ExceptionE') SETTINGS allow_introspection_functions=1": 'DB::Exception',
  "SELECT demangle('_ZNK2DB13IColumnHelperINS_12ColumnVectorIhEENS_7IColumnEE4sizeEv') SETTINGS allow_introspection_functions=1":
    'DB::IColumnHelper<DB::ColumnVector<unsigned char>, DB::IColumn>::size() const',
  "SELECT demangle('a') SETTINGS allow_introspection_functions=1": 'signed char',
  "SELECT demangle('_ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEC1Ev') SETTINGS allow_introspection_functions=1":
    'std::__1::basic_string<char, std::__1::char_traits<char>, std::__1::allocator<char>>::basic_string()',
  "SELECT demangle('') SETTINGS allow_introspection_functions=1": '',
  'SELECT demangle(NULL) SETTINGS allow_introspection_functions=1': '\\N',
}));

test('addressToLine', () => checkAnswers({
  'SELECT addressToLine(NULL) SETTINGS allow_introspection_functions=1': '\\N',
}));

test('addressToSymbol', () => checkAnswers({
  'SELECT addressToSymbol(1::UInt64) SETTINGS allow_introspection_functions=1': '',
  'SELECT addressToSymbol(toNullable(1::UInt64)), toTypeName(addressToSymbol(toNullable(1::UInt64))) SETTINGS allow_introspection_functions=1':
    '\tNullable(String)',
  'SELECT addressToSymbol(NULL), toTypeName(addressToSymbol(NULL)) SETTINGS allow_introspection_functions=1':
    '\\N\tNullable(Nothing)',
}));

test('introspection-functions errors', () => checkErrors({
  "demangle('a')":
    ['FUNCTION_NOT_ALLOWED', "default: Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0"],
  'SELECT demangle(1) SETTINGS allow_introspection_functions=1':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'symbol' to function 'demangle'. Expected: String, got: UInt8"],
  "SELECT demangle(toFixedString('_ZN2DB9ExceptionE',17)) SETTINGS allow_introspection_functions=1":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'symbol' to function 'demangle'. Expected: String, got:"],
  'addressToLineWithInlines(1)':
    ['FUNCTION_NOT_ALLOWED', "default: Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0"],
  'SELECT addressToLineWithInlines() SETTINGS allow_introspection_functions=1':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function addressToLineWithInlines doesn't match: passed 0, should be 1"],
  'addressToLine(1)':
    ['FUNCTION_NOT_ALLOWED', "default: Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0"],
  'SELECT addressToLine(1) SETTINGS allow_introspection_functions=1':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'The only argument for function addressToLine must be UInt64. Found UInt8 instead'],
  'SELECT addressToSymbol(1) SETTINGS allow_introspection_functions=1':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'address_of_binary_instruction' to function 'addressToSymbol'."],
  'addressToSymbol(1)':
    ['FUNCTION_NOT_ALLOWED', "default: Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0"],
}));
