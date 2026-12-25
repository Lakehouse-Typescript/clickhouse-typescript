import type { InsertTableFunction, SelectTableFunction } from './ast.js';

/** Table functions that ClickHouse 26.10 has and this server does not, in lower case where their name ignores case. */
const MISSING_TABLE_FUNCTIONS: ReadonlySet<string> = new Set([
  'arrowFlight', 'arrowflight', 'azureBlobStorage', 'azureBlobStorageCluster', 'bigquery', 'cosn', 'deltaLake',
  'deltaLakeAzure', 'deltaLakeAzureCluster', 'deltaLakeCluster', 'deltaLakeLocal', 'deltaLakeS3', 'deltaLakeS3Cluster',
  'elasticsearch', 'eval', 'executable', 'fileCluster', 'filesystem', 'fuzzJSON', 'fuzzQuery', 'gcs', 'hdfs',
  'hdfsCluster', 'hive', 'hudi', 'hudiCluster', 'iceberg', 'icebergAzure', 'icebergAzureCluster', 'icebergCluster',
  'icebergHDFS', 'icebergHDFSCluster', 'icebergLocal', 'icebergLocalCluster', 'icebergS3', 'icebergS3Cluster', 'jdbc',
  'loop', 'mergeTreeAnalyzeIndexes', 'mergeTreeAnalyzeIndexesUUID', 'mergeTreeCodecBlockCounts', 'mergeTreeIndex',
  'mergeTreeProjection', 'mergeTreeTextIndex', 'mongodb', 'mysql', 'obfuscate', 'odbc', 'oss', 'paimon', 'paimonAzure',
  'paimonAzureCluster', 'paimonCluster', 'paimonHDFS', 'paimonHDFSCluster', 'paimonLocal', 'paimonS3',
  'paimonS3Cluster', 'postgresql', 'prometheusQuery', 'prometheusQueryRange', 'redis', 's3', 's3Cluster', 'sqlite',
  'timeSeriesData', 'timeSeriesMetricFamilies', 'timeSeriesMetrics', 'timeSeriesSamples', 'timeSeriesSelector',
  'timeSeriesTags', 'timeSeriesTimeRanges', 'traceView', 'url', 'urlCluster', 'viewExplain', 'ytsaurus',
]);

export function isMissingTableFunction(name: string): boolean {
  return MISSING_TABLE_FUNCTIONS.has(name);
}

/** Table functions that can also be written to. Only some of these reach other servers or files. */
export function isInsertTableFunction(tableFunction: SelectTableFunction): tableFunction is InsertTableFunction {
  return 'kind' in tableFunction &&
    (tableFunction.kind === 'file' || tableFunction.kind === 'remote' || tableFunction.kind === 'cluster' || tableFunction.kind === 'null');
}
