/** Alternative names that ClickHouse accepts in any letter case, in lower case. */
const CASE_INSENSITIVE_ALIASES: Readonly<Record<string, string>> = {
  anova: 'analysisOfVariance', array_to_string: 'arrayStringConcat', any_value: 'any', any_value_respect_nulls: 'any_respect_nulls',
  approx_top_count: 'approx_top_k', arbitrary: 'any', bool_and: 'min', bool_or: 'max', cardinality: 'length',
  connection_id: 'connectionID', current_query_id: 'currentQueryID', current_schemas: 'currentSchemas',
  current_timezone: 'timezone', current_user: 'currentUser', date: 'toDate', day: 'toDayOfMonth', day_of_month: 'toDayOfMonth',
  dayofmonth: 'toDayOfMonth', dense_rank: 'denseRank', distancecosinetransposed: 'cosineDistanceTransposed',
  distancel2transposed: 'L2DistanceTransposed', first_value: 'any', first_value_respect_nulls: 'any_respect_nulls',
  format_datetime: 'formatDateTimeInJodaSyntax', from_base32: 'base32Decode', from_base64: 'base64Decode',
  from_base64url: 'base64URLDecode', from_days: 'fromDaysSinceYearZero', from_unixtime: 'fromUnixTimestamp',
  from_utc_timestamp: 'fromUTCTimestamp', hour: 'toHour', inet6_aton: 'IPv6StringToNum',
  inet6_ntoa: 'IPv6NumToString', inet_aton: 'IPv4StringToNum', inet_ntoa: 'IPv4NumToString',
  initial_query_id: 'initialQueryID', initial_query_start_time: 'initialQueryStartTime', is_finite: 'isFinite',
  is_infinite: 'isInfinite', is_nan: 'isNaN', last_day: 'toLastDayOfMonth', last_day_of_month: 'toLastDayOfMonth',
  last_value: 'anyLast', last_value_respect_nulls: 'anyLast_respect_nulls', map_keys: 'mapKeys',
  map_values: 'mapValues', microsecond: 'toMicrosecond', millisecond: 'toMillisecond', minute: 'toMinute',
  month: 'toMonth', nanosecond: 'toNanosecond', natural_sort_key: 'naturalSortKey', octet_length: 'length',
  percent_rank: 'percentRank', pg_get_userbyid: 'pgGetUserById', pg_table_is_visible: 'pgTableIsVisible',
  positive_modulo: 'positiveModulo', positive_modulo_or_null: 'positiveModuloOrNull', quarter: 'toQuarter',
  query_id: 'queryID', regexp_extract: 'regexpExtract', regexp_instr: 'regexpPosition', regexp_like: 'match',
  regexp_matches: 'match', regexp_replace: 'replaceRegexpAll', regexp_substr: 'regexpExtract',
  regexpinstr: 'regexpPosition', regravgx: 'regr_avgx', regravgy: 'regr_avgy', regrcount: 'regr_count',
  regrintercept: 'regr_intercept', regrr2: 'regr_r2', regrslope: 'regr_slope', regrsxx: 'regr_sxx',
  regrsxy: 'regr_sxy', regrsyy: 'regr_syy', scalarproducttransposed: 'dotProductTransposed', second: 'toSecond',
  session_user: 'currentUser', substring_index: 'substringIndex', to_base32: 'base32Encode',
  to_base64: 'base64Encode', to_base64url: 'base64URLEncode', to_days: 'toDaysSinceYearZero',
  to_utc_timestamp: 'toUTCTimestamp', unnest: 'arrayJoin', user: 'currentUser', utc_timestamp: 'UTCTimestamp',
  uuid: 'generateUUIDv4', vectordifference: 'tupleMinus', vectorsum: 'tuplePlus', year: 'toYear',
};

/** Alternative names that need the exact spelling. */
const EXACT_ALIASES: Readonly<Record<string, string>> = {
  AIClassify: 'aiClassify', AIEmbed: 'aiEmbed', AIExtract: 'aiExtract', AIFilter: 'aiFilter',
  AIGenerate: 'aiGenerate', AIRedact: 'aiRedact', AISimilarity: 'aiSimilarity', AITranslate: 'aiTranslate',
  anyLastRespectNulls: 'anyLast_respect_nulls', anyRespectNulls: 'any_respect_nulls',
  anyValueRespectNulls: 'any_respect_nulls', authUser: 'authenticatedUser', caseWithExpr: 'caseWithExpression',
  caseWithoutExpr: 'multiIf', caseWithoutExpression: 'multiIf', extractAllGroups: 'extractAllGroupsVertical',
  firstValueRespectNulls: 'any_respect_nulls', fullHostName: 'FQDN', hostname: 'hostName',
  lastValueRespectNulls: 'anyLast_respect_nulls', lttb: 'largestTriangleThreeBuckets',
  MAP_FROM_ARRAYS: 'mapFromArrays', minSampleSizeContinous: 'minSampleSizeContinuous', partitionID: 'partitionId',
  readWkb: 'readWKB', readWkt: 'readWKT', sparkBar: 'sparkbar', splitByAlpha: 'alphaTokens', sqid: 'sqidEncode',
  ST_AsMVT: 'MVTEncode', ST_AsMVTGeom: 'MVTEncodeGeom', ST_LineFromWKB: 'readWKBLineString',
  ST_MLineFromWKB: 'readWKBMultiLineString', ST_MPointFromWKB: 'readWKBMultiPoint',
  ST_MPolyFromWKB: 'readWKBMultiPolygon', ST_PointFromWKB: 'readWKBPoint', ST_PolyFromWKB: 'readWKBPolygon',
  SVG: 'svg', timeSeriesIdToTagsGroup: 'timeSeriesIdToGroup',
  timeSeriesResampleToGridWithStaleness: 'timeSeriesLastToGrid', timeSeriesTagsGroupToTags: 'timeSeriesGroupToTags',
  toStartOfFiveMinute: 'toStartOfFiveMinutes', WKB: 'wkb', WKT: 'wkt', yandexConsistentHash: 'kostikConsistentHash',
};

const insensitive = new Map(Object.entries(CASE_INSENSITIVE_ALIASES));
const exact = new Map(Object.entries(EXACT_ALIASES));

/** The canonical function name for an alias that the engine has no own code for. */
export function functionAliasTarget(name: string): string | undefined {
  return exact.get(name) ?? insensitive.get(name.toLowerCase());
}
