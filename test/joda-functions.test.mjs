import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

test('Joda patterns format dates and times', () => checkAnswers({
  "formatDateTimeInJodaSyntax(toDateTime('2010-01-04 02:04:06', 'UTC'), 'yyyy-MM-dd HH:mm:ss')": 'String\t2010-01-04 02:04:06',
  "formatDateTimeInJodaSyntax(toDateTime('2010-01-04 02:04:06', 'UTC'), 'y|yy|yyy|yyyy|yyyyy|yyyyyy')":
    'String\t2010|10|2010|2010|02010|002010',
  "formatDateTimeInJodaSyntax(toDateTime('2010-01-04 02:04:06', 'UTC'), 'G|C|CC|CCC|Y|YY|x|xx|w|ww|www|e|ee')":
    'String\tAD|20|20|020|2010|10|2010|2010|1|01|001|1|01',
  "formatDateTimeInJodaSyntax(toDateTime('2010-01-04 02:04:06', 'UTC'), 'E|EE|EEE|EEEE|M|MM|MMM|MMMM|D|DDDD|d|ddd')":
    'String\tMon|Mon|Mon|Monday|1|01|Jan|January|4|0004|4|004',
  "formatDateTimeInJodaSyntax(toDateTime('2010-01-04 14:04:06', 'UTC'), 'a K KK KKK h hh hhh H HH HHH k kk kkk')":
    'String\tPM 2 02 002 2 02 002 14 14 014 14 14 014',
  "formatDateTimeInJodaSyntax(toDateTime('2010-01-04 02:04:06', 'UTC'), 'm|mm|mmm|s|ss|sss')": 'String\t4|04|004|6|06|006',
  "formatDateTimeInJodaSyntax(toDateTime64('2010-01-04 02:04:06.789', 3, 'UTC'), 'S|SS|SSS|SSSS|SSSSSS')":
    'String\t7|78|789|7890|789000',
  "formatDateTimeInJodaSyntax(toDate('2010-01-04'), 'yyyy-MM-dd HH:mm:ss SSS a')": 'String\t2010-01-04 00:00:00 000 AM',
  "formatDateTimeInJodaSyntax(toDate32('1910-01-04'), 'yyyy-MM-dd EEEE')": 'String\t1910-01-04 Tuesday',
  "formatDateTimeInJodaSyntax(toDateTime('2010-01-04 02:04:06', 'UTC'), 'yyyy年MM月')": 'String\t2010年01月',
  "formatDateTimeInJodaSyntax(toDate('2010-01-04'), '\\'year\\' yyyy \\'\\'MM\\'\\' \\'it\\'\\'s\\'')":
    "String\tyear 2010 \\'01\\' it\\'s",
  "formatDateTimeInJodaSyntax(toDate('2010-01-04'), '')": 'String\t',
  "formatDateTimeInJodaSyntax(toDate('2010-01-04'), NULL)": 'Nullable(Nothing)\t\\N',
  "formatDateTimeInJodaSyntax(toNullable(toDate('2010-01-04')), 'yyyy')": 'Nullable(String)\t2010',
  "SELECT formatDateTimeInJodaSyntax(toDate('2010-01-04') + number, 'EEE d') FROM numbers(3)": 'Mon 4 | Tue 5 | Wed 6',
}));

test('Joda formatting errors', () => checkErrors({
  'formatDateTimeInJodaSyntax()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function formatDateTimeInJodaSyntax doesn't match: passed 0, should be 2 or 3"],
  "formatDateTimeInJodaSyntax('2010-01-04', 'yyyy')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of first argument of function formatDateTimeInJodaSyntax. Should be a date or a date with'],
  "formatDateTimeInJodaSyntax(toDate('2010-01-04'), 5)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of second argument of function formatDateTimeInJodaSyntax. Must be String'],
  "formatDateTimeInJodaSyntax(toDate('2010-01-04'), 'y', 5)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of third argument of function formatDateTimeInJodaSyntax. Must be String'],
  "formatDateTimeInJodaSyntax(toDate('2010-01-04'), 'y', 'Bad')":
    ['BAD_ARGUMENTS', 'Time zone Bad is not supported. Use a name from `system.time_zones`, or a fixed UTC offset spelled'],
  "formatDateTimeInJodaSyntax(toDate('2010-01-04'), 'A')": ['NOT_IMPLEMENTED', 'format is not supported for A'],
  "formatDateTimeInJodaSyntax(toDate('2010-01-04'), '\\'open')": ['BAD_ARGUMENTS', 'No closing single quote for literal'],
  "formatDateTimeInJodaSyntax(toDateTime('2010-07-04 02:04:06', 'America/New_York'), 'z zzzz')":
    ['NOT_IMPLEMENTED', 'Short name time zone is not yet supported'],
  "formatDateTimeInJodaSyntax(toDateTime('2010-07-04 02:04:06', 'UTC'), 'yyyy HH z', 'Asia/Tokyo')":
    ['NOT_IMPLEMENTED', 'Short name time zone is not yet supported'],
  "SELECT formatDateTimeInJodaSyntax(toDate('2010-01-04'), arrayJoin(['yyyy', 'MMM', 'dd']))":
    ['ILLEGAL_COLUMN', 'Argument at index 1 for function formatDateTimeInJodaSyntax must be constant'],
}));

test('Joda patterns parse dates and times', () => checkAnswers({
  "parseDateTimeInJodaSyntax('2025-01-04 23:00:00', 'yyyy-MM-dd HH:mm:ss', 'UTC')": "DateTime(\\'UTC\\')\t2025-01-04 23:00:00",
  "parseDateTimeInJodaSyntax('2025年1月', 'yyyy年M月', 'UTC')": "DateTime(\\'UTC\\')\t2025-01-01 00:00:00",
  "parseDateTimeInJodaSyntax('70-01-04', 'yy-MM-dd', 'UTC')": "DateTime(\\'UTC\\')\t1970-01-04 00:00:00",
  "parseDateTimeInJodaSyntax('11 PM', 'K a', 'UTC')": "DateTime(\\'UTC\\')\t1970-01-01 23:00:00",
  "parseDateTimeInJodaSyntax('12 AM', 'h a', 'UTC')": "DateTime(\\'UTC\\')\t1970-01-01 00:00:00",
  "parseDateTimeInJodaSyntax('24', 'k', 'UTC')": "DateTime(\\'UTC\\')\t1970-01-01 00:00:00",
  "parseDateTimeInJodaSyntax('March 5 2024', 'MMMM d yyyy', 'UTC')": "DateTime(\\'UTC\\')\t2024-03-05 00:00:00",
  "parseDateTimeInJodaSyntax('Mon Mar 2024', 'EEE MMM yyyy', 'UTC')": "DateTime(\\'UTC\\')\t2024-03-01 00:00:00",
  "parseDateTimeInJodaSyntax(toNullable('2025-01-04'), 'yyyy-MM-dd', 'UTC')":
    "Nullable(DateTime(\\'UTC\\'))\t2025-01-04 00:00:00",
  "parseDateTimeInJodaSyntax(NULL, 'yyyy-MM-dd', 'UTC')": 'Nullable(Nothing)\t\\N',
  "parseDateTimeInJodaSyntaxOrNull('2025-13-04', 'yyyy-MM-dd', 'UTC')": "Nullable(DateTime(\\'UTC\\'))\t\\N",
  "parseDateTimeInJodaSyntaxOrNull('2025-12-04', 'yyyy-MM-dd', 'UTC')": "Nullable(DateTime(\\'UTC\\'))\t2025-12-04 00:00:00",
  "parseDateTimeInJodaSyntaxOrZero('2025-13-04', 'yyyy-MM-dd', 'UTC')": "DateTime(\\'UTC\\')\t1970-01-01 00:00:00",
  "parseDateTimeInJodaSyntaxOrZero('2025-12-04', 'yyyy-MM-dd', 'UTC')": "DateTime(\\'UTC\\')\t2025-12-04 00:00:00",
  "parseDateTime64InJodaSyntax('2262-04-11 23:47:16.999999', 'yyyy-MM-dd HH:mm:ss.SSSSSS', 'UTC')":
    "DateTime64(6, \\'UTC\\')\t2262-04-11 23:47:16.999999",
  "parseDateTime64InJodaSyntax('1900-01-01 00:00:00.5', 'yyyy-MM-dd HH:mm:ss.S', 'UTC')":
    "DateTime64(1, \\'UTC\\')\t1900-01-01 00:00:00.5",
  "parseDateTime64InJodaSyntax('2025-01-04', 'yyyy-MM-dd', 'UTC')": "DateTime64(0, \\'UTC\\')\t2025-01-04 00:00:00",
  "parseDateTime64InJodaSyntaxOrNull('2025 4 31', 'yyyy M d', 'UTC')": "Nullable(DateTime64(0, \\'UTC\\'))\t\\N",
  "parseDateTime64InJodaSyntaxOrZero('2025 4 31', 'yyyy M d', 'UTC')": "DateTime64(0, \\'UTC\\')\t1970-01-01 00:00:00",
  "SELECT parseDateTimeInJodaSyntax(toString(number + 4), 'd', 'UTC') FROM numbers(3)":
    '2000-01-04 00:00:00 | 2000-01-05 00:00:00 | 2000-01-06 00:00:00',
  "SELECT parseDateTimeInJodaSyntaxOrNull(arrayJoin(['1 2020', '13 2020', '12 2020x']), 'M yyyy', 'UTC')":
    '2020-01-01 00:00:00 | \\N | \\N',
}));

test('Joda parsing errors', () => checkErrors({
  'parseDateTimeInJodaSyntax()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "An incorrect number of arguments was specified for function 'parseDateTimeInJodaSyntax'. Expected 1 mandatory"],
  "parseDateTimeInJodaSyntax(5, 'yyyy')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'time' to function 'parseDateTimeInJodaSyntax'."],
  "parseDateTimeInJodaSyntax('2025', 5)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'format' to function 'parseDateTimeInJodaSyntax'."],
  "parseDateTimeInJodaSyntax('2025', materialize('yyyy'))":
    ['ILLEGAL_COLUMN', "A value of illegal type was provided as 2nd argument 'format' to function 'parseDateTimeInJodaSyntax'."],
  "parseDateTimeInJodaSyntax('Ja', 'MMM', 'UTC')":
    ['CANNOT_PARSE_DATETIME', 'Unable to parse fragment MMM from Ja because jodaMonthOfYearText requires size >= 3'],
  "parseDateTimeInJodaSyntax('60', 's', 'UTC')": ['CANNOT_PARSE_DATETIME', 'Value 60 for second must be in the range [0, 59]'],
  "parseDateTimeInJodaSyntax('1969', 'y', 'UTC')":
    ['CANNOT_PARSE_DATETIME', 'Value 1 for year must be in the range [1970, 2106]'],
  "parseDateTimeInJodaSyntax('2025x', 'yyyy', 'UTC')": ['CANNOT_PARSE_DATETIME', 'Invalid format input 2025x is malformed at x'],
  "parseDateTimeInJodaSyntax('2025 2 30', 'yyyy M d', 'UTC')":
    ['CANNOT_PARSE_DATETIME', 'Invalid date, out of range (year: 2025 month: 2 day_of_month: 30)'],
  "parseDateTimeInJodaSyntax('2025', 'yyyy', 'Bad')":
    ['BAD_ARGUMENTS', 'Time zone Bad is not supported. Use a name from `system.time_zones`, or a fixed UTC offset spelled'],
  "parseDateTime64InJodaSyntax('-05x30', 'Z', 'UTC')":
    ['CANNOT_PARSE_DATETIME', 'Unable to parse fragment Z from x30 because read number failed'],
  "parseDateTime64InJodaSyntax('x', 'SSS', 'UTC')":
    ['CANNOT_PARSE_DATETIME', 'Unable to parse fragment SSS from x because read number failed'],
  "parseDateTime64InJodaSyntaxOrNull('2025', 5)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'format' to function"],
  "parseDateTimeInJodaSyntax('2025-01-04 10:00:00 +09:00', 'yyyy-MM-dd HH:mm:ss ZZ', 'UTC')":
    ['CANNOT_PARSE_DATETIME', 'Unable to parse fragment ZZ from :00 because read number failed'],
  "parseDateTimeInJodaSyntax('2024 366', 'y D', 'UTC')":
    ['CANNOT_PARSE_DATETIME', 'Value 2 for year must be in the range [1970, 2106]'],
  "parseDateTimeInJodaSyntax('2025 5', 'x w', 'UTC')":
    ['CANNOT_PARSE_DATETIME', 'Value 2 for year must be in the range [1970, 2106]'],
  "parseDateTimeInJodaSyntax('005', 's', 'UTC')": ['CANNOT_PARSE_DATETIME', 'Invalid format input 005 is malformed at 5'],
  "parseDateTimeInJodaSyntax('10 America/New_York 5', 'H z d', 'UTC')":
    ['BAD_ARGUMENTS', 'Time zone America/New_York 5 is not supported. Use a name from `system.time_zones`, or a fixed UTC offset'],
}));
