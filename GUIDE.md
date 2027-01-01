# ClickHouse SQL, storage and server guide

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

[Query settings](#query-settings) · [MergeTree](#standalone-mergetree-tables) · [Local files](#local-file-tables) · [Development](#development)

<details>
<summary>Contents</summary>

- [Overview](#overview)
- [Quick start](README.md#quick-start)
- [Development](#development)
- [First SQL surface](#first-sql-surface)
  - [Dictionaries](#dictionaries)
  - [SQL functions](#sql-functions)
  - [Null tables](#null-tables)
  - [Alias tables](#alias-tables)
  - [Set tables](#set-tables)
  - [Join tables](#join-tables)
  - [Variant values](#variant-values)
  - [Query settings](#query-settings)
  - [Large queries](#large-queries)
  - [Query parameters](#query-parameters)
  - [System catalog](#system-catalog)
  - [Distributed tables](#distributed-tables)
  - [Remote table functions](#remote-table-functions)
  - [Replicated tables](#replicated-tables)
  - [Background operations](#background-operations)
  - [Standalone MergeTree tables](#standalone-mergetree-tables)
  - [Repeated inserts](#repeated-inserts)
  - [Address and identity types](#address-and-identity-types)
  - [Strings and fixed-width byte strings](#strings-and-fixed-width-byte-strings)
  - [Enum types](#enum-types)
  - [Table TTL](#table-ttl)
  - [Views](#views)
  - [Incremental materialized views](#incremental-materialized-views)
  - [Random tables](#random-tables)
- [Local file tables](#local-file-tables)
- [Inline format tables](#inline-format-tables)
- [Merging tables](#merging-tables)
- [Input tables](#input-tables)
- [Users and access control](#users-and-access-control)
- [Storage direction](#storage-direction)
- [Third-party code](#third-party-code)

</details>

## Overview

The server combines a local MergeTree-backed database with SQL query execution,
HTTP and Native TCP interfaces, and persisted user and role access control.
Development continues across the SQL surface, data types, codecs, indexes,
merges, formats, and distributed operation.

Simple unfiltered `count()` queries use visible part metadata, including delete
masks. Set `optimize_trivial_count_query=0` to read the table instead.

Use `EXPLAIN PLAN` to inspect query stages and `EXPLAIN PIPELINE` to inspect
their processors. Plan options include `header=1`, `indexes=1`, and `json=1`.
Pipeline output also supports `header=1` and `graph=1`.
`EXPLAIN AST` displays the parsed syntax tree. Use `graph=1` for Graphviz
output or `optimize=1` to inspect the analyzed query tree.
`EXPLAIN SYNTAX` displays the canonical SQL form. Use `oneline=1` for a
single line, `single_record=0` for one row per line, or
`run_query_tree_passes=1` to include query-tree analysis.
Analyzed syntax evaluates scalar subqueries to check their cardinality.
`EXPLAIN ESTIMATE` reports the active parts, rows, and marks selected by the
table's indexes. The row estimate includes complete selected granules and
comes before `LIMIT`. For example, a lookup can estimate one four-row granule
while `SELECT * FROM events WHERE id = 42 LIMIT 0` reads zero rows.

```sql
EXPLAIN PLAN indexes=1 SELECT count() FROM events WHERE id > 100;
EXPLAIN PLAN json=1 SELECT number FROM numbers(10) ORDER BY number;
EXPLAIN PIPELINE SELECT number FROM numbers(10) WHERE number > 2;
EXPLAIN ESTIMATE SELECT * FROM events WHERE id > 100;
EXPLAIN AST graph=1 SELECT number + 1 FROM numbers(3);
EXPLAIN AST optimize=1 SELECT 1 AS x, x + 1 AS y;
EXPLAIN SYNTAX run_query_tree_passes=1 SELECT number + 1 FROM numbers(3);
```

## Choose a budget for each operation

- `await keeper.connect(2000)` gives the ZooKeeper connection two seconds.
  A call with the default argument uses `connectTimeoutMs` (30,000 ms by default).
- `SELECT number FROM numbers(10000) LIMIT 100 SETTINGS max_execution_time = 5`
  requests 100 rows and sets a five-second SQL execution budget.
- `max_result_rows` and `max_result_bytes` guard the result. The default
  overflow mode raises `TOO_MANY_ROWS_OR_BYTES`. With `result_overflow_mode = 'break'`
  the result can include the remainder of the last block. Use `LIMIT` for an
  exact upper bound on rows.

## Handle an execution result

Switch on `result.kind`. A `command` reports write or update counts when available. A `rows` result holds all rows, including a small query that fits in one buffer. A `streamed` result reports `rowsStreamed` rows already delivered to your `resultStream` and keeps the final batch in `rows`. Process that final batch once. Its size can be zero.

## Resource cleanup

Use `await using` with `MergeTreeStore` to call `close()` on scope exit. Use `using`
with `ZooKeeperClient` to call `close()` on scope exit.

Keep a shared store alive for the lifetime of the server. When you own both, declare the
store first so the server can drain before storage closes.

## Narrow caught errors

Import `isClickHouseError` from `clickhouse-typescript/errors`.
`isClickHouseError(error, 60)` narrows `error.code` to `60`. Pass several
values to match any of them, or just `error` to match the class.

## Development

Requires Node.js 22.15 or later.

```sh
npm install
npm run build
npm start
```

Run the regression suite with `npm test`. To include comparisons with a local
ClickHouse binary, set `CLICKHOUSE_REFERENCE_BINARY` to its absolute path when
running the suite. The reference cases were checked with ClickHouse 26.10.2.103.

Unicode normalization data can be regenerated from
[Unicode 17](https://www.unicode.org/Public/17.0.0/ucd/) and
[Unicode 16](https://www.unicode.org/Public/16.0.0/ucd/) data files. The scripts
verify their checksums before writing the generated tables.

```sh
node scripts/generate-unicode-casefold.mjs DerivedNormalizationProps-17.txt
node scripts/generate-unicode-normalization.mjs UnicodeData-17.txt DerivedNormalizationProps-17.txt UnicodeData-16.txt
node scripts/generate-unicode-folding.mjs CaseFolding-17.txt UnicodeData-17.txt
```

UTF-8 substring search uses the reference version's simple case mappings.
The tables can be regenerated from
[ClickHouse's PCRE Unicode data](https://github.com/ClickHouse/ClickHouse/blob/v26.10.2.103-stable/base/poco/Foundation/src/pcre_ucd.c).

```sh
node scripts/generate-clickhouse-simple-case.mjs pcre_ucd.c
```

The HTTP endpoint listens on `http://127.0.0.1:8123`, and the Native TCP
interface listens on `127.0.0.1:9000`. Set `CLICKHOUSE_HTTP_HOST`,
`CLICKHOUSE_HTTP_PORT`, `CLICKHOUSE_TCP_HOST`, `CLICKHOUSE_TCP_PORT`, or
`CLICKHOUSE_DATA_DIR` to change the addresses or local data directory. Each data
directory supports one active server. The `status` file identifies its process.
The server ignores stale entries after the process exits. The file
`uuid` keeps the identity of the server that `serverUUID()` returns. Set
`CLICKHOUSE_OLD_PARTS_LIFETIME_SECONDS` to configure how many seconds inactive
MergeTree parts are retained; it defaults to `480`. Both
interfaces share the SQL engine and MergeTree storage. Native TCP supports
revision-aware ClickHouse client handshakes, repeated queries, `Ping` and
`Progress` packets, table status requests, Native result blocks, block-based inserts, and per-query
external tables sent as Native data blocks.
Set `CLICKHOUSE_CONFIG` to a ClickHouse XML configuration file or a directory
of XML configuration fragments to load remote shard definitions, Keeper
endpoints, and replication macros.

Set `CLICKHOUSE_JAPANESE_DICTIONARY_PATH` to a compiled MeCab dictionary directory
to enable Japanese tokenization. The directory contains `sys.dic`, `unk.dic`,
`char.bin`, and `matrix.bin`. Applications can set `japaneseDictionaryPath` in
`MergeTreeStore` options.

When shutting down an embedded engine, finish any open `scanBlocks()` iterators
or call their `return()` method. Then run `await engine.closeReplication()` and
`await store.close()`. The store waits for active scans, pending part removals,
merges and other background work to finish before releasing the directory.

### Measure partition pruning

Compare returned IDs with the rows read by the engine. In the fixture, a
January partition filter reads four rows. Adding a value filter returns two
of those rows while the scan still reads four.

```sh
npm run build
node --test test/mergetree-partition-pruning.test.mjs
```

## First SQL surface

The current server supports databases, `Memory`, `Null`, `Alias`, `Merge`, `GenerateRandom`, `Join`, `Set`, `MergeTree`, `ReplicatedMergeTree`,
`ReplacingMergeTree`, `SummingMergeTree`, `AggregatingMergeTree`,
`CollapsingMergeTree`, `VersionedCollapsingMergeTree`, and `CoalescingMergeTree` tables.
SQL supports `SET` for `join_use_nulls`, `input_format_values_interpret_expressions`,
`any_join_distinct_right_table_keys`, `join_any_take_last_row`,
`join_default_strictness`, `session_timezone`, `truncate_removes_parts_immediately`, and
`insert_deduplication_token`.
The `_mt` table functions share the sequential iterator used by their
counterparts. Their row values and argument forms follow the same rules.

Insert settings can precede `VALUES`, `FORMAT`, or `SELECT`, as in
`INSERT INTO events SETTINGS input_format_values_interpret_expressions = 1 VALUES (1 + 1)`.
The `Values` input format also accepts data sent in the HTTP request body.
`TRUNCATE TABLE` supports `IF EXISTS`, `ON CLUSTER`, and `SYNC` for `Memory` and
MergeTree-family tables. `SHOW CREATE TABLE` returns stored table, view, and
materialized view definitions in its `statement` column.
`RENAME TABLE` supports comma-separated pairs, cross-database moves, and
`ON CLUSTER` for stored tables, views, and materialized views. Local table moves
preserve their data and update table metadata; owned materialized views move
their target table with the view. Multi-pair renames apply in statement order.
`DROP DATABASE` supports `IF EXISTS`, `ON CLUSTER`, and `SYNC`, removing the
database's stored tables and views along with their in-memory and replication
state.
`DROP TABLE` supports comma-separated targets, `IF EXISTS`, `IF EMPTY`,
`ON CLUSTER`, and `SYNC`; stored views and materialized views are removed through
their corresponding storage cleanup paths.
`CREATE DATABASE`, `CREATE TABLE`, `CREATE VIEW`, and `CREATE MATERIALIZED VIEW`
support `ON CLUSTER`, as does `DROP VIEW`. View queries retain the initiating
database's source references. View columns retain their declared or inferred types.
Distributed DDL runs on the configured cluster members. The initiating server participates when it is
listed in the cluster. Unqualified table names use the active database.
Cluster DDL returns each host's status and the number of remaining hosts.
`distributed_ddl_output_mode` controls the response, and
`distributed_ddl_task_timeout` controls how long the caller waits.
With Keeper configured, cluster DDL is stored in the ClickHouse distributed DDL
queue. Each host processes its entries after reconnecting, and
`system.distributed_ddl_queue` reports their status. The
`distributed_ddl` configuration accepts `path`, `replicas_path`, `host_name`,
`task_max_lifetime`, `max_tasks_in_queue`, and `cleanup_delay_period`.
When Keeper is omitted, the server dispatches DDL directly to the configured hosts.
`CREATE TABLE ... ENGINE = ... AS SELECT` creates a table with declared or
inferred columns and inserts the SELECT result into it.
`CREATE TEMPORARY TABLE` creates a session-scoped table with the `Memory` engine
by default. Temporary tables shadow persistent tables for unqualified references
and are removed when the HTTP session expires or the Native TCP connection closes.
HTTP requests share temporary tables when they use the same `session_id`.
When embedding the servers, await `closeHttpServer` and `closeNativeTcpServer`
before closing the store. Both wait for active session cleanup to finish.

### Dictionaries

Local ClickHouse tables and queries can supply dictionary snapshots. Define a
key and attributes, then use `dictGet` or `dictHas` for lookups.

```sql
CREATE TABLE regions (id UInt64, name String) ENGINE = Memory;
INSERT INTO regions VALUES (1, 'Europe'), (2, 'America');
CREATE DICTIONARY region_names (id UInt64, name String DEFAULT 'Unknown')
PRIMARY KEY id
SOURCE(CLICKHOUSE(TABLE 'regions' DB currentDatabase()))
LAYOUT(HASHED())
LIFETIME(0);
SELECT dictGet('region_names', 'name', 1);
SELECT dictGetOrNull('region_names', 'name', 3);
SYSTEM RELOAD DICTIONARY region_names;
```

The `HASHED`, `HASHED_ARRAY`, `FLAT`, and complex-key hashed layouts
support local sources. Use `SOURCE(CLICKHOUSE(QUERY 'SELECT ...'))` for a
query source. A zero lifetime keeps the snapshot until it is reloaded.
Dictionary lookups use `dictGet` privileges and source reads use the
dictionary creator's permissions. `system.dictionaries` reports loading
status and lookup statistics.

Use `dictGetKeys('region_names', 'name', 'Europe')` to find keys by an
attribute value. The per-query cache is controlled by
`max_reverse_dictionary_lookup_cache_size_bytes`.

Mark a `UInt64` parent attribute as `HIERARCHICAL` to explore a tree with
`dictGetHierarchy`, `dictGetRoot`, `dictIsIn`, `dictGetChildren`, and
`dictGetDescendants`. The descendant functions can return a specific level
of the tree.

Use `RANGE_HASHED` or `COMPLEX_KEY_RANGE_HASHED` with
`RANGE(MIN start MAX end)` to look up values within inclusive intervals.
Pass the lookup point after the key. The `RANGE_LOOKUP_STRATEGY` setting
selects the smallest or largest matching interval when ranges overlap.

### SQL functions

Create reusable expressions with SQL lambdas. Functions can call other SQL
functions and can be used in queries, views, and column defaults.

```sql
CREATE FUNCTION addTax AS price -> price * 1.2;
SELECT addTax(100);
CREATE OR REPLACE FUNCTION addTax AS price -> price * 1.1;
SELECT name, create_query FROM system.functions WHERE origin = 'SQLUserDefined';
DROP FUNCTION addTax;
```

Function names are case-sensitive. `CREATE FUNCTION IF NOT EXISTS` and
`DROP FUNCTION IF EXISTS` support repeatable setup scripts. Use `CREATE FUNCTION`
and `DROP FUNCTION` privileges to manage definitions.

Numeric conversions support `OrNull`, `OrZero`, and `OrDefault` variants for
integer, floating-point, and decimal types. `OrNull` returns NULL for an invalid
string, `OrZero` returns zero, and `OrDefault` accepts an optional value of the
target type. Decimal variants take the scale as their second argument.

```sql
SELECT toInt32OrNull('42'), toUInt8OrZero('invalid');
SELECT toInt8OrDefault('invalid', toInt8(7));
SELECT toDecimal64OrDefault('12.34', 2, toDecimal64(0, 2));
SELECT accurateCast(toInt16(127), 'Int8');
SELECT accurateCastOrNull(toFloat64(1.5), 'Int8');
SELECT accurateCastOrDefault('invalid', 'UInt8', toUInt8(7));
SELECT toDateOrNull('2024-02-29');
SELECT toDate32OrDefault('invalid', toDate32('2000-01-01'));
SELECT toDateTime64OrNull(1700000000, 3, 'UTC');
SELECT toUUIDOrDefault('invalid', toUUID('550e8400-e29b-41d4-a716-446655440000'));
```

The accurate cast functions check numeric range and precision. They can also
convert nested values, with `OrNull` and `OrDefault` providing a result when
a value falls outside the exact conversion range.

`positiveModulo` and `pmod` return a nonnegative integer or decimal remainder.
Their `OrNull` variants return NULL for invalid division. `moduloOrZero`
returns zero for invalid integer division and NaN for a floating-point zero
divisor. `moduloLegacy` preserves the historical mixed-integer behavior. Use
`divideDecimal` and `multiplyDecimal` for a chosen result scale, and
`isNotDistinctFrom`, `isDistinctFrom`, or `IS [NOT] DISTINCT FROM` for null-safe
comparisons. SQL also supports `IS [NOT] TRUE`, `IS [NOT] FALSE`, and
`IS [NOT] UNKNOWN`.

```sql
SELECT positiveModulo(-7, 3), pmodOrNull(1, 0);
SELECT moduloOrNull(-7, 0), moduloOrZero(-7, 0), moduloLegacy(toInt32(-1), toUInt32(10));
SELECT divideDecimal(toDecimal32('1.23', 2), toDecimal32('2.5', 1));
SELECT isNotDistinctFrom(NULL, NULL);
SELECT NULL IS NOT DISTINCT FROM NULL;
```

### Null tables

Use `Null` as an insert target for a materialized view that keeps transformed rows.

```sql
CREATE TABLE incoming (id UInt64, value String) ENGINE = Null;
CREATE TABLE saved (id UInt64, value String) ENGINE = Memory;
CREATE MATERIALIZED VIEW capture TO saved AS SELECT id, value FROM incoming;
INSERT INTO incoming VALUES (1, 'hello');
SELECT * FROM saved;
```

### Alias tables

Use `Alias` to access a table through another name. Reads, inserts, and table
changes follow the target's current schema and require access to both tables.

```sql
CREATE TABLE events (id UInt64, value String) ENGINE = Memory;
CREATE TABLE current_events ENGINE = Alias('events');
INSERT INTO current_events VALUES (1, 'hello');
SELECT * FROM events;
```

### Set tables

The `Set` engine keeps distinct rows available for repeated `IN` lookups.
Use a tuple to look up a row with multiple columns.

```sql
CREATE TABLE allowed (tenant UInt32, region String) ENGINE = Set;
INSERT INTO allowed VALUES (1, 'eu'), (1, 'eu'), (2, 'us');
SELECT (toUInt32(1), 'eu') IN allowed;
SELECT (toUInt32(3), 'eu') NOT IN allowed;
SELECT count() FROM allowed;
TRUNCATE TABLE allowed;
```

Set tables persist by default. Use `SETTINGS persistent = 0` when creating
the table to keep its contents in memory until the store reopens. Lookups
cast their values to the corresponding table column types. A named Set
lookup requires `SELECT` access to the table.

### Join tables

The `Join` engine keeps a prepared key index for repeated joins and lookups.
Define the join strictness, type, and key columns when creating the table.

```sql
CREATE TABLE labels (id UInt32, label String)
ENGINE = Join(ANY, LEFT, id)
SETTINGS join_any_take_last_row = 1;

INSERT INTO labels VALUES (1, 'first'), (1, 'current'), (2, 'second');
SELECT joinGet('labels', 'label', toUInt32(1));
SELECT joinGetOrNull('labels', 'label', toUInt32(3));
SELECT n.id, labels.label
FROM (SELECT toUInt32(number) AS id FROM numbers(3)) AS n
LEFT ANY JOIN labels USING (id);
```

`joinGet` reads an `ANY LEFT` table and returns the column's default for a
missing key. `joinGetOrNull` returns a nullable result where the column type
supports one. Lookup keys use the table's key types.

Join tables persist their rows by default. Set `persistent = 0` for a
session's in-memory table contents, or `join_use_nulls = 1` to use nullable
outer-join results. A matching query uses the same `join_use_nulls` setting.
Use `ALTER TABLE ... DELETE` or `TRUNCATE TABLE` to remove stored rows.

Standalone MergeTree tables support `PARTITION BY` columns and deterministic
expressions, including tuples such as `(toYYYYMM(event_date), lower(region))`,
skipping indexes such as `minmax`, `set`, `bloom_filter`, `text`, `tokenbf_v1`, `ngrambf_v1`, and `sparse_grams`,
`DEFAULT`, `MATERIALIZED`, and `ALIAS` column expressions, `ALTER TABLE ... ADD/DROP/RENAME/MODIFY COLUMN/UPDATE/DELETE` and
`DROP PARTITION`, `INSERT` with `VALUES`,
`FORMAT JSON`, `JSONCompact`, `JSONEachRow`, and `JSONCompactEachRow`,
`TabSeparated`/`TSV` and CSV rows and headers, Native
blocks and the RowBinary format family, `INSERT ... SELECT` and `INSERT ... RETURNING`, filtered `UPDATE` and `DELETE FROM`, and `SELECT`
with `DISTINCT`, expressions including `CASE`, filters, `BETWEEN`, `LIKE`, aggregates,
grouping with `GROUP BY ALL`, `ROLLUP`, `CUBE`, `GROUPING SETS`, and `GROUPING()`,
`WITH TOTALS` in JSON envelope, CSV, and TSV output, `HAVING`, ordering with
`ORDER BY ... WITH FILL`, `STALENESS`, and `INTERPOLATE`, `ORDER BY ... COLLATE` with
the rules of 145 languages,
query-scoped `SETTINGS`, and explicit `NULLS FIRST` or `NULLS LAST` ordering,
set operations (`UNION`, `INTERSECT`, and `EXCEPT` with `ALL` and `DISTINCT`),
the `numbers`, `numbers_mt`, `zeros`, and `zeros_mt` table functions,
named CTEs, reusable `WITH` expression aliases, derived query sources,
explicit and implicit SELECT aliases,
scalar subqueries, `EXISTS` and `NOT EXISTS`,
scalar and tuple `IN` and `NOT IN` expressions, aggregate, navigation, and
ranking windows over source and grouped results,
named windows with `WINDOW name AS (...)` and `OVER name`,
`QUALIFY`, `LIMIT BY`, and table-level TTL deletion rules with
`ALTER TABLE ... MODIFY TTL` and `REMOVE TTL`. Fixed-point `Decimal(P[, S])` and
`Decimal32/64/128/256/512(S)`
columns preserve exact values through SQL arithmetic, MergeTree storage, HTTP
formats, and Native blocks. Integer arithmetic supports `intDiv`, `intDivOrZero`,
`intDivOrNull`, `modulo`, `gcd`, and `lcm`. Signed and unsigned operands follow
ClickHouse's result-width conversions, including wide integers and floating-point
rounding. Decimal type names retain the declared precision, and
TypeScript query results use scaled big integers. For example, `125n` represents
`1.25` in `Decimal(5, 2)`. Decimal text is also accepted for inserts.
Decimal arithmetic checks for overflow by default. Set
`decimal_check_overflow=0` in a query to use ClickHouse's wrapping arithmetic.
`Int128`, `Int256`, `Int512`, and their unsigned variants are first-class scalar
columns. Their exact `bigint` values flow through SQL arithmetic, MergeTree
storage, aggregate states, RowBinary, and Native blocks.
Recursive `Array(T)` columns and array literals work with `ARRAY JOIN`,
`LEFT ARRAY JOIN`, and `arrayJoin()` expressions. Array joins expand rows before
filtering and grouping. Repeated `arrayJoin()` expressions share an expansion,
while distinct expressions expand independently. Maps can also be expanded into
named `keys` and `values` tuples.
`arrayEnumerate`, `arrayElement`, `arrayElementOrNull`, `arrayConcat`, `arrayReverse`, `arraySlice`,
`arrayDistinct`, `arrayUniq`, `arrayZip`, `arrayFlatten`, `arrayPushBack`,
`arrayPushFront`, `arrayPopBack`, `arrayPopFront`, `arrayFirst`,
`arrayFirstIndex`, `arrayFirstOrNull`, `arrayLast`, `arrayLastIndex`,
`arrayLastOrNull`, `arraySum`, `arrayAvg`, `arrayMin`, `arrayMax`,
`arrayProduct`, `arrayIntersect`, `arrayExcept`, `arrayUnion`,
`arraySymmetricDifference`, `arrayJaccardIndex`, `arraySort`, `arrayReverseSort`, `arrayMinIndex`,
`arrayMaxIndex`, `arrayTopK`, `arrayBottomK`, `arrayEnumerateDense`, `arrayEnumerateDenseRanked`,
`arrayEnumerateUniq`, `arrayEnumerateUniqRanked`,
`arrayRemove`, `arrayRemoveAt`, `arrayMap`, `arrayWithConstant`, `arrayZipUnaligned`,
`arrayPartialSort`, `arrayPartialReverseSort`,
`arrayShuffle`, `arrayPartialShuffle`, `arrayRandomSample`,
`arrayRotateLeft`, `arrayRotateRight`, `arrayShiftLeft`, `arrayShiftRight`, `arrayResize`,
`arrayFill`, `arrayReverseFill`, `arraySplit`, `arrayReverseSplit`,
`arrayLevenshteinDistance`, `arrayLevenshteinDistanceWeighted`, `arrayDotProduct`,
`arrayAutocorrelation`, `arraySimilarity`, `arrayNormalizedGini`, `arrayROCAUC`, `arrayAUCPR`,
`arrayPackBitsToFixedString`, `arrayPackBitsToString`, `arrayPackBitsToUInt64`,
`arrayPackBitGroupsToFixedString`, `arrayPackBitGroupsToString`, `arrayPackBitGroupsToUInt64`,
`arrayFold`, `arrayReduce`, `arrayReduceInRanges`, `arrayFilter`,
`arrayShingles`, `arrayTranspose`,
`arrayFlattenedLength`,
`arrayExists`, `arrayAll`, `arrayCount`, `countEqual`, `indexOf`,
`indexOfAssumeSorted`, `array_position`, `has`, `hasSubstr`, `hasAll`, `hasAny`,
`empty`, `notEmpty`, and `length` provide common array
operations.
`arrayReduceInRanges` applies an aggregate function to one-based index and length
pairs across aligned arrays.
Array shuffling supports constant integer seeds and partial limits. Random sampling
supports constant unsigned sample counts and nested arrays.
The array bit-packing functions pack lambda results most-significant-bit first,
with byte strings, fixed-width strings, and UInt64 output forms.
Array indexing accepts scalar or array indexes, including nullable integer
indexes. Nullable tuple results also retain their type through storage and Native
transport. Array predicates follow ClickHouse's UInt8 and nullable UInt8 rules.
For generated integer sequences, `range(end)`, `range(start, end)`,
and `range(start, end, step)` generate integer arrays with signed steps and
ClickHouse integer type promotion. `function_range_max_elements_in_block` controls
the total number of elements per expression block and defaults to 500 million.
`max_block_size` controls the block size. The runtime also checks available
memory before allocating large arrays. `getSetting` reads these and the supported
Boolean settings. `toBool` converts numeric and textual Boolean values.
`rand`, `rand32`, and `rand64` generate unsigned integers per row.
`randCanonical` generates Float64 values in `[0, 1)`, and `randConstant`
generates one UInt32 value per query. An optional argument distinguishes calls
that should produce independent values.
`hex` and `unhex` encode and decode byte strings. `hex` also formats numbers,
dates, and addresses. `MD5`, `RIPEMD160`, and `SHA1` through `SHA512` return
binary fixed strings that can be displayed with `hex`.
`char` builds a byte string from numeric values. SQL string literals support
hexadecimal byte escapes such as `\xFF`, and quoted identifiers support
ClickHouse escape sequences.
`reinterpret` and its typed variants copy the underlying bytes between numeric
values and strings. Fixed-width targets pad or truncate bytes, and
`reinterpret(value, 'Array(UInt16)')` reads a string as an array of fixed-width values.
`intHash32`, `intHash64`, `cityHash64`, `farmHash64`, `farmFingerprint64`,
`xxHash32`, `xxHash64`, and the
`sipHash64` and `sipHash128` families support ClickHouse-compatible hashes. The SipHash variants include keyed
and reference forms, and compound values are hashed recursively.
`farmFingerprint64` provides portable fingerprints. For long inputs,
`farmHash64` follows the x86-64 SSE4.2 implementation.
String expressions include `concat`, byte-based `length` and `substring`, their
`lengthUTF8` and `substringUTF8` variants, `startsWith`/`endsWith` and their
UTF-8 variants, `reverse`/`reverseUTF8`, `trim`/`trimLeft`/`trimRight`, ASCII
`lower`/`upper`, and Unicode-aware `lowerUTF8`/`upperUTF8` operations.
`concatWithSeparator` joins values with a constant separator. Its `concat_ws`
alias and the `AssumeInjective` variants are available for query compatibility.
`concat` also joins arrays, maps, and tuples of compatible types.
`format` substitutes values into a constant pattern using `{}` or numbered
fields such as `{1}`. Double braces produce literal braces.
`printf` formats native numbers and strings with C++-style specifiers such as
`%04d`, `%.2f`, and `%s`. Use `%%` for a literal percent sign. Its pattern
can also be a column expression.
`ascii` returns the first byte as an integer. `isValidASCII` and
`isValidUTF8` check string encoding, and `toValidUTF8` replaces runs of
invalid UTF-8 bytes with the replacement character.
String search includes byte-based and UTF-8 `position` variants, with
case-insensitive forms, plus `locate` and `instr`; `replaceOne`, `replaceAll`,
and the `replace` alias handle literal substring replacement.
`startsWith`, `endsWith`, and `hasSubsequence` also offer case-insensitive
and UTF-8 variants. Prefix and suffix checks accept arrays of compatible types.
`splitByChar` and `splitByString` produce string arrays, and `arrayStringConcat`
joins array values with an optional separator. `match`, `extract`, `extractAll`,
`replaceRegexpOne`, `replaceRegexpAll`, and `splitByRegexp` use RE2 patterns.
The `multiSearch` family finds multiple substrings, including UTF-8 and
case-insensitive variants. Base64 and URL-safe Base64 functions encode and
decode bytes, and `normalizeUTF8NFC`, `normalizeUTF8NFD`, `normalizeUTF8NFKC`,
and `normalizeUTF8NFKD` normalize Unicode text. `normalizeUTF8NFKCCasefold` also
folds case and removes default-ignorable characters. These functions use
Unicode 17 normalization data across supported Node.js versions.
`caseFoldUTF8` applies standard Unicode case folding, and
`removeDiacriticsUTF8` removes nonspacing marks. `removeAccentsUTF8` is an alias.

String comparison includes `byteHammingDistance`, `editDistance`,
`editDistanceUTF8`, `damerauLevenshteinDistance`, `stringJaccardIndex`,
`stringJaccardIndexUTF8`, `jaroSimilarity`, and `jaroWinklerSimilarity`.
The UTF-8 variants compare code points. The other variants compare bytes.
When either input is empty, `editDistanceUTF8` returns the byte length of
the other input. Edit, Damerau, and Jaro comparisons support inputs up to
65,536 bytes when both inputs contain text.

```sql
SELECT editDistance('kitten', 'sitting'), editDistanceUTF8('é', 'e');
SELECT jaroWinklerSimilarity('martha', 'marhta');
```

`ngramDistance` compares multisets of four-byte grams. `ngramSearch` measures
the fraction of the needle's grams found in the haystack. Both include
`CaseInsensitive`, `UTF8`, and `CaseInsensitiveUTF8` variants. The UTF-8
variants use three code points per gram. Results have type `Float32`.

```sql
SELECT ngramDistance('ClickHouse', 'ClickHouses');
SELECT ngramSearchCaseInsensitiveUTF8('ClickHouse', 'click');
```

`ngrams` returns overlapping code-point windows as an array of strings.
The window size is a positive constant unsigned integer. The `ngram` and
`wordShingle` hash families provide `SimHash`, `MinHash`, and `MinHashArg`
functions, with case-insensitive and UTF-8 variants.

```sql
SELECT ngrams('ClickHouse', 3);
SELECT ngramSimHash('ClickHouse'), wordShingleMinHashArg('ClickHouse database', 2, 1);
```

`firstLine` returns the text before the first carriage return or line feed.
`left` and `right` select bytes, while `leftUTF8` and `rightUTF8` select code
points. Negative offsets remove bytes or code points from the opposite end.
`substringIndex` and `substringIndexUTF8` select text around a delimiter.
`leftPad` and `rightPad` pad or truncate by bytes. `leftPadUTF8` and
`rightPadUTF8` measure lengths in code points. Padding defaults to spaces and
can use a constant string. The `lpad` and `rpad` aliases use byte lengths.
`translate` maps or removes ASCII characters, and `translateUTF8` maps
code points. Both accept constant source and destination mappings.
`overlay` and `overlayUTF8` replace a section of a string using byte or
code-point offsets. `repeat` duplicates a string and `space` produces spaces.
`compareSubstrings` compares byte ranges and treats trailing zero bytes as padding.
`initcap` and `initcapUTF8` capitalize words using ASCII and Unicode letter
categories respectively. `soundex` produces a four-character phonetic code.
`countSubstrings` counts nonoverlapping occurrences and accepts an optional
one-based start position. Case-insensitive and UTF-8 variants are available.
`countMatches` and `countMatchesCaseInsensitive` count regular expression matches.

```sql
SELECT substringIndex('www.clickhouse.com', '.', 2);
SELECT countSubstringsCaseInsensitiveUTF8('Été été', 'été');
```

URL functions extract domains, paths, query parameters, and fragments. The RFC
variants support bracketed IPv6 addresses. Use `encodeURLComponent` and
`decodeURLComponent` for percent-encoded bytes, or their `FormComponent`
variants for form encoding. `URLHash` can hash a URL at a hierarchy level.
Domain extraction uses the bundled Public Suffix List data under
[MPL 2.0](LICENSE.public-suffix).

Named suffix lists can be supplied through the `topLevelDomainLists` engine
option as arrays of rules. Server configuration can also define lists through
`top_level_domains_path` and `top_level_domains_lists`.

```xml
<clickhouse>
  <top_level_domains_path>/var/lib/clickhouse/top_level_domains/</top_level_domains_path>
  <top_level_domains_lists>
    <public_suffix_list>public_suffix_list.dat</public_suffix_list>
  </top_level_domains_lists>
</clickhouse>
```

Use `formatReadableSize`, `formatReadableDecimalSize`, and `formatReadableQuantity`
for human-readable numbers with optional precision. `parseReadableSize` accepts
binary and decimal byte units. `formatReadableTimeDelta`, `parseTimeDelta`,
and `parseISO8601Duration` work with time durations.

Bit functions include `bitAnd`, `bitOr`, `bitXor`, `bitNot`, `bitCount`,
`bitHammingDistance`, shifts, rotations, bit tests, and `bitSlice`.
Heterogeneous `Tuple(T1, T2, ...)` columns support named and unnamed fields,
`tupleElement(tuple, index_or_name)`, and `toTypeName`; nested values retain
their element types through MergeTree storage, HTTP formats, and Native blocks.
Use `tupleNames` and `tupleToNameValuePairs` to inspect fields, `flattenTuple`
to expand named nested fields, and `tupleConcat` to combine tuples. Tuple
arithmetic and `tupleHammingDistance` operate on corresponding fields.
`Map(K, V)` columns preserve ordered key/value pairs, including repeated keys,
through MergeTree storage, HTTP formats, and Native blocks. SQL supports map
literals, `map()`, `mapFromArrays`, bracket key lookup, `mapKeys`, `mapValues`,
`mapContains`, `mapContainsValue`, `mapContainsKeyValue`, and the `map.keys`
and `map.values` subcolumns. The `mapContainsKeyLike`, `mapContainsValueLike`,
`mapExtractKeyLike`, and `mapExtractValueLike` functions match string entries
using LIKE patterns. TypeScript callers
can provide pair arrays for every key type, or objects for `Map(String, V)` values.
Map transformations include `mapApply`, `mapFilter`, `mapExists`, `mapAll`,
sorting, concatenation, updates, removal, and key-value arithmetic. Use
`mapEntries` to obtain named tuples and `mapPopulateSeries` to fill integer
key ranges. `mapFromString` and `extractKeyValuePairs` extract ordered pairs
with configurable delimiters and quoting. `extractKeyValuePairsWithEscaping`
also decodes escape sequences.

```sql
SELECT mapFilter((key, value) -> value > 1, map('a', 1, 'a', 2, 'b', 3));
SELECT mapFromString('name:Alex,role:analyst');
```
`JSON` columns accept JSON objects or document text, support typed paths, and
expose nested values through dotted and bracket access. Native blocks preserve
typed paths, dynamic values, and shared data in ClickHouse's structured JSON
representation. RowBinary uses
ClickHouse's structured path encoding, including typed paths, dynamic values,
and nested objects flattened into dotted paths:

```sql
CREATE TABLE event_payloads
(
  payload JSON(user.id UInt64)
)
ENGINE = MergeTree
ORDER BY tuple();

INSERT INTO event_payloads VALUES ('{"user":{"id":42},"event":{"type":"joined"}}');

SELECT payload.user.id, payload['event.type']
FROM event_payloads;
```

Native output also supports `output_format_native_write_json_as_string` and
`output_format_native_use_flattened_dynamic_and_json_serialization` for
selecting the JSON string and flattened column representations.
Enable `type_json_skip_invalid_typed_paths` to use the declared type's default
for a JSON field outside that type.

JSON extraction functions also work with document strings and JSON columns.
Use `JSONExtract` to select a ClickHouse result type, or the specialized
`JSONExtractString`, `JSONExtractInt`, and `JSONExtractRaw` functions.
`JSONHas`, `JSONLength`, `JSONType`, and `JSONExtractKeys` provide
additional inspection. Integer positions in these functions start at one.
`JSONAllPaths`, `JSONAllPathsWithTypes`, and `JSONAllValues` return the paths,
types, and text values of native JSON fields in path order. Typed paths can
contain nested JSON columns. The `type_json_skip_null_typed_paths` setting
controls whether null typed paths appear in inspection and JSON output.
`JSONDynamicPaths` and `JSONSharedDataPaths` show how paths are stored, and
their `WithTypes` variants return the corresponding types. The
`max_dynamic_paths` setting controls how many paths have separate subcolumns.
Merges and column changes can update this layout.
By default, dots in JSON keys form nested paths. Enable
`json_type_escape_dots_in_keys` to preserve literal dots in keys and access
them with brackets, such as `payload['event.type']`.

```sql
SELECT
  JSONExtractString(payload, 'event', 'type'),
  JSONExtract(payload, 'user', 'id', 'UInt64'),
  JSON_VALUE('{"items":[{"id":7}]}', '$.items[0].id')
FROM event_payloads;
```

`JSON_VALUE`, `JSON_QUERY`, and `JSON_EXISTS` accept JSONPath expressions,
including array indexes, ranges, and wildcards. JSONPath array indexes start at
zero. The `function_json_value_return_type_allow_nullable` and
`function_json_value_return_type_allow_complex` settings control the result
of `JSON_VALUE`.

`toJSONString` serializes scalar values, arrays, tuples, maps, and JSON or
Dynamic values. JSON row formats and the function support settings for quoting
wide integers, decimals, and floating-point values. Named tuples and maps can
also use alternate JSON representations.

```sql
SELECT toJSONString(map('id', toUInt64(42)))
SETTINGS output_format_json_quote_64bit_integers = 1;
```

`JSONExtract` can infer a `Dynamic` value. The
`input_format_try_infer_dates`, `input_format_try_infer_datetimes`, and
`input_format_json_try_infer_numbers_from_strings` settings control inference
from quoted values.

Native blocks encode `Dynamic` columns with ClickHouse's V2 type list and
variant structure, including null and shared overflow values. RowBinary
`Dynamic` columns encode each value with its runtime type. TypeScript values
infer a suitable type, and `DynamicValue` lets callers select one explicitly
when that distinction matters across both formats:

```ts
import { DynamicValue } from 'clickhouse-typescript';

const count = new DynamicValue('UInt64', 42n);
```

SQL can inspect a value's runtime type and extract a selected alternative. A
typed subcolumn such as `payload.Int64` uses the same extraction rules as
`dynamicElement(payload, 'Int64')`:

```sql
SELECT dynamicType(payload), dynamicElement(payload, 'Int64'), payload.Int64
FROM events;
```

Scalar extractions return `NULL` when the stored value has a different type.
Array, Map, and Tuple extractions use their type defaults for an absent match.
HTTP formats expose the selected runtime value directly.

### Variant values

`Variant(T1, T2, ...)` stores values from a declared set of types. Each value
keeps its selected type across inserts, MergeTree merges, Native blocks, and
RowBinary exchange. Alternatives are ordered by type name automatically.

```sql
CREATE TABLE readings (id UInt64, value Variant(String, UInt8))
ENGINE = MergeTree ORDER BY id;

INSERT INTO readings VALUES (1, 42), (2, 'ready'), (3, NULL);

SELECT id, variantType(value), variantElement(value, 'UInt8')
FROM readings ORDER BY id;
```

Mixed expressions such as `[1, 'ready', NULL]` infer a `Variant` element type
when `use_variant_as_common_type` is enabled. The
`allow_suspicious_variant_types` setting allows explicitly declared alternatives
that share a common type. TypeScript callers can use `DynamicValue` to select
an alternative explicitly.

`LowCardinality(T)` columns dictionary-encode supported string and numeric
values, plus `Date`, `Date32`, and `DateTime`, in MergeTree granules. Nullable values are
supported with `LowCardinality(Nullable(T))`; Native blocks carry versioned
dictionaries and compact row indexes while SQL and HTTP expose the underlying
scalar values.

### Query settings

`SELECT ... SETTINGS join_use_nulls = 1` makes unmatched scalar columns in
outer joins use nullable result types and `NULL` values. `Array` and `Map`
columns keep their native type defaults. Query settings apply to one
query; HTTP query parameters and Native TCP settings can supply the same
setting. The `truncate_removes_parts_immediately` setting can also be supplied
through HTTP query parameters or Native TCP settings; when set to `1`, it removes
inactive MergeTree part files immediately during `TRUNCATE TABLE`.

An `INNER ANY JOIN` returns one matching row per key. Set
`any_join_distinct_right_table_keys = 1` to retain each matching left row.
`join_any_take_last_row = 1` selects the last matching right row in hash-based
`INNER ANY`, `LEFT ANY`, and left `SEMI` joins. The selected row can depend on
the order in which the right side is read. `FULL ANY JOIN` uses
`any_join_distinct_right_table_keys = 1` to select the first matching right row
for each left row and retain unmatched right rows. Set `join_default_strictness = 'ANY'` to use `ANY`
as the default join strictness. The initial setting is `ALL`.

Set `union_default_mode = 'ALL'` or `'DISTINCT'` to choose how bare
`UNION` combines rows. The default requires an explicit mode.

Set `transform_null_in = 1` to match `NULL` values in `IN` and `NOT IN`.
With the default setting, a nullable scalar on the left produces `NULL`.
The `in`, `notIn`, `nullIn`, and `notNullIn` functions and their global variants
are available alongside `GLOBAL IN` and `GLOBAL NOT IN`. The right side can
also be a table name, an array, or an expression.

`SEMI` and `ANTI` joins expose columns from both sides. A missing side uses
type defaults or `NULL` when `join_use_nulls` is enabled. `USING` converts
matching key columns to a common type.

When a query returns repeated column names, the TypeScript result includes
`columnValues` with each row's values in `columns` order. Queries with totals
also include `totalValues` in the same order. Queries with extremes include
`extremeValues.min` and `extremeValues.max`. The HTTP and Native formats retain
each column.

`SET join_use_nulls = 1` keeps supported settings for later queries on the same
Native TCP connection. HTTP requests keep settings when they use the same
`session_id`; `session_timeout` controls the idle lifetime and defaults to 60
seconds. Settings supplied for one query override the session values for that
query.

`system.settings` lists supported settings with their current and default
values, types, descriptions, and change state. An explicitly supplied setting
is marked as changed even when its value equals the default.

`compatibility = '25.3'` takes the defaults of an older version for every setting
that has changed since then; `system.settings_changes` lists them. The settings
`limit`, `offset`, `page`, `filter`, `order`, `sort`, and `select` change the result
of a query from outside, for example in the URL. Limits such as
`max_result_rows`, `max_rows_in_join`, or `max_partitions_to_read` stop a query
with the error code of ClickHouse.

The server validates setting names and values against the ClickHouse settings
catalog. When tuning a workload, distinguish compatibility settings from
the [budgets the engine enforces](#choose-a-budget-for-each-operation).

- The engine uses its own execution strategy for `max_threads`, `query_plan_*`,
  most `optimize_*` settings, `join_algorithm`, `use_query_cache`,
  `min_insert_block_size_*`, and filesystem, cache and bandwidth settings.
  It accepts these values for client compatibility and keeps execution unchanged.
- The server accepts `max_temporary_columns`, `max_expanded_ast_elements`,
  `max_parser_depth`, and `max_sessions_for_user` as compatibility settings.
  Apply these four limits outside the engine when your workload requires them.
- An asynchronous `INSERT` acknowledges the rows after storage, including
  when `wait_for_async_insert = 0`.
- With projection optimization enabled, `force_optimize_projection` requires
  a projection on the table. The engine checks its presence and reads the
  rows from the base table.

`date_time_input_format` selects the parser for DateTime values in text input
formats and `INSERT ... VALUES`. `cast_string_to_date_time_mode` selects the
parser for SQL conversions. Both default to `best_effort` and also accept
`basic` and `best_effort_us`. The US mode interprets numeric dates in
month-day-year order.

```sql
SELECT number, value
FROM numbers(2) AS events
LEFT JOIN (SELECT toUInt64(1) AS number, 'matched' AS value) AS labels USING (number)
SETTINGS join_use_nulls = 1;
```

### Large queries

Simple reads stream rows to the client as the query runs. Other queries buffer
their results until completion. To save output to a file, use a client that
handles `INTO OUTFILE` locally. The server returns `INTO_OUTFILE_NOT_ALLOWED`
when it receives this clause.

For a simple single-table `ORDER BY ... LIMIT`, the engine can sort as it scans.
It reads all matching rows and retains the leading `LIMIT + OFFSET` rows and
temporary sort runs. For example, `SELECT number FROM numbers(1000000)
ORDER BY number DESC LIMIT 10` scans a million rows and keeps the ten largest
numbers. `WITH TIES`, `DISTINCT`, window functions and explicit sort size
limits use the buffered path.

Set `max_memory_usage` to limit one query. All queries share the Node.js heap,
so size `--max-old-space-size` for the queries you expect to run together.
Under memory pressure the server estimates usage and can stop the largest
query with `MEMORY_LIMIT_EXCEEDED` to protect the others. Exhausting the
process heap can end all active queries. `GROUP BY` and `DISTINCT` hold up
to 16.7 million keys.

### Query parameters

Typed placeholders such as `{value: UInt64}` keep request values separate from
the SQL text. Query parameters support scalar, `Array`, `Map`, and `Tuple`
values, along with `{table: Identifier}` placeholders for table and column
names. HTTP requests pass values as `param_name` URL parameters; Native TCP
clients pass them as `param_name` query settings. Parameters work in SELECT
expressions, array-based `IN` conditions, and `INSERT ... VALUES`.

```sh
curl 'http://127.0.0.1:8123/?param_database=system&param_table=numbers&param_min=2' \
  --data-binary 'SELECT number FROM {database:Identifier}.{table:Identifier} WHERE number >= {min:UInt64} LIMIT 5'
```

### System catalog

The read-only `system` database exposes `system.databases`, `system.tables`,
`system.columns`, `system.parts`, and `system.parts_columns` for database, table, column, and part
metadata. Table rows include generated DDL, key expressions, and live MergeTree
row, byte, and active-part totals. Part rows include active state, partition,
row and mark counts, and on-disk sizes. Part-column rows report per-column data,
mark, compressed, and uncompressed sizes from the stored files. Newly written
parts include block ranges, merge levels, and data versions. Persistent and materialized views appear in
`system.tables`, and their output columns appear in `system.columns`.
`system.numbers` and `system.one` provide
virtual query sources, and `SHOW DATABASES` and `SHOW TABLES FROM system` list
the same catalog. Access-control catalogs include `system.users`,
`system.roles`, `system.grants`, and `system.role_grants`.
Configured shard and replica endpoints appear in `system.clusters`.
`system.replicas` reports replica status and queue totals. Use
`system.replication_queue` to inspect pending operations and their errors.
`system.functions` lists supported scalar, aggregate, and window functions with
their signatures, descriptions, aliases, and execution metadata.

```sql
SELECT name, is_aggregate, syntax
FROM system.functions
WHERE name IN ('plus', 'sum', 'JSONAllPaths')
ORDER BY name;
```

The function catalog uses metadata from ClickHouse 26.10.2.103. Refresh its
entries with `node scripts/function-catalog.mjs generate /path/to/clickhouse`.

Unpartitioned MergeTree tables with scalar columns write wide parts using
ClickHouse-style `.bin` and `.mrk` column files, a binary sparse primary index,
column and row-count metadata, partition metadata, and file checksums. The
server reads these parts alongside previously written part generations.
Partitioned tables, skipping indexes, and nested column types keep their
existing storage support.

```sql
SELECT database, name, engine, total_rows, total_bytes, active_parts
FROM system.tables;

SELECT database, table, name, type
FROM system.columns
ORDER BY database, table, position;

SELECT database, table, partition_id, name, active, rows, bytes_on_disk
FROM system.parts
ORDER BY database, table, name;

SELECT database, table, part_name, column, column_bytes_on_disk,
       column_data_compressed_bytes, column_data_uncompressed_bytes, column_marks_bytes
FROM system.parts_columns
ORDER BY database, table, part_name, column;
```

### Distributed tables

The `Distributed` engine reads from every shard in its configured cluster and
uses one available replica per shard. The coordinator combines rows for global
operations such as ordering and aggregation. Ordinary `IN` and `JOIN` use
shard-local tables, while `GLOBAL IN` and `GLOBAL JOIN` share the coordinator's
right-hand result. The `distributed_product_mode` setting controls
double-distributed subqueries. The default `deny` requires an explicit mode,
`local` uses each shard's underlying table, `global` shares the combined
result, and `allow` evaluates the distributed source on each shard.

Inserts route rows by the declared sharding key and send
them to replicas according to each shard's `internal_replication` setting.
Sharding expressions support common hash keys such as `cityHash64(tenant_id)`
and `intHash64(tenant_id)`.

```xml
<clickhouse>
  <remote_servers>
    <events_cluster>
      <shard>
        <internal_replication>true</internal_replication>
        <replica>
          <host>127.0.0.1</host>
          <port>9000</port>
        </replica>
      </shard>
      <shard>
        <internal_replication>true</internal_replication>
        <replica>
          <host>127.0.0.2</host>
          <port>9000</port>
        </replica>
      </shard>
    </events_cluster>
  </remote_servers>
</clickhouse>
```

```sql
CREATE TABLE analytics.events_all
(
  tenant_id UInt64,
  event_time DateTime,
  value Float64
)
ENGINE = Distributed('events_cluster', 'analytics', 'events', cityHash64(tenant_id));

INSERT INTO analytics.events_all VALUES (42, '2026-12-14 12:00:00', 3.5);
SELECT tenant_id, event_time, value FROM analytics.events_all;
SELECT cluster, shard_num, replica_num, host_name, port FROM system.clusters;
```

### Remote table functions

`cluster()` reads a table from each shard in a configured cluster, using an
available replica for each shard. `remote()` and `remoteSecure()` connect over
Native TCP, using ports `9000` and `9440` by default. Both require an explicit
remote user and accept an optional password. A comma-separated address list exposes each endpoint
as a shard.

Users of these table functions need `REMOTE` on `*.*` and `SELECT` or `INSERT`
on the destination table. Grant `REMOTE` to users trusted to connect to remote
endpoints, including configured clusters.

```sql
SELECT tenant_id, event_time, value
FROM cluster('events_cluster', 'analytics', 'events');

SELECT tenant_id, event_time, value
FROM remote('127.0.0.1:9000', 'analytics', 'events', 'default', 'password');

INSERT INTO FUNCTION remoteSecure('127.0.0.1:9440', 'analytics', 'events', 'writer', 'password')
SELECT tenant_id, event_time, value FROM local_events;

INSERT INTO FUNCTION cluster(
  'events_cluster', 'analytics', 'events', cityHash64(tenant_id)
)
SELECT tenant_id, event_time, value FROM local_events;
```

Remote inserts accept `VALUES`, input formats, Native blocks, and `INSERT
SELECT`. When a destination has multiple shards, provide a sharding expression
so each row reaches its destination shard. Configured cluster writes honor
`internal_replication` when choosing replicas. The Native schema and column
header comes from the destination, and omitted input columns are left out of the
Native block so the destination applies their defaults.

### Replicated tables

`ReplicatedMergeTree` uses Keeper to register replicas, reserve shared part block
numbers, and publish inserted parts to a sequential log before activating them
locally. Replicas replay that log and stream immutable part files over the HTTP
endpoint. A newly added replica starts with the parts that are current and goes
on with the log from there. Entries that every replica has read are removed from
the log. Active Keeper membership authorizes each part transfer.
Keeper retains recent insert block fingerprints so retrying an accepted block
returns success on any replica while keeping a single copy of that block. The
[rules for repeated inserts](#repeated-inserts) are the ones of ClickHouse.

Each node loads a Keeper endpoint and table macros from its ClickHouse XML
configuration. The `replica` macro has a unique value on each node; the `shard`
macro is shared by replicas of the same shard.

```xml
<clickhouse>
  <zookeeper>
    <node>
      <host>keeper.example.net</host>
      <port>2181</port>
    </node>
  </zookeeper>
  <macros>
    <shard>01</shard>
    <replica>replica_1</replica>
  </macros>
  <default_replica_path>/clickhouse/tables/{shard}/{database}/{table}</default_replica_path>
  <default_replica_name>{replica}</default_replica_name>
</clickhouse>
```

Set `CLICKHOUSE_HTTP_HOST=0.0.0.0` to accept part transfers and set
`CLICKHOUSE_REPLICATION_HOST` to the address other replicas can reach. The
advertised port is `CLICKHOUSE_HTTP_PORT`.

```sql
CREATE DATABASE IF NOT EXISTS analytics;

CREATE TABLE analytics.events
(
  event_id UInt64,
  event_time DateTime,
  value Float64
)
ENGINE = ReplicatedMergeTree ORDER BY event_id;

INSERT INTO analytics.events VALUES (42, '2026-12-14 12:00:00', 3.5);
SELECT event_id, event_time, value FROM analytics.events;
```

Run the same `CREATE TABLE` statement on every replica. `ReplicatedMergeTree`
synchronizes inserts and replica catch-up, and coordinates merges with a Keeper
lease and ordered part transition. The lease owner publishes the merged part;
other replicas stream it and atomically update their active part manifests.
Filtered `UPDATE` and `DELETE` rewrite parts on a Keeper lease owner and publish
the replacement transition before local activation. Replicas stream those
replacement parts and atomically update their active manifests while replaying
the log. The query completes after its local transition commits, and other
replicas apply it as they replay the log. Source part files remain available
for replica log replay.

`ALTER TABLE` changes columns, indexes, keys, and TTL rules on all replicas. A
replica that is off or behind makes the changes as soon as it reads the log.
`DROP`, `DETACH`, `ATTACH`, and `REPLACE PARTITION` act on all replicas too.
`alter_sync` tells whether the statement waits for this replica (`1`, the
default), for all of them (`2`), or for none (`0`). As in ClickHouse,
`MODIFY SETTING`, `RESET SETTING`, `COMMENT COLUMN`, and `MODIFY COMMENT` apply to
the local replica only; add `ON CLUSTER` to change them everywhere.

With `ON CLUSTER`, one server changes a replicated table and the others take the
change from its log, while unreplicated tables change on each server.
`OPTIMIZE TABLE` of a replicated table takes `PARTITION`, `FINAL`, and
`DEDUPLICATE [BY ...]`. It waits up to ten seconds while another replica merges
or still catches up.

Replica synchronization can wait for the current queue, wait for the queue
to become empty, pull log entries into the queue, or wait for lightweight
entries from selected replicas.

```sql
SYSTEM SYNC REPLICA analytics.events;
SYSTEM SYNC REPLICA analytics.events STRICT;
SYSTEM SYNC REPLICA analytics.events PULL;
SYSTEM SYNC REPLICA analytics.events LIGHTWEIGHT FROM 'replica_1';
```

The `receive_timeout` setting controls how long synchronization waits.
Queue entries and the log position are stored in Keeper, so a restarted
replica can continue processing its pending work.

A server can start while Keeper is offline. Replicated tables remain readable,
and writes return `TABLE_IS_READ_ONLY` until Keeper reconnects. The server
registers replicas automatically after a connection interruption or session
expiry. If an insert acknowledgment is interrupted, the server checks the
insert's status with Keeper before completing it.

During takeover, the replacement server waits about two seconds for the
lock when the previous server's address refuses connections. In other cases
it waits for the previous Keeper session to end.

`DROP TABLE` takes the replica out of Keeper. For a server that is gone for good,
another replica can do it. A replica that lost its metadata in Keeper can write
it again from its own parts.

```sql
SYSTEM DROP REPLICA 'replica_2' FROM TABLE analytics.events;
SYSTEM RESTART REPLICA analytics.events;
SYSTEM RESTORE REPLICA analytics.events;
```

`REPLICA_ALREADY_EXISTS` means Keeper already has a replica with the name
supplied to `CREATE TABLE`. Check the registered replica before reusing its name.
For upgrades from version 0.1.0, stop all replicas of the table, upgrade them
together, then restart them. The new Keeper layout requires the upgraded reader
on every replica.

### Background operations

Use `SYSTEM STOP` and `SYSTEM START` to control background work for a table.
Omitting the table applies the command to the tables currently accessible to
the user. A volume merge control also applies to tables created on that
volume while the control is active.

```sql
SYSTEM STOP MERGES analytics.events;
SYSTEM START MERGES analytics.events;
SYSTEM STOP TTL MERGES analytics.events;
SYSTEM START TTL MERGES analytics.events;
SYSTEM STOP CLEANUP analytics.events;
SYSTEM START CLEANUP analytics.events;
SYSTEM STOP MERGES ON VOLUME default.default;
SYSTEM START MERGES ON VOLUME default.default;
```

Replicated tables also support `FETCHES`, `REPLICATED SENDS`,
`REPLICATION QUEUES`, and `PULLING REPLICATION LOG` as independent controls.
Controls last for the lifetime of the table or server process. Each action
has a corresponding `SYSTEM` privilege, including `SYSTEM SYNC REPLICA`.

### Standalone MergeTree tables

For queries such as `SELECT region, channel, sum(amount) FROM events GROUP BY region, channel`,
MergeTree can read grouping keys and aggregate inputs directly from columns.
This builds one row per group, including groups with NULL keys.

`GROUP BY` keys and aggregate inputs can also use numeric expressions with
`+`, `-`, `*`, `/` and `%` on integer columns up to 64 bits, floating-point
columns and numeric literals. For example, this query computes the revenue
for each bucket directly from the columns.

```sql
SELECT product_id % 16 AS bucket, sum(price * quantity) AS revenue
FROM sales
GROUP BY bucket;
```

`argMin`, `argMax`, `any`, and `anyLast` use the same path when their inputs
are columns. For example, this query finds the latest price for each product,
skipping rows where the price or timestamp is NULL.

```sql
SELECT product_id, argMax(price, updated_at) AS latest_price
FROM prices
GROUP BY product_id;
```

`countIf`, `sumIf`, `avgIf`, `minIf`, `maxIf`, `anyIf`, `anyLastIf`, `argMinIf`,
`argMaxIf`, and `uniqExactIf` can also read directly from columns.
`countIf(flag)` counts matching rows. `countIf(channel, flag)` counts those
with a non-NULL channel. `anyIf(channel, flag)` and `anyLastIf(channel, flag)`
pick the first and last such channels in processing order.

ClickHouse evaluates aggregate inputs before applying the `If` condition.
Use `WHERE` to filter rows before evaluation, or use a function such as
`intDivOrNull` to handle zero divisors within an expression.

For a single `Float32` or `Float64` column, exact counts distinguish positive
and negative zero and use the NaN bits stored at the column's precision.
With multiple arguments, `uniqExact` and `uniqExactIf` count distinct
combinations of numeric, date, time, Boolean and String columns while
streaming the input rows.
A NULL in any of those columns skips the combination. Repeated combinations
can share a lookup by their leading columns. Exact counts still need memory
proportional to the number of distinct values.

`count(DISTINCT x)` and `countIf(DISTINCT x, flag)` use `uniqExact` and
`uniqExactIf` by default. If two rows have the same `x` and flags 1 and 2,
both pass the filter and `x` counts once. Set `count_distinct_implementation`
to choose another counting function. To apply that choice to `countDistinctIf`
and `count(DISTINCT x) FILTER (WHERE flag)` too, set
`rewrite_count_distinct_if_with_count_distinct_implementation=1`.

This query keeps every region and counts only channels with a positive sale.

```sql
SELECT region, argMaxIf(amount, id, amount > 0) AS latest_sale,
       uniqExactIf(channel, amount > 0) AS channels
FROM events
GROUP BY region;
```

On direct MergeTree scans, `PREWHERE` and `WHERE` can filter columns before
building rows, even for projections and computed aggregates. They can test
Boolean and numeric flags, check `IS NULL` and `IS NOT NULL`, or compare
integer, floating-point and `String` columns with matching literals.
Direct column comparisons support any combination of integers up to 64 bits,
`Float32`, `Float64` and `Bool`. They also support two `String` columns
or two columns of the same date or timestamp type. For example,
`WHERE amount < threshold` and `sumIf(amount, actual > target)` read both
operands directly from the columns. Filters support `BETWEEN` and
`NOT BETWEEN` with literal bounds and conditions joined by `AND` or `OR`.
Comparisons exclude NULL inputs, including `!=` and `NOT BETWEEN`.

`IN` and `NOT IN` with literal lists can reuse a typed set across granules.
`LIKE`, `ILIKE` and their negations can reuse a literal pattern on a `String`
column with the default escape character. The conditional aggregates above
use the same filters. Other expressions use the row evaluator.

After `npm run build`, run `node scripts/benchmark-group-by.mjs 500000` to
compare results with row evaluation and time five runs after two warmups.
Run `node scripts/benchmark-filters.mjs 1000000` to check filtered results
and read statistics and time seven runs after two warmups.

MergeTree skipping indexes support columns, deterministic expressions, and tuple
components. Array indexes also accelerate `has` predicates. Set indexes support
equality, ranges, and `IN`. Bloom filters support equality and `IN`, with a
configurable false-positive rate. Conjunctions and disjunctions combine candidate
granules.

```sql
CREATE TABLE indexed_events (
  id UInt64,
  category String,
  tags Array(String),
  INDEX category_idx lower(category) TYPE bloom_filter(0.01) GRANULARITY 1,
  INDEX tags_idx tags TYPE set(100) GRANULARITY 2
) ENGINE = MergeTree ORDER BY id;

ALTER TABLE indexed_events ADD INDEX id_idx id TYPE minmax GRANULARITY 1;
ALTER TABLE indexed_events MATERIALIZE INDEX id_idx;
ALTER TABLE indexed_events CLEAR INDEX id_idx IN PARTITION ID 'all';
EXPLAIN PLAN indexes=1 SELECT * FROM indexed_events WHERE has(tags, 'sale');
```

New parts receive indexes declared on the table. Use `MATERIALIZE INDEX` to
build an added index for existing parts. Both materialization and clearing can
target a partition.

Text indexes store token postings and accelerate `hasAnyTokens`,
`hasAllTokens`, and `hasPhrase`. The index tokenizer also applies to
these functions when they reference the indexed expression. Word and n-gram
indexes also prune compatible `LIKE`, `startsWith`, and `endsWith` filters. Add a
`preprocessor` to normalize text before tokenization and a
`postprocessor` to transform individual tokens.

```sql
CREATE TABLE articles (
  id UInt64,
  message String,
  INDEX message_idx message TYPE text(
    tokenizer = splitByNonAlpha,
    preprocessor = lower(message)
  )
) ENGINE = MergeTree ORDER BY id;

SELECT id FROM articles WHERE hasAllTokens(message, 'release notes');
SELECT tokens('release notes', 'splitByNonAlpha');
```

Available tokenizers include `splitByNonAlpha`, `array`, `ngrams`,
`sparseGrams`, `splitByString`, `splitByRegexp`, `asciiCJK`,
`icu(locale)`, `japanese`, and `chinese`. The Chinese tokenizer supports
`coarse_grained` and `fine_grained` segmentation. For example,
`text(tokenizer = chinese(fine_grained))` indexes overlapping dictionary
words. Chinese dictionary and model data load on first use.

The `japanese` tokenizer loads the configured MeCab dictionary on first use. It reads UTF-8,
EUC-JP, CP932, ASCII, and UTF-16 dictionaries. Input strings use the dictionary's byte encoding. Use the same
dictionary on each server for consistent segmentation. Text indexes record a dictionary
fingerprint and scan affected parts until the index is materialized with the new dictionary.
MeCab's license is included in [assets/mecab/LICENSE](assets/mecab/LICENSE).

For existing schemas, `tokenbf_v1(size_bytes, hashes, seed)` indexes
word tokens and `ngrambf_v1(ngram_size, size_bytes, hashes, seed)` indexes
character n-grams. `sparse_grams(min, max[, cutoff], size_bytes, hashes, seed)`
indexes sparse grams. These filters accelerate compatible token, equality,
`IN`, `LIKE`, `startsWith`, and `endsWith` predicates. A filter can retain extra granules when its bits
collide. The engine scans conservatively when a filter exceeds its local
resource limits.

```sql
CREATE TABLE messages (
  id UInt64,
  body String,
  INDEX words body TYPE tokenbf_v1(1024, 3, 0) GRANULARITY 1,
  INDEX grams body TYPE ngrambf_v1(3, 1024, 3, 0) GRANULARITY 1
) ENGINE = MergeTree ORDER BY id;

SELECT id FROM messages WHERE hasToken(body, 'release');
SELECT id FROM messages WHERE body LIKE '%release%';
```

MergeTree tables support deterministic expressions in sorting and primary keys.
Use `SAMPLE BY` with an unsigned integer expression in the primary key to
enable repeatable sampling. A hash of a high-cardinality column makes a useful
sampling key.

```sql
CREATE TABLE events (
  tenant_id UInt32,
  event_id UInt64
) ENGINE = MergeTree
ORDER BY (tenant_id, cityHash64(event_id), event_id)
SAMPLE BY cityHash64(event_id);

SELECT count(), any(_sample_factor) FROM events SAMPLE 1/10;
SELECT event_id FROM events SAMPLE 1/10 OFFSET 1/10;
```

`SAMPLE` accepts a fraction or an approximate row count. `OFFSET` accepts
the same forms. The virtual `_sample_factor` reports the inverse sampling
fraction. Sorting by the sampling key early in the key improves granule
pruning for sampled reads.

### Repeated inserts

Replicated tables track recent inserts per partition. On other MergeTree tables,
use `SETTINGS non_replicated_deduplication_window = N` to enable the same behavior.
Within the window, a matching retry succeeds and the table keeps one copy.

- For a retry, preserve the named columns and row order. To identify a batch
  yourself, supply the same `insert_deduplication_token` through SQL, HTTP or
  Native settings. Choose a fresh token for each new batch.
- By default, a single `INSERT ... SELECT` with `ORDER BY ALL` qualifies for
  deduplication. Use a token for a `UNION` query or another query whose row
  order can vary. `deduplicate_insert_select` controls this policy.
- Set `deduplicate_insert = 'disable'` to store each insert. For
  `INSERT ... SELECT`, `deduplicate_insert_select = 'force_enable'` takes
  priority and requires a repeatable query or a token.
- Materialized views receive the retry and identify it by the original insert.
  This lets a retry complete any outstanding view writes. Distinct source
  inserts still count separately when they produce identical view rows.
- `TRUNCATE`, `DROP PARTITION`, `DROP PART` and `DETACH` clear the corresponding
  insert history so the rows can be loaded again. `DELETE` preserves that history.

### Address and identity types

`UUID`, `IPv4`, and `IPv6` columns accept canonical text values and return
canonical strings in SQL results. MergeTree, Native, and RowBinary encode them
using ClickHouse's compact fixed-width representations. `toUUID`, `toIPv4`, and
`toIPv6` construct typed values; `generateUUIDv4`, `IPv4StringToNum`,
`IPv4NumToString`, and `IPv6NumToString` provide common generation and
conversion operations. `isIPv4String` and `isIPv6String` validate addresses.
The `IPv4CIDRToRange` and `IPv6CIDRToRange` functions return the bounds of a
prefix, and the `OrNull` and `OrDefault` conversion variants handle invalid
address strings. `isIPAddressInRange` checks an address against a CIDR prefix.
Use `cutIPv6` to format a masked address and `IPv4NumToStringClassC` to mask
the last IPv4 octet. `MACStringToNum`, `MACStringToOUI`, and `MACNumToString`
convert MAC address representations.

```sql
CREATE TABLE ip_events (
  id UUID,
  client IPv4,
  forwarded IPv6
) ENGINE = MergeTree
ORDER BY (client, id);

INSERT INTO ip_events VALUES
  ('61f0c404-5cb3-11e7-907b-a6006ad3dba0', '203.0.113.4', '2001:db8::1');

SELECT id, client, forwarded,
       IPv4NumToString(IPv4StringToNum(client)),
       IPv6NumToString(toIPv6('2001:db8::1')),
       generateUUIDv4()
FROM ip_events;
```

### Strings and fixed-width byte strings

For `String` columns, native inserts of UTF-8 bytes and the equivalent text
produce the same value in Memory and MergeTree tables. TypeScript returns
valid UTF-8 as text and preserves invalid UTF-8 as a byte buffer.

`FixedString(N)` stores exactly N bytes. Short values are padded with trailing
zero bytes, and values wider than N bytes are rejected. Text-format output keeps
the trailing zero bytes. TypeScript query results expose byte buffers, while
Native and RowBinary preserve raw bytes exactly. Callers can pass `Uint8Array`
values; string inputs use UTF-8.
`toFixedString(value, N)` creates a padded value in a query.

```sql
CREATE TABLE checksums (
  digest FixedString(16)
) ENGINE = MergeTree
ORDER BY digest;

INSERT INTO checksums VALUES (toFixedString('abc', 16));
SELECT digest, length(digest) FROM checksums;
```

### Enum types

`Enum8` and `Enum16` columns map labels to signed 8-bit and 16-bit codes. SQL
and HTTP text results show labels, while Native and RowBinary carry the signed
codes with the enum definition. Inserts accept either a declared label or its
code; equality, membership, and `LIKE` expressions work with enum labels, and
MergeTree storage preserves the mapping across reads and writes.

```sql
CREATE TABLE order_events (
  status Enum8('pending' = 1, 'paid' = 2, 'cancelled' = -1)
) ENGINE = MergeTree
ORDER BY status;

INSERT INTO order_events VALUES ('pending'), ('paid'), (-1);
SELECT status, toString(status) FROM order_events ORDER BY status;
```

### Table TTL

MergeTree tables support table-level TTL rules that remove rows after their
expiration time. A `DELETE WHERE` condition can select rows with a Bool
expression or a numeric value such as a `UInt8` flag. Expired rows are filtered
as parts merge. Background TTL merges run when parts expire, and
`OPTIMIZE TABLE ... FINAL` requests cleanup immediately, including when a table
has one part.

```sql
CREATE TABLE events (
  event_time DateTime,
  event_id UInt64,
  is_error UInt8
) ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (event_time, event_id)
TTL event_time + INTERVAL 30 DAY DELETE WHERE is_error,
    event_time + INTERVAL 365 DAY DELETE;

ALTER TABLE events MODIFY TTL event_time + INTERVAL 90 DAY;
ALTER TABLE events MATERIALIZE TTL IN PARTITION 202612 SETTINGS mutations_sync=1;
ALTER TABLE events REMOVE TTL;
```

`MODIFY TTL` replaces the table's TTL rule list and queues materialization of
existing parts. Set `materialize_ttl_after_modify=0` to schedule it explicitly
later. `MATERIALIZE TTL` supports partition selection. The `mutations_sync`
setting controls waiting. A value of `1` waits for the local replica, `2` waits
for all replicas, and `3` waits for active replicas. A value of `0` schedules
work asynchronously. Replicated TTL changes and mutations resume as replicas
reconnect. TTL mutations are visible in `system.mutations`.

The MergeTree setting `merge_with_ttl_timeout` controls the delay between
background delete-TTL merges in each partition. Its default is 14,400 seconds.
With `materialize_ttl_recalculate_only=1`, materialization refreshes TTL
information and leaves row deletion to subsequent merges.
With `ttl_only_drop_parts=1`, background TTL cleanup waits until every row in
a part has expired under the applicable rules. Materialization follows the
same whole-part behavior for an unconditional row TTL. Conditional TTLs and
explicit merges apply row-level rules.

Queued TTL mutations use the table's current rules and settings when they run.
Removing the TTL leaves pending mutations visible in `system.mutations` until
a rule is restored.

Change supported MergeTree settings on an existing table with
`ALTER TABLE ... MODIFY SETTING`. Use `RESET SETTING` to restore defaults.
The setting catalog is available in `system.merge_tree_settings`.

```sql
ALTER TABLE events MODIFY SETTING merge_with_ttl_timeout=60;
ALTER TABLE events RESET SETTING merge_with_ttl_timeout;
```

### Views

Persistent views save a `SELECT` query and evaluate it whenever the view is
read. Their columns are inferred at creation or declared explicitly. They are
listed by `SHOW TABLES`, support `DESCRIBE TABLE`, and expose their columns
through the system catalog.

```sql
CREATE VIEW recent_events AS
SELECT event_time, event_type
FROM events
WHERE event_time >= '2026-01-01';

SELECT event_type, count()
FROM recent_events
GROUP BY event_type;

CREATE OR REPLACE VIEW recent_events AS
SELECT event_time, event_type
FROM events
WHERE event_time >= '2026-02-01';

DROP VIEW IF EXISTS recent_events;
```

### Incremental materialized views

Incremental materialized views run their `SELECT` on each new source insert
batch and write the transformed rows into a target table. A target can be
declared with `TO`, or stored with the view's own `ENGINE` and `ORDER BY`.
Reading a view with `TO` reads its target using the view's column types.
The leftmost source can be a table, a CTE, or a subquery. For a top-level
`UNION`, inserts use the first branch. `POPULATE` evaluates the full query.
Inserts into a Distributed table also trigger its views. Destination tables can
trigger their own views on the receiving server.
Views on Set and Join tables receive every inserted row, including repeated keys.

```sql
CREATE TABLE events (
  event_type String
) ENGINE = MergeTree ORDER BY tuple();

CREATE TABLE event_counts (
  event_type String,
  event_count UInt64
) ENGINE = SummingMergeTree(event_count) ORDER BY event_type;

CREATE MATERIALIZED VIEW event_counts_mv TO event_counts AS
SELECT event_type, count() AS event_count
FROM events
GROUP BY event_type;

INSERT INTO events VALUES ('created'), ('created'), ('paid');

SELECT event_type, sum(event_count)
FROM event_counts
GROUP BY event_type;
```

An owned target uses the same query form with `ENGINE = SummingMergeTree(event_count)`
and `ORDER BY event_type` in place of `TO event_counts`.
Use `POPULATE` before `AS` to include existing source rows when creating the view.
For a `TO` target, the view and target column types must match during population.
Pause source inserts during creation when the initial load needs a consistent boundary.

Small
parts merge in the background, and `OPTIMIZE TABLE` requests a merge. A table's
`PRIMARY KEY` can be a prefix of `ORDER BY`, letting the sparse index use that
key while parts remain sorted by the full ordering key. HTTP query results support
tab-separated text, TSKV, CSV, CustomSeparated, Template, Values, SQLInsert, the JSON
formats, the Pretty formats, Vertical, Markdown, XML, HiveText, Prometheus,
`Native`, the RowBinary formats, and the binary formats `Parquet`, `Arrow`,
`ArrowStream`, `Avro`, `BSONEachRow`, `MsgPack`, `Npy`, and `Buffers`.
`system.formats` lists the names that ClickHouse knows. This server answers
`NOT_IMPLEMENTED` for `ORC`, `Protobuf` and its variants, `CapnProto`,
`AvroConfluent`, `GeoJSON`, `SQLite`, `MySQLDump`, `MySQLWire`, `PostgreSQLWire`,
`PNG`, `DWARF`, `Freeform`, `Puffin`, `PuffinMetadata`, and `ParquetMetadata`.
JSON envelopes include result metadata and query statistics for elapsed
time, rows read, and column-data bytes read. Scalar types include
`UInt8/16/32/64`, `Int8/16/32/64`, `Float32/64`, `Date`, `Date32`, `DateTime`,
`DateTime64(precision)`, `Time`, `Time64(precision)`, `Decimal(P[, S])`, `Decimal32/64/128/256/512(S)`,
`String`, and `Bool`, with `Nullable(T)` wrappers for scalar types. Decimal
values use scaled integers, and excess fractional digits truncate toward zero.
`toDecimal32/64/128/256/512(value, scale)` constructs values at the requested scale.
`Array(T)` supports nested arrays and nullable elements. Array
values round-trip through MergeTree storage, JSON and text formats, and Native
blocks. `Date32` stores signed 32-bit day numbers relative to `1970-01-01` and
supports dates from `0000-01-01` through `9999-12-31`. Query results format
Date32 values as `YYYY-MM-DD`, and `toDate32(value)` converts date and date-time
values. `DateTime64` supports precision 0 through 9, and
`toDateTime64(value, precision[, timezone])` converts values at that precision.
`DateTime('UTC')` and named IANA zones preserve their
timezone in column metadata; fixed offsets use ClickHouse's `Fixed/UTC±HH:MM:SS`
names. IANA zones use the bundled 2026e timezone data. `toYear`, `toMonth`,
`toDayOfMonth`, and `toYYYYMM` extract calendar components from Date, Date32,
DateTime, and DateTime64 values; `toYYYYMM` accepts an optional timezone. Queries support `NULL`, `IS NULL`,
`IS NOT NULL`, and `isNull()`; nullable aggregates skip missing values.

Date-time conversions accept Unix timestamp strings in seconds, milliseconds,
microseconds, and nanoseconds. Conversions from dates use the target timezone's
day boundaries, and `DateTime64` results respect the range of the chosen precision.

`timezone()` returns the effective session timezone, and `serverTimezone()`
returns the server timezone. Set `session_timezone` to choose the default for
date-time functions and text output. `timezoneOf(value)` returns a timestamp's
timezone, `timezoneOffset(value)` returns its UTC offset in seconds, and
`toTimezone(value, timezone)` changes the timezone attached to the same instant.
`system.time_zones` lists available IANA timezone names.

`now` and `now64` return the query’s current timestamp, with an optional
timezone. `now64` accepts precision 0 through 9 and defaults to milliseconds.
`nowInBlock` and `nowInBlock64` capture the time for each data block.
`today`, `yesterday`, `localtime`, and `UTCTimestamp` provide current
calendar values in the session timezone or UTC.

```sql
SELECT timezone(), timezoneOffset(toDateTime('2024-07-15 12:00:00'))
SETTINGS session_timezone = 'Etc/GMT+4';
```

`Time` stores signed whole seconds, and `Time64` stores signed ticks at precision
0 through 9. Both support values through `999:59:59` in either direction.
`toTime('12:34:56')` and `toTime64('12:34:56.123456', 6)` construct values
from clock text. Time values support comparisons, interval arithmetic, and
averaging. The `OrNull` and `OrZero` conversion variants handle invalid text.

Calendar functions include `toDayOfWeek`, `toDayOfYear`, `toQuarter`,
`toYYYYMMDD`, `toDaysInMonth`, and the `toStartOf*` date and time buckets.
`toWeek`, `toYearWeek`, `toISOWeek`, and `toISOYear` support calendar reporting
across year boundaries.
`toLastDayOfMonth`, `toLastDayOfWeek`, and the `toRelative*Num` functions
provide period ends and numeric calendar coordinates.
`formatDateTime` formats dates using MySQL-style fields and an optional timezone.
`parseDateTime` and `parseDateTime64` read the same fields, including timezone
offsets and fractional seconds. Their `OrNull` and `OrZero` variants support
ingesting values that may contain invalid dates.
For a clock time that occurs twice when daylight saving ends, include the
numeric offset with `%z` to choose the instant. For example, in Berlin on
2024-10-27 the first 02:30 uses `+0200` and the second uses `+0100`.
`parseDateTimeBestEffort` and `parseDateTime64BestEffort` also read ISO, RFC,
compact, and Unix timestamp formats. The `US` variants interpret numeric dates
in month-day-year order, and the `OrNull` and `OrZero` variants provide
convenient error handling. DateTime64 accepts a precision from 0 to 9 and an
optional timezone. The DateTime variants also support the `parseDateTime32BestEffort` name.
`dateTrunc` rounds a date or timestamp to a calendar unit, from nanoseconds
through years. It preserves extended date types and accepts an optional
timezone. `age` counts complete units between two values, while `dateDiff`
counts calendar or elapsed-time boundaries. Both accept a timezone.
`makeDate`, `makeDate32`, `makeDateTime`, and `makeDateTime64` construct
calendar values from components. The `changeYear`, `changeMonth`, `changeDay`,
`changeHour`, `changeMinute`, and `changeSecond` functions replace individual
components. `timeSlot` rounds timestamps down to half-hour boundaries, and
`timeSlots` returns the slot boundaries over a duration with an optional
slot size. `timestamp(date_text[, time_text])` produces a microsecond-precision
timestamp and can add a time offset.
`addDays`,
`subtractMonths`, and the other interval arithmetic functions preserve
date-time precision. `addDate` and `subDate` accept interval expressions,
and `timeDiff` counts elapsed seconds. Interval expressions support signed offsets and units
through nanoseconds. For example, `toStartOfInterval(event_time, INTERVAL 15 MINUTE)`
groups events into quarter-hour buckets. A constant origin can anchor the
interval grid, and a timezone can be supplied after the origin.

The bundled timezone data comes from the [ClickHouse timezone snapshot](https://github.com/ClickHouse/cctz/tree/fa5fe114a87a34c055853adf54dde305979acea0/testdata/zoneinfo).
To regenerate it, run `node scripts/timezone-data.mjs generate /path/to/testdata/zoneinfo`
with CPython 3.11 or later available. The accompanying `testdata/version` identifies the
snapshot version. The [IANA timezone data](https://www.iana.org/time-zones) is in the public domain.

MergeTree columns accept `CODEC(ZSTD(level))` and `CODEC(NONE)`. New columns use
`ZSTD(3)` by default, with checksummed compression blocks stored per granule for
selective reads.

SQL aggregates include conditional forms such as `countIf`, `sumIf`,
`minIf`, `argMaxIf`, `groupArrayIf`, and `uniqExactIf`;
`groupArray` and its `array_agg` alias; `groupArrayArray` and its
`array_concat_agg` alias; `groupUniqArray`; `any` and `anyLast`;
`argMin`/`argMax` with `min_by`/`max_by` aliases; `argAndMin`/`argAndMax`,
which return the argument and its comparison value as a tuple; and `uniq`, `uniqHLL12`,
`uniqCombined`, `uniqCombined64`, `uniqUpTo`, and `uniqExact`.
The `avgWeighted(value, weight)` aggregate supports numeric weights and mergeable
states, including conditional and nullable inputs.
Conditional forms use the predicate as their final argument, array collectors
skip `NULL` values, and `uniqExact` counts exact distinct argument tuples.
`uniq` estimates distinct values using adaptive sampling. Its mergeable states
support scalar and nested arguments, `If`, `State`, `Merge`, and `MergeState`.
Native exchanges preserve compatibility with older ClickHouse protocol revisions.
`uniqHLL12` uses a small exact set and a 4,096-bucket HyperLogLog state.
`uniqCombined` and `uniqCombined64` switch between a small set, a hash table,
and HyperLogLog. Their precision defaults to 17 and can be set from 12 to 20,
as in `uniqCombined(14)(value)`. The 64-bit form uses 64-bit hashes for all
input types. These estimators support conditional aggregation and state merging.
`uniqUpTo(3)(value)` counts distinct values up to three and returns four
when the threshold is exceeded. Its default threshold is five, and thresholds
can range from zero to 100.
`sumKahan(value)` uses compensated summation for numeric inputs and exact
integer accumulation for decimals. Its conditional and state combinators are
available for grouped and distributed aggregation.
Integer sums and averages use ClickHouse’s promoted accumulator width. Decimal
sums and averages use a signed accumulator of at least 128 bits. These
accumulators wrap at their width in grouped queries, windows, and merged states.
`sumWithOverflow(value)` keeps the input’s numeric width and wraps integer
and decimal sums at that width. It also supports conditional, state, and simple
state combinators.
`sumCount(value)` returns a tuple containing the sum and the number of non-null
values. Its mergeable state preserves both components.
`groupBitAnd`, `groupBitOr`, and `groupBitXor` combine integer values bitwise.
Their conditional and state combinators support distributed aggregation.
The `optimize_injective_functions_inside_uniq` setting controls removal of
supported injective conversions in plain distinct aggregates.
`finalizeAggregation` evaluates an aggregate state directly.
`groupArray(3)(x)` and `groupUniqArray(3)(x)` collect up to three values.
Their `State`, `Merge`, and `MergeState` forms retain the same size parameter.
`groupArrayArray(3)(arr)` concatenates array values in input order and limits the
flattened result to three elements. `array_concat_agg(arr)` is its SQL alias.
`groupArrayLast(3)(x)` retains the last three values in ClickHouse’s
ring-buffer order. Its state also records the number of input values.
`groupArraySorted(3)(x)` retains the three smallest values in ascending order.
Its bounded state supports conditional and merge combinators.
`groupArrayMovingSum(3)(x)` and `groupArrayMovingAvg(3)(x)` return moving sums and averages in input order. Omitting the window uses the full group size.
`groupArrayInsertAt('-', 5)(value, position)` places values at zero-based positions and fills gaps with `'-'`. The optional size also limits the result length.
`topK(3)(x)` returns the most frequent values using bounded approximate counts.
`topKWeighted(3)(x, weight)` uses integer weights. Both accept a load factor and
the optional `'counts'` argument, as in `topK(3, 4, 'counts')(x)`, to return
each item’s estimated count and error. Their states support conditional and
merge combinators.
`sumMap`, `minMap`, `maxMap`, and `avgMap` aggregate Map values by key.
`sumWithOverflowMap` retains the value width. The array forms of `sumMap`,
`minMap`, `maxMap`, and `sumMapWithOverflow` accept key and value arrays or a
tuple of arrays. Their states support merging and ClickHouse’s versioned
serialization. The array sum forms omit keys whose totals are zero.
The `Map` combinator also groups any supported aggregate by a final key
argument. For example, `argMaxMap(value, score, category)` selects a value
for each category, and `countMap(category)` counts each category.
`sumIfMap(value, condition, key)` creates a group for each key, while
`sumMapIf(value, key, condition)` selects rows before creating groups.
The `Distinct` combinator applies an aggregate to each unique argument tuple.
For example, `sumDistinct(value)` sums unique values, and
`argMaxDistinct(value, score)` keeps unique pairs. Combinator order matters.
`sumDistinctIf(value, condition)` filters before deduplication, while
`sumIfDistinct(value, condition)` includes the condition in the unique tuple.
Distinct states support `State`, `Merge`, and `MergeState` and can be exchanged
with ClickHouse through Native and RowBinary formats.
`Dynamic` and `Variant` aggregate states preserve null discriminators.
Functions including `groupArray`, `groupUniqArray`, `uniqExact`, and `topK`
retain these values when states are merged.
`GROUP BY ALL` derives grouping expressions from non-aggregate SELECT
expressions, including maximal non-aggregate subexpressions in mixed expressions.
The projection evaluates constant expressions separately from the grouping keys.
`ROLLUP`, `CUBE`, and `GROUPING SETS` produce subtotal rows; omitted keys use their
type defaults, and `GROUPING()` marks them in a `UInt64` bitmask.
Set `group_by_use_nulls = 1` to use nullable grouping keys and return `NULL`
for omitted scalar or tuple keys.
`WITH TOTALS` returns aggregate totals alongside grouped results. The query
result exposes them through its `totals` field, and Native clients receive a
separate Totals block. `totals_mode` controls how
`HAVING` and group limits affect those values. `totals_auto_threshold` sets
the passing-group ratio for `after_having_auto`. Group limits use
`max_rows_to_group_by` and `group_by_overflow_mode`.
Set `extremes = 1` to include minimum and maximum values for the returned
columns. The query result exposes them through `extremes.min` and
`extremes.max`. JSON envelopes include an `extremes` object, TSV and CSV
formats append the extrema after any totals, and Native clients receive a
separate Extremes block. Tuple extrema can depend on block boundaries, which
`max_block_size` helps control. Set operations can combine extrema from both
input branches.
`LIMIT n WITH TIES` extends the result through rows sharing the final
`ORDER BY` keys. `LIMIT n BY ALL` groups the limit by the non-aggregate
expressions in `SELECT`.
With positional arguments enabled, integer constants in `LIMIT n BY ALL` refer to SELECT positions.

`SELECT` supports `PREWHERE` for early row filtering. On direct MergeTree scans,
ClickHouse reads PREWHERE columns first. Only granules with matching rows
require the remaining columns. Matching rows continue through `WHERE` and
projection. `COLUMNS('pattern')` expands matching visible columns.
`PREWHERE`, `WHERE`, `HAVING`, and `QUALIFY` accept `Bool`, integers through
64 bits, and floating-point values, including their `Nullable` and
`LowCardinality` forms. `HAVING` filters before window evaluation and can also
filter ungrouped rows.
`* EXCEPT(...)` omits columns, `* REPLACE(expression AS column)` substitutes
selected values, and `* APPLY(function)` applies a function to each selected
column. `SELECT` supports `INNER`, `LEFT`, `RIGHT`, `FULL`, `CROSS`, and
`ASOF` joins, plus `ALL`, `ANY`, `SEMI`, and `ANTI` strictness where supported,
`NATURAL` joins, table aliases, qualified columns, and `ON` or `USING` conditions. Omitted
strictness uses `ALL`, and strictness may appear before or after the join
direction. `INNER ANY` returns one row per matching key by default, while
`LEFT ANY` selects at most one right-side match per left row. `RIGHT ANY`
selects at most one left-side match per right row. `LEFT` and `RIGHT` `SEMI`
joins keep matching rows from the chosen side, while `ANTI` joins keep unmatched
rows. Both sides remain available to the projection.
`NATURAL JOIN` uses every column name shared by the visible left and right
sources as a join key, and shared columns appear once in `SELECT *`. When the
column names are disjoint, the join uses a cross-product condition.
Join keys support common types for numeric values, enums, IPv4 addresses, strings,
and their array and tuple elements. Matching joins can use an accurate integer
subtype for signed and unsigned keys. Values within its range participate in the
match, and `USING` exposes the resulting key type.
`ASOF JOIN` and `ASOF LEFT JOIN` use one or more equality keys and one numeric,
`Date`, `Date32`, `DateTime`, or `DateTime64` inequality to select the nearest
matching right row. `USING(k,t)` compares `k` for equality and selects the
nearest `t` at or before the left value. `ON` also supports computed keys and
either inequality direction. Simple equality conditions can use a hash lookup,
while general `ON` expressions are
evaluated against candidate row pairs. Duplicate matches are preserved, `NULL`
join keys remain unmatched, and `USING` columns appear once in `SELECT *`.
`ASOF` ties
select the first right row in input order. Unmatched outer-join columns use
ClickHouse's default value for their data type.

`numbers(N)`, `numbers(N, M)`, and `numbers(N, M, S)` generate a `UInt64`
`number` column with a bounded range and optional step. The unbounded `numbers()`
form supports finite-limit queries. Arguments can be constant numeric expressions,
including `WITH` aliases and typed query parameters. `numbers_mt` uses the same
range syntax, and `zeros` and `zeros_mt` generate a `UInt8` `zero` column.
Numeric comparisons, `BETWEEN`, and `IN` can narrow generated ranges. A bounded
filter such as `numbers() WHERE number BETWEEN 100 AND 105` can supply
its own stopping point, so `LIMIT` is optional. Simple `count()`, `sum()`, `min()`, and `max()` queries calculate
proven ranges directly, including stepped and descending series.
The zero generators accept an unsigned length. `zeros()` and `zeros(0)` both
produce an unbounded stream that can be used with a finite `LIMIT`.

### Random tables

`generateRandom` creates a stream with a supplied structure or a generated one.
Use a seed to reproduce a stream and a `LIMIT` to select a finite portion.
The optional arguments after the structure are the seed, maximum string length,
and maximum array length. The structure can be omitted.

```sql
SELECT * FROM generateRandom('id UInt64, tags Array(String)', 7, 8, 3) LIMIT 5;
SELECT * FROM generateRandom(generateRandomStructure(3, 7), 7) LIMIT 2;
DESCRIBE generateRandom(7);
```

The table function accepts `null_ratio`, `max_json_depth`, and
`max_json_keys_per_object` in its final `SETTINGS` argument. The defaults are
`0.0625`, `3`, and `8` respectively.

```sql
SELECT * FROM generateRandom(
  'value Nullable(UInt32), document JSON', 7,
  SETTINGS null_ratio = 0.2, max_json_depth = 2, max_json_keys_per_object = 4
) LIMIT 5;
```

The `GenerateRandom` engine stores a reusable table definition. Each read
generates rows from the configured seed. Use a finite `LIMIT` to select rows.

```sql
CREATE TABLE sample_data (id UInt64, value Nullable(String))
ENGINE = GenerateRandom(7, 8, 3) SETTINGS null_ratio = 0.2;
SELECT * FROM sample_data LIMIT 5;
```

Random streams can also serve as the left side of a join with a finite `LIMIT`.

```sql
SELECT r.id, n.number
FROM generateRandom('id UInt64', 7) AS r
CROSS JOIN numbers(3) AS n
LIMIT 5;
```

`generate_series(start, stop[, step])` produces an inclusive `UInt64`
`generate_series` column. The step defaults to 1 and can be negative to generate
a descending series. `generateSeries` is an equivalent spelling.

`VALUES(1, 2, 3)`, `VALUES((1, 'sample-1'), (2, 'sample-2'))`, and
`(VALUES (1, 'sample-1'), (2, 'sample-2'))` provide inline row sources for `FROM` and
`JOIN`. Columns use `c1`, `c2`, and subsequent names by default. A schema such
as `VALUES('id UInt64, name String', (1, 'sample-1'))` declares column names and types.
Parenthesized SQL row sources also support alias lists such as
`AS people(id, name)`.

`ARRAY JOIN` expands arrays in parallel by position. An alias names the expanded
element while preserving the source array. By default, the source column
name refers to the expanded element. `LEFT ARRAY JOIN` keeps rows with empty
arrays and supplies the element type's default value.

Higher-order array functions accept named lambdas such as `x -> x * 2` and
multi-parameter lambdas such as `(x, y) -> x + y`. `arrayMap` transforms array
elements, `arrayFilter` keeps matching elements from its first array, and
`arrayExists`, `arrayAll`, and `arrayCount` summarize predicate results. These
functions accept multiple arrays of equal length and pair their elements by
position. `arrayExists`, `arrayAll`, and `arrayCount` also accept a single array
argument and use each element as the predicate value.
`arrayFold((acc, x) -> acc + x, [1, 2, 3], toUInt64(0))` carries an accumulator
across the array. Multiple arrays can be supplied before the initial value.
`arrayReduce('sum', [1, 2, 3])` applies an aggregate to array elements. Multiple
arrays pair values by position, and parameterized aggregates are supported.
The `Array` aggregate combinator combines elements across rows, as in
`sumArray(values)`. Use `sumArrayIf(values, condition)` to select rows or
`sumIfArray(values, conditions)` to select individual elements. `State`, `Merge`,
and `MergeState` work with these aggregate states in storage.
The `ForEach` combinator aggregates corresponding array positions across rows.
For example, `sumForEach(values)` returns one sum per position. Arrays can
have different lengths across rows, and multiple arrays in the same row pair
their elements by position.
For scalar results, `sumOrNull(value)` and `sumOrDefault(value)` select the
result for empty input. These combinators also compose with `If`, `Array`,
`ForEach`, and `Map` and support aggregate states.

`WITH name AS (SELECT ...)` defines a named query source, and parenthesized
queries can be used directly in `FROM` and `JOIN`. Regular CTE references rerun
their defining query, matching ClickHouse's default behavior.
`WITH RECURSIVE` combines an initial query with a `UNION ALL` term that reads
the preceding batch. It is useful for sequences, hierarchies, and graph traversal.
The `max_recursive_cte_evaluation_depth` setting controls the number of recursive
steps, and `recursive_cte_max_steps_in_type_inference` controls type widening.

`WITH name AS MATERIALIZED (SELECT ...)` can share a result across references
in the same query block when `enable_materialized_cte=1` is set. Nonrecursive
helpers can also be reused across recursive steps. The default setting expands
these definitions like regular CTEs.

```sql
WITH RECURSIVE sequence AS (
  SELECT 1 AS n
  UNION ALL
  SELECT n + 1 FROM sequence WHERE n < 5
)
SELECT n FROM sequence ORDER BY n
```

`WITH expression AS name` defines a reusable expression alias that is available
through nested SELECT queries.

Scalar and tuple `IN (...)` and `NOT IN (...)` expressions accept value lists.
Tuple membership also supports multi-column subqueries, pairing each selected
column with the corresponding tuple element. Subqueries can also supply arrays,
tuples, or Variant values. Scalar sets with matching types are reused across rows.

`CASE WHEN ... THEN ... ELSE ... END` and `CASE expression WHEN ... THEN ...`
evaluate branches in order and return the first matching result. Omitting `ELSE`
sets the fallback result to `NULL`.
The `if(condition, then, else)` and `multiIf(condition, value, ..., else)`
functions provide the corresponding ClickHouse conditional forms. Conditions
are evaluated in order, `NULL` conditions select the next branch, and the
selected value is converted to the common type inferred from all result branches.
`coalesce` and `ifNull` return the first available non-`NULL` value, while
`nullIf` turns matching values into `NULL`. `greatest` and `least` compare their
arguments and ignore `NULL` values; `isNotNull()` complements `isNull()` for
NULL checks. The `least_greatest_legacy_null_behavior` setting returns `NULL`
when any argument is `NULL`. Two numeric arguments use ClickHouse's numeric
promotion rules, including exact Decimal comparisons and mixed signed integers.
`clamp(value, min, max)` restricts comparable values to the inclusive bounds
and checks that the minimum is at most the maximum.
`sign` returns the sign of a number, and `factorial` calculates factorials for
integers through 20. `isNullable` checks a value's type, `isZeroOrNull` checks
numeric zero and `NULL`, and `ifNotFinite` supplies a fallback for nonfinite
values and `NULL`.
`firstNonDefault` selects the first value that differs from its type's default,
including nullable and structured values.
`hypot(x, y)` calculates the length of a two-dimensional vector across a wide
range of numeric and Decimal values.

Numeric rounding supports `round`, `roundBankers`, `floor`, `ceil`/`ceiling`,
and `trunc`/`truncate`, with an optional decimal position that can be negative.
Results keep the input numeric type, including exact `Decimal` values. `round`
uses ties-to-even for Float values and ties away from zero for integers and
Decimals; `roundBankers` uses ties-to-even for every supported numeric type.

`roundDown(x, boundaries)` selects the closest boundary at or below a value,
using the smallest boundary for values below the range. `roundToExp2` rounds
to a power of two. `roundAge` and `roundDuration` group values into common
age and duration ranges.

```sql
SELECT roundDown(17, [1, 10, 20]), roundToExp2(100), roundAge(27), roundDuration(95);
```

`sqr` squares a number with ClickHouse's multiplication type promotion.
`avg2` and `midpoint` calculate the mean of numeric or temporal values and
skip NULL arguments. Integer results truncate toward zero. `min2` and
`max2` return Float64 values. `divideExact` performs checked integer division
through 256 bits, and `divideOrNull` returns NULL for a zero divisor.
The `sql_compatible_division_for_integers` setting records checked division
in newly submitted expressions and stored definitions.

```sql
SELECT sqr(toInt8(-20)), midpoint(1, 2, 6), divideExact(toInt64(10), -3);
SELECT 5 / 2 SETTINGS sql_compatible_division_for_integers = 1;
```

Core mathematical functions include trigonometric and hyperbolic functions,
`sqrt`, `cbrt`, `exp`, `exp2`, `exp10`, `ln`/`log`, `log2`, `log10`, `log1p`,
`pow`/`power`, `atan2`, `degrees`, `radians`, `e()`, and `pi()`. Most return
`Float64`. Functions such as `exp`, `log`, and `tanh` preserve `Float32` inputs.
`NULL` arguments propagate to the result.

`erf` and `erfc` compute the error function and its complement. `tgamma` and
`lgamma` compute the gamma function and the logarithm of its absolute value.
These functions return `Float64`. `sigmoid`, `intExp2`, `intExp10`, `isPrime`,
and `isProbablePrime` provide additional numeric operations. The optional second
argument to `isProbablePrime` sets the number of rounds.

`widthBucket(value, low, high, count)` assigns values to equal-width buckets.
The lower bound is inclusive and the upper bound is exclusive. Values outside
the range receive bucket `0` or `count + 1`.

```sql
SELECT erf(1), tgamma(0.5), isProbablePrime(toUInt128(97), 5);
SELECT widthBucket(7, 0, 10, 5);
```

`BFloat16` stores the upper 16 bits of a Float32 value. Use
`toBFloat16`, `toBFloat16OrNull`, or `toBFloat16OrZero` for conversion.
The type works in arrays, tuples, nullable columns, and supported aggregate
states. Native and RowBinary formats preserve its two-byte representation.

Vector functions accept numeric arrays or tuples. `L1Norm`, `L2Norm`,
`L2SquaredNorm`, `LinfNorm`, and `LpNorm` compute vector lengths.
`L2Distance([3, 4], [0, 0])` returns `5`, and `dotProduct`,
`cosineDistance`, and the corresponding distance functions compare vectors.
`L1Normalize`, `L2Normalize`, `LinfNormalize`, and `LpNormalize` return
normalized vectors. The `Lp` functions accept a constant power of at least one.
`normL2`, `distanceL2`, and `normalizeL2` are also available as aliases.

`BETWEEN` and `NOT BETWEEN` include both bounds. `LIKE` and `NOT LIKE` support
`%` and `_` wildcards; `ILIKE` applies case-insensitive matching. An `ESCAPE`
character can mark literal wildcard characters in a pattern.

Uncorrelated scalar subqueries can provide scalar or compound values in
projections and expressions. Empty results produce `NULL` for types that
support `Nullable`. Arrays, maps, variants, and dynamic values require one
row. Multiple rows raise a scalar subquery cardinality error.

`EXISTS` and `NOT EXISTS` check whether an uncorrelated subquery returns any
rows, independent of its selected columns. They return `UInt8` values `1` and
`0` and work in projections and filters.

Window functions include `row_number()`, `rank()`, `dense_rank()`,
`percent_rank()`, `cume_dist()`, and `ntile()`,
`lag`/`lead`, `lagInFrame`/`leadInFrame`, `first_value`, `last_value`,
`nth_value`, and aggregate functions such as `sum`, `count`, `avg`, `min`, and
`max` over an ungrouped `SELECT`. `PARTITION BY` creates independent windows,
and `ORDER BY` defines their row order. Aggregate and frame navigation functions
support `ROWS` frames with bounded row offsets, `GROUPS` frames with bounded
peer-group offsets, and `RANGE` frames with numeric distances and `INTERVAL`
offsets for `Date`, `Date32`, and `DateTime` order keys.
Frame offsets accept constant integer expressions, aliases, and typed query
parameters. Numeric `RANGE` offsets follow the order key's type and precision,
including Boolean and enum keys.
`WINDOW name AS (...)` defines reusable partition, ordering, and frame
specifications that window functions reference with `OVER name`.
Use `countIf`, `sumIf` and `avgIf` to filter contributions inside each frame.
For example, `sumIf(cents, paid) OVER (ORDER BY id ROWS 2 PRECEDING)` adds
the paid amounts among the current row and the previous two rows. Unpaid
rows still occupy their positions in the frame.

To find the largest paid order and count distinct paying customers in the
last 100 orders, use the same frame for both aggregates. Include a unique
order key so that orders with the same timestamp have a consistent order.

```sql
SELECT order_id,
       argMaxIf(order_id, cents, paid) OVER recent AS largest_paid_order_id,
       uniqExactIf(customer_id, paid) OVER recent AS paying_customers
FROM orders
WINDOW recent AS (ORDER BY created_at, order_id ROWS 99 PRECEDING);
```

For supported types, `minIf`, `maxIf`, `argMinIf`, `argMaxIf`, `any`, `anyLast`,
`anyIf`, `anyLastIf`, `uniqExact` and `uniqExactIf` reuse work as the frame
moves forward. Each input expression runs over the whole partition, so an
error can surface even for a row outside the frame. After building, run
`node scripts/benchmark-windows.mjs 4096 1024` to check sampled results and
time five runs over 4,096 rows with a 1,024-row window after two warmups.

The default frame is peer aware: `RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`.
`first_value` and `last_value` skip `NULL` values by default and accept
`RESPECT NULLS` to include them.
`nth_value` selects a physical row in the frame, including its `NULL` value.
`lag` and `lead` navigate the full partition, while `lagInFrame` and
`leadInFrame` use the specified frame. `ntile` accepts a constant unsigned
bucket count and uses the full partition.
`QUALIFY` filters results after window evaluation and can refer to projected
window aliases.

`LIMIT n BY expressions` keeps up to `n` ordered rows for each key combination.
It supports per-key offsets and works alongside a global `LIMIT`.

`ORDER BY expression WITH FILL` generates missing numeric and date/time keys.
`FROM`, `TO`, and `STEP` set the fill range and interval; `STALENESS` limits how
far a gap is filled after each source row. Multiple fill keys follow the
`ORDER BY` prefix, and generated rows receive each selected column's default
value. `INTERPOLATE` repeats the previous output value for selected columns or
evaluates an expression against that previous row:

```sql
SELECT minute, count, running_count
FROM metrics
ORDER BY minute WITH FILL FROM 0 TO 60 STEP 1
INTERPOLATE (running_count AS running_count + count);
```

Fill rows are produced before `LIMIT BY`, `LIMIT`, and `OFFSET` are applied.

`UNION` combines query results, `INTERSECT` retains rows present on both sides,
and `EXCEPT` keeps rows from the left query that are absent on the right.
`INTERSECT` and `EXCEPT` use `ALL` semantics by default, preserving row
multiplicity; specify `DISTINCT` to return unique rows. `INTERSECT` binds before
`UNION` and `EXCEPT`. Result columns use a common type, including `Variant`
when a single type would lose information and `use_variant_as_common_type`
is enabled. Parentheses group set queries, and each branch can use its own
`WITH` clause.

Maps use ordered pairs so repeated keys remain available. String-key maps also
accept JSON objects for convenient insertion:

```sql
CREATE TABLE analytics.sessions
(
  user_id UInt64,
  attributes Map(String, String)
)
ENGINE = MergeTree
ORDER BY user_id;

INSERT INTO analytics.sessions VALUES
  (1, {'region': 'eu', 'plan': 'pro'});

SELECT
  attributes['region'],
  attributes.keys,
  attributes.values,
  mapKeys(attributes),
  mapValues(attributes),
  mapContains(attributes, 'plan')
FROM analytics.sessions;
```

`ReplacingMergeTree` uses the `ORDER BY` values as its deduplication key.
Merges retain the greatest configured version, or the latest inserted row when
you omit the version column. `SELECT ... FINAL` returns the deduplicated view.
An
optional `UInt8` deleted column records versioned tombstones and hides them from
`FINAL` results.

`SummingMergeTree` combines rows with matching `ORDER BY` values during merges.
By default it sums numeric columns outside the ordering key; an engine argument
can name the numeric columns to sum. `SELECT ... FINAL` combines matching keys
across partitions by default. Set `do_not_merge_across_partitions_select_final=1`
to process each partition separately. Inserts and storage merges remove
rows whose summed numeric columns have their default values. The
`optimize_on_insert` setting controls merging within each inserted block.

`AggregatingMergeTree` combines rows that share an ordering key within each
partition. `SimpleAggregateFunction` columns store regular values that merge with
`sum`, `sumWithOverflow`, `min`, `max`, `any`, `anyLast`, `groupArrayArray`, or a bitwise aggregate; dimensions that identify an aggregated
row belong in the ordering key. `-SimpleState` combinators such as
`sumSimpleState` produce these values from grouped queries.
`AggregateFunction` columns store opaque states built by aggregate `-State`
combinators. `-Merge` finalizes grouped states, while `-MergeState` combines them
for another aggregation step. Count, sum, average, min/max, conditional,
selection, collection, and exact distinct aggregates support state construction
and merging, including conditional forms such as `minIfState` and
`minIfMerge`. An outer `If` can also filter inputs to `-State`, `-Merge`,
`-MergeState`, and `-SimpleState`, as in `sumStateIf(value, condition)` and
`sumMergeIf(state, condition)`. Nullable inputs retain their ClickHouse state
encoding. `toLowCardinality(value)` constructs dictionary-typed expressions;
aggregate state signatures use the underlying value type.

`groupConcat` joins values using an optional delimiter. Use
`groupConcat(', ', 3)(value)` to limit the number of values, or
`groupConcat(value, ', ')` to join all values with a delimiter.
`group_concat` and `string_agg` are aliases. The aggregate supports
conditional aggregation and ClickHouse-compatible state merging.

`retention` accepts 2 to 32 UInt8 conditions and returns an array of flags.
The first flag records whether the first condition occurred. Each subsequent
flag records whether both the first condition and that condition occurred
within the group. Retention states merge by combining their recorded events.

`windowFunnel(window)(timestamp, condition, ...)` finds the longest ordered
prefix of up to 32 events within a time window. It supports `strict_order`,
`strict_increase`, `strict_deduplication`, `strict_once`, and `allow_reentry`.
Funnel states support merging and ClickHouse binary serialization.

`sequenceMatch`, `sequenceCount`, and `sequenceMatchEvents` match ordered
events using patterns such as `(?1).*(?2)` and time conditions such as
`(?t<=10)`. They support unsigned and date/time timestamps, conditional
aggregation, and mergeable ClickHouse-compatible states.

`simpleLinearRegression(x, y)` returns the slope and intercept of a least-squares
fit as `(k, b)`. It supports numeric inputs, conditional aggregation, and merging
ClickHouse-compatible states.

`timeSeriesGroupArray` sorts samples by timestamp and keeps the greatest value
at each timestamp. `timeSeriesLastTwoSamples` returns the two latest distinct
timestamps in descending order.

`timeSeriesFirstToGrid`, `timeSeriesLastToGrid`, and `timeSeriesPresentToGrid`
evaluate samples on a regular grid. `timeSeriesTimestampOfFirstToGrid` and
`timeSeriesTimestampOfLastToGrid` return the corresponding timestamps. Each
window includes its right endpoint and excludes its left endpoint. The grid
aggregates accept individual samples, timestamp and value arrays, or arrays of
tuples, and support merging ClickHouse-compatible states.

`timeSeriesInstantRateToGrid` and `timeSeriesInstantDeltaToGrid` use the two
latest distinct timestamps in each window. `timeSeriesRateToGrid`,
`timeSeriesDeltaToGrid`, and `timeSeriesIncreaseToGrid` extrapolate across the
window. Rate and increase account for counter resets.

Grid statistics include count, sum, average, minimum, maximum, changes, resets,
standard deviation, variance, quantiles, and median absolute deviation. The
timestamp-of-minimum and timestamp-of-maximum functions return the latest
matching timestamp. `timeSeriesDerivToGrid`, `timeSeriesPredictLinearToGrid`,
and `timeSeriesLinearRegressionToGrid` fit a line within each window.
`timeSeriesQuantileToGrid` accepts one quantile level or an array of levels
matching the grid size. Its merged states retain the quantile levels.

Enable these preview aggregates with `enable_time_series_aggregate_functions=1`.

```sql
SELECT timeSeriesFirstToGrid(10, 14, 2, 3)(toUInt32(number), toFloat64(number))
FROM numbers(15)
SETTINGS enable_time_series_aggregate_functions = 1;
```

`groupBitmap` counts distinct integers and builds portable bitmap states.
`groupBitmapAnd`, `groupBitmapOr`, and `groupBitmapXor` combine those states.
Use `bitmapBuild` and `bitmapToArray` to work with integer arrays, and
`bitmapAnd`, `bitmapOr`, `bitmapXor`, and `bitmapAndnot` for set operations.
Cardinality, membership, subset, and value transformation functions are
available for both small sets and Roaring bitmaps.

`quantile` and `quantiles` use a bounded reservoir of up to 8,192 values.
They support interpolation, conditional aggregation, windows, and mergeable
ClickHouse-compatible states. The `median` alias uses the singular form.
Decimal and DateTime64 interpolation preserves their stored precision.

`quantileDeterministic` and `quantilesDeterministic` estimate quantiles using
an unsigned determinator to select a reproducible reservoir. They support numeric
values, Date, and DateTime, as well as conditional aggregation and mergeable
ClickHouse-compatible states. `medianDeterministic` is the singular alias.
State version 1 preserves the sampling degree when distributed states merge.

`quantileBFloat16` and `quantilesBFloat16` estimate quantiles with a sparse
BFloat16 histogram. Their `Weighted` forms accept unsigned weights, and
`medianBFloat16` and `medianBFloat16Weighted` are the singular aliases.
Numeric inputs return Float64 values, while Date and DateTime retain their
types. Histogram states support merging and ClickHouse-compatible serialization.

`quantilePrometheusHistogram` and `quantilesPrometheusHistogram` interpolate
between cumulative histogram buckets. Supply floating-point upper bounds and
unsigned or floating-point cumulative counts, including a positive-infinity
bucket. The result retains the upper-bound type. States support merging and
ClickHouse-compatible serialization.

`quantileDD` and `quantilesDD` estimate quantiles with a logarithmic DDSketch.
The first parameter sets relative accuracy, followed by the requested levels.
Numeric values, Date, and DateTime are supported. `medianDD` is the singular
alias. States can be merged at a requested accuracy and exchanged with
ClickHouse through RowBinary and the native protocol.

`quantileGK` and `quantilesGK` use a Greenwald–Khanna summary. Their first
parameter sets accuracy as a positive integer, followed by the requested
levels. The result retains the input type, including decimals and DateTime64.
`medianGK` is the singular alias. Summaries support conditional aggregation
and ClickHouse-compatible state merging.

`quantileInterpolatedWeighted` and `quantilesInterpolatedWeighted` interpolate
between values using their unsigned weights. Their results retain the input
type, including decimals and date-time values. `medianInterpolatedWeighted`
is the singular alias. Their states support merging and native exchange.

`quantileTiming` and `quantilesTiming` calculate quantiles for timing values
with a compact, deterministic histogram. Their `Weighted` forms accept unsigned
weights. The `medianTiming` and `medianTimingWeighted` aliases use the singular
forms. Values above 30,000 are capped, and larger groups use 16-unit bins above
1,023. Their mergeable states support ClickHouse-compatible serialization.

`quantileTDigest` and `quantilesTDigest` estimate quantiles with a compact
t-digest. The `Weighted` forms accept unsigned weights. Numeric inputs return
Float32 values, while Date and DateTime inputs retain their types. The
`medianTDigest` and `medianTDigestWeighted` aliases use the singular forms.
Their states support conditional aggregation, merging, and ClickHouse-compatible
serialization.

`quantileExact` and `quantilesExact` calculate exact order statistics for
numeric and date values. Levels range from 0 to 1. Their states support
`If`, `State`, `Merge`, and `MergeState`, and can be merged at different
levels. The plural form returns levels in the requested order. Floating-point
NaNs are skipped. The `Low` and `High` variants select the lower or upper
median at level 0.5. `Inclusive` and `Exclusive` interpolate and return
Float64 values for supported numeric and date types. Exclusive levels must be
strictly between 0 and 1 when values are present.

`quantileExactWeighted` and `quantilesExactWeighted` accept an unsigned
weight for each value. They support conditional aggregation and mergeable
states, including releveling between singular and plural forms.

The `WeightedInterpolated` variants interpolate between weighted ranks.
Numeric inputs return Float64, while decimal and date inputs retain their
declared result types.

The `medianExact`, `medianExactLow`, `medianExactHigh`, and weighted
median aliases use the corresponding exact-quantile functions.
`varPop`, `varSamp`, `stddevPop`, and `stddevSamp` calculate population and
sample statistics. Their `Stable` variants use incremental moments for improved
numerical accuracy. `covarPop`, `covarSamp`, and `corr` also provide stable
variants. These functions support conditional aggregation, window queries, and
mergeable ClickHouse-compatible states. The SQL aliases include `VAR_POP`,
`VAR_SAMP`, `STD`, `STDDEV`, `STDDEV_POP`, `STDDEV_SAMP`, `COVAR_POP`, and
`COVAR_SAMP`.

Aggregate states persist in MergeTree parts and round-trip through
Native, RowBinary, and text formats. Text formats show opaque state bytes as
`0x`-prefixed hexadecimal values.
`anyHeavy` selects a frequently occurring value using a mergeable heavy-hitter
state. Its `If`, `State`, `Merge`, and `MergeState` combinators support
conditional and distributed aggregation.
`SELECT ... FINAL` returns the combined values before background merges complete.

```sql
CREATE TABLE analytics.daily_events
(
  day Date,
  region String,
  event_count SimpleAggregateFunction(sum, UInt64),
  max_latency SimpleAggregateFunction(max, Float64)
)
ENGINE = AggregatingMergeTree()
ORDER BY (day, region);

INSERT INTO analytics.daily_events VALUES
  ('2026-12-14', 'region-a', 12, 45.5),
  ('2026-12-14', 'region-a', 8, 61.2);

SELECT day, region, sum(event_count), max(max_latency)
FROM analytics.daily_events
GROUP BY day, region;
```

```sql
CREATE TABLE analytics.daily_states
(
  day Date,
  region String,
  event_count AggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree()
ORDER BY (day, region);

INSERT INTO analytics.daily_states
SELECT day, region, sumState(events)
FROM analytics.raw_events
GROUP BY day, region;

SELECT day, region, sumMerge(event_count)
FROM analytics.daily_states
GROUP BY day, region;
```

`CollapsingMergeTree(Sign)` stores signed row changes with an `Int8` sign column.
Use `1` for a state row and `-1` for its cancellation. Rows with matching
`ORDER BY` values collapse during merges, and `SELECT ... FINAL` returns the
active state for each key.

`VersionedCollapsingMergeTree(Sign, Version)` adds a supported integer or date/time
version column. Rows with matching sorting keys and versions pair by opposite
sign, so cancellation works across insertion order. ClickHouse adds `Version` to
the sorting key if the key omits it.

`CoalescingMergeTree` combines partial row updates during merges by keeping the
latest non-`NULL` value in each selected column. By default it coalesces every
non-key stored column; an optional engine argument can select specific columns.
`SELECT ... FINAL` applies coalescing at query time.

`Memory` stores uncompressed rows in RAM and reads them in insertion order. Table
metadata persists on disk, and rows start empty after a process restart. Its
`min_rows_to_keep` and `max_rows_to_keep` settings retain whole insert blocks,
evicting the oldest blocks after the maximum is exceeded while respecting the
minimum row count. A maximum of `0` leaves retention uncapped.

```sql
CREATE TABLE analytics.recent_events
(
  event_id UInt64,
  action String
)
ENGINE = Memory
SETTINGS min_rows_to_keep = 100, max_rows_to_keep = 1000;
```

```sql
CREATE DATABASE analytics;
CREATE TABLE analytics.events
(
  event_date Date,
  event_time DateTime,
  user_id UInt64,
  action String,
  value Float64
)
ENGINE = MergeTree
ORDER BY (event_time, user_id)
PRIMARY KEY event_time;

INSERT INTO analytics.events VALUES
  ('2025-10-09', '2025-10-09 08:53:20', 9007199254740993, 'purchase', 18.5),
  ('2025-10-09', '2025-10-09 08:53:21', 7, 'view', 1.0);

SELECT action, count() AS events, sum(value) AS total_value
FROM analytics.events
GROUP BY action
ORDER BY action;

SELECT DISTINCT action FROM analytics.events ORDER BY action;
SELECT action, value FROM analytics.events
PREWHERE user_id = 7
WHERE value > 10;

CREATE TABLE analytics.tuple_events
(
  event_id UInt64,
  payload Tuple(action String, user_id UInt64)
)
ENGINE = MergeTree
ORDER BY event_id;
INSERT INTO analytics.tuple_events VALUES (1, ('purchase', 9007199254740993));
SELECT tupleElement(payload, 'action') AS action,
  tupleElement(payload, 'user_id') AS user_id
FROM analytics.tuple_events;
SELECT tupleElement(tuple(1, 'a'), 2), toTypeName(tuple(1, 'a'));

SELECT number FROM numbers(5) ORDER BY number;
SELECT number FROM numbers(10, 20, 2) LIMIT 3;
SELECT number FROM numbers() WHERE number >= 100 LIMIT 3;
SELECT number FROM numbers(10) WHERE number BETWEEN 3 AND 6;
SELECT number FROM numbers(10) WHERE number NOT BETWEEN 3 AND 6;
SELECT '50%off' LIKE '50#%off' ESCAPE '#';
SELECT arrayEnumerate([10, 20]), arrayElement([10, 20], 2), has(['click', 'purchase'], 'click');
SELECT arrayMap(x -> x * 2, [1, 2, 3]), arrayFilter(x -> x > 1, [1, 2, 3]);
SELECT arrayMap((x, y) -> x + y, [1, 2], [3, 4]), arrayExists(x -> x = 3, [1, 2, 3]);
SELECT arrayAll(x -> x > 0, [1, 2, 3]), arrayCount([0, 1, 2]);
SELECT number FROM numbers(10) WHERE number IN (1, 3, 5);
SELECT number FROM numbers(10) WHERE number NOT IN (SELECT number FROM numbers(3));
SELECT number FROM numbers(10) WHERE (number, number % 2) IN ((1, 1), (2, 0));
SELECT number FROM numbers(10)
  WHERE (number, number % 2) IN (SELECT number, number % 2 FROM numbers(3));
SELECT number,
  CASE WHEN number % 2 = 0 THEN 'even' ELSE 'odd' END AS parity
FROM numbers(4);
SELECT number,
  CASE number WHEN 0 THEN 'zero' WHEN 1 THEN 'one' ELSE 'other' END AS label
FROM numbers(3);
SELECT number, (SELECT max(number) FROM numbers(5)) AS maximum FROM numbers(3);
SELECT EXISTS(SELECT number FROM numbers(2)) AS has_rows;
SELECT number FROM numbers(10) WHERE NOT EXISTS(SELECT number FROM numbers(0));
SELECT number, number % 3 AS bucket FROM numbers(10) ORDER BY number LIMIT 2 BY bucket;
SELECT number, number % 3 AS bucket FROM numbers(10) ORDER BY number LIMIT 1, 2 BY bucket LIMIT 5;
SELECT number, number % 3 AS bucket,
  row_number() OVER (PARTITION BY bucket ORDER BY number) AS position,
  rank() OVER (ORDER BY bucket) AS bucket_rank,
  dense_rank() OVER (ORDER BY bucket) AS bucket_dense_rank
FROM numbers(8);

SELECT number, number % 3 AS bucket,
  row_number() OVER (PARTITION BY bucket ORDER BY number) AS position
FROM numbers(8)
QUALIFY position <= 2
ORDER BY bucket, position;

WITH action_counts AS (
  SELECT action, count() AS event_count
  FROM analytics.events
  GROUP BY action
)
SELECT action, event_count FROM action_counts ORDER BY action;

SELECT number
FROM (SELECT number FROM numbers(10)) AS generated
WHERE number >= 8;

SELECT action, sum(value) AS total_value
FROM analytics.events
GROUP BY action
HAVING total_value > 10
ORDER BY total_value;

SELECT action FROM analytics.events WHERE user_id = 7
UNION DISTINCT
SELECT action FROM analytics.events WHERE user_id = 7;

INSERT INTO analytics.event_rollup (action, events, total_value)
SELECT action, count(), sum(value)
FROM analytics.events
GROUP BY action;

UPDATE analytics.events SET value = value + 1 WHERE user_id = 7;
DELETE FROM analytics.events WHERE action = 'view';
ALTER TABLE analytics.events UPDATE action = 'purchase' WHERE user_id = 7;
ALTER TABLE analytics.events DELETE WHERE action = 'purchase';

CREATE TABLE analytics.latest_events
(
  event_id UInt64,
  version UInt64,
  deleted UInt8,
  action String
)
ENGINE = ReplacingMergeTree(version, deleted)
ORDER BY event_id;

INSERT INTO analytics.latest_events VALUES (1, 1, 0, 'view');
INSERT INTO analytics.latest_events VALUES (1, 2, 0, 'purchase');
SELECT event_id, action FROM analytics.latest_events FINAL;

CREATE TABLE analytics.daily_counts
(
  event_date Date,
  event_name String,
  events UInt64,
  revenue Float64
)
ENGINE = SummingMergeTree((events, revenue))
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, event_name);

INSERT INTO analytics.daily_counts VALUES
  ('2025-10-09', 'purchase', 2, 18.5),
  ('2025-10-09', 'purchase', 3, 27.0);
SELECT event_date, event_name, events, revenue FROM analytics.daily_counts FINAL;

CREATE TABLE analytics.account_changes
(
  account_id UInt64,
  balance Int64,
  sign Int8
)
ENGINE = CollapsingMergeTree(sign)
ORDER BY account_id;

INSERT INTO analytics.account_changes VALUES
  (42, 100, 1),
  (42, 100, -1),
  (42, 125, 1);
SELECT account_id, balance FROM analytics.account_changes FINAL;

CREATE TABLE analytics.versioned_account_changes
(
  account_id UInt64,
  balance Int64,
  sign Int8,
  version UInt64
)
ENGINE = VersionedCollapsingMergeTree(sign, version)
ORDER BY account_id;

INSERT INTO analytics.versioned_account_changes VALUES
  (42, 100, 1, 1),
  (42, 100, -1, 1),
  (42, 125, 1, 2);
SELECT account_id, balance, version
FROM analytics.versioned_account_changes FINAL;

CREATE TABLE analytics.device_state
(
  device_id UInt64,
  battery Nullable(UInt8),
  location Nullable(String)
)
ENGINE = CoalescingMergeTree
ORDER BY device_id;

INSERT INTO analytics.device_state VALUES (7, 82, NULL);
INSERT INTO analytics.device_state VALUES (7, NULL, 'site-a');
SELECT device_id, battery, location FROM analytics.device_state FINAL;

CREATE TABLE analytics.monthly_events
(
  event_date Date,
  event_id UInt64,
  action String
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, event_id);

INSERT INTO analytics.monthly_events VALUES
  ('2025-10-09', 1, 'purchase'),
  ('2025-11-02', 2, 'view');
ALTER TABLE analytics.monthly_events DROP PARTITION '202510';

CREATE TABLE analytics.event_tags
(
  event_id UInt64,
  tags Array(String),
  code_groups Array(Array(UInt8))
)
ENGINE = MergeTree
ORDER BY event_id;

INSERT INTO analytics.event_tags VALUES
  (1, ['click', 'purchase'], [[1, 2], [3]]),
  (2, [], []);

SELECT event_id, tags, tag
FROM analytics.event_tags
ARRAY JOIN tags AS tag;

SELECT event_id, tag
FROM analytics.event_tags
LEFT ARRAY JOIN tags AS tag;
```

`INSERT ... SELECT` uses the same query features as `SELECT`, including joins,
filters, aggregates, grouping, ordering, and limits. Result columns are written
to the listed destination columns in order; omitted destination columns use
their type defaults.
`INSERT ... VALUES` evaluates supported SQL expressions, including arithmetic
and scalar function calls. Expression interpretation defaults to `1` and can be
configured with the per-INSERT `input_format_values_interpret_expressions`
setting.
`INSERT ... RETURNING (SELECT ...)` evaluates its return query over the inserted
batch after generated `DEFAULT` and `MATERIALIZED` values are resolved. It works
with `VALUES`, `INSERT ... SELECT`, and supported `FORMAT` inputs, and preserves
the selected query's output format.

`UNION ALL` appends each branch's rows, while `UNION DISTINCT` keeps one row
for each projected value combination. Branch columns align by position, result
names come from the first branch, and compatible numeric and date/time types
are promoted. Each branch applies its own `ORDER BY` and `LIMIT`.

Filtered `UPDATE` rewrites affected MergeTree parts and publishes them atomically.
`DELETE FROM ... WHERE ...` publishes a row mask so new queries omit the
matching rows when the command completes.

`ALTER TABLE ... UPDATE/DELETE` queues a mutation for parts inserted before
the command. Mutations run in order and resume after a restart. Follow their
progress in `system.mutations`. Each completed part becomes visible as it is
published. Use `mutations_sync=1` to wait for the local
replica, `2` for all replicas, or `3` for active replicas. The default, `0`,
returns after queuing the mutation.

Mutation expressions can read part virtual columns such as `_part_offset` and
`_partition_id`. Part indexes and starting offsets are evaluated per part.

Scalar subqueries are evaluated when the mutation runs. Set
`mutations_execute_subqueries_on_initiator=1` to evaluate them when submitting
the mutation. Other subqueries use the data available when the mutation runs.
Set `mutations_execute_nondeterministic_on_initiator=1` to evaluate supported
constant functions such as `now()` when submitting the mutation. Replicated
tables accept nondeterministic expressions and deferred subqueries when
`allow_nondeterministic_mutations=1` is set.

Use `KILL MUTATION WHERE database = 'analytics' AND table = 'events' AND
mutation_id = 'mutation_3.txt'` to cancel a mutation. Add `TEST` to preview the
matching entries. Changes already published remain visible.
`KILL MUTATION ON CLUSTER` returns a status for each member and supports query
parameters. It requires global `ALTER` and `CLUSTER` privileges. Use
`distributed_ddl_output_mode` and `distributed_ddl_task_timeout` to control
result handling and waiting.

Column definitions and `ALTER TABLE ... ADD COLUMN` accept `DEFAULT expr`, with
an optional expression that uses the declared type's default value. Expressions
can use supported scalar functions and reference other table columns. Inserts
compute values for omitted columns and explicit `DEFAULT` values; `DESCRIBE TABLE`
reports each default expression. Adding a column with a default updates the
schema metadata, and reads of older parts calculate its values from the
expression until a merge stores them in the normal column files.

Column definitions also accept `MATERIALIZED` and `ALIAS`, each with an optional
expression that uses the declared type's default value. Inserts calculate
materialized values and store them with each part. Alias values are calculated
when queried and stay out of part files. Both column modes are available through
explicit column references and are omitted from `SELECT *` and implicit insert
column lists. `DESCRIBE TABLE` reports their column mode and expression.

`ALTER TABLE ... DROP COLUMN` removes a non-key column from the active schema.
`ALTER TABLE ... RENAME COLUMN` changes its logical name, updates computed
expression references, and keeps the existing part data available through the
new name. New parts and future rewrites use the current schema.

`ALTER TABLE ... MODIFY COLUMN name Type` and `ALTER TABLE ... ALTER COLUMN name TYPE Type`
convert stored values to the declared type and publish rewritten parts with the
updated schema. MODIFY COLUMN also accepts
`DEFAULT`, `MATERIALIZED`, `ALIAS`, and `CODEC` modifiers. Default-expression
changes update schema metadata, while stored type and codec changes rewrite the
active parts before the command completes. Type changes apply to columns outside
the ordering, primary, partition, and engine keys.

HTTP inserts accept `JSON` and `JSONCompact` envelopes, `JSONColumns`,
`JSONCompactColumns`, `JSONColumnsWithMetadata`, `JSONEachRow`, `JSONObjectEachRow`,
`JSONCompactEachRow`, its `WithNames` and `WithNamesAndTypes` variants, and
the corresponding `JSONCompactStringsEachRow` formats. `JSONAsString`,
`JSONAsObject`, `LineAsString`, `RawBLOB`, `Regexp`, `Template`, `CustomSeparated`,
`Form`, `Avro`, `BSONEachRow`, `MsgPack`, `Npy`, and `Buffers` are accepted as well.
HTTP inserts also accept `TSKV`, `TabSeparated`/`TSV`, `TabSeparatedWithNames`, and
`TabSeparatedWithNamesAndTypes`, plus `CSV`, `CSVWithNames`,
`CSVWithNamesAndTypes`, `RowBinary`, `RowBinaryWithNames`, and
`RowBinaryWithNamesAndTypes`, `Parquet`, `Arrow`, and `ArrowStream`. Binary rows support scalar, nullable, decimal, array,
tuple, map, and LowCardinality column values. Text headers map columns by name
and check types. Use `input_format_with_names_use_header`,
`input_format_with_types_use_header`, and `input_format_skip_unknown_fields`
to control text header handling. CSV recognizes matching
name/type headers. HTTP binary INSERTs take the RowBinary payload in the request
body while the INSERT query, including its FORMAT clause, is sent in the query
parameter. CSV results are available in all three formats as well.

The JSON column formats store each column as an array. Named columns are mapped
by name, and the metadata variant checks declared types against the destination.
`FORMAT Values` writes SQL tuple literals that can be used with `INSERT ... VALUES`.
Set `output_format_values_escape_quote_with_quote=1` to double quotes in string
literals and `output_format_decimal_trailing_zeros=1` to retain decimal scale.
`JSONObjectEachRow` uses generated row names by default. Set
`format_json_object_each_row_column_for_object_name` to a String or FixedString
column name to read and write object keys through that column. `TSKV` uses
escaped `name=value` fields separated by tabs.

Queries can be sent through the HTTP interface:

```sh
curl 'http://127.0.0.1:8123/?query=SELECT%201'
curl 'http://127.0.0.1:8123/?query=SELECT%20action%20FROM%20analytics.events%20FORMAT%20JSONEachRow'
```

For multipart uploads, set `<table>_structure` and `<table>_format` for each
file. The server reads binary formats such as RowBinary directly from the
uploaded bytes. To compress a response, send `Accept-Encoding` with the desired
encodings and quality weights. When combining compression options, decode HTTP
content encoding first, then ClickHouse blocks (`compress=1`), then the file
encoding selected by `compression`. The same order applies to streamed results.

Parquet uses `parquet-typescript` for reading and writing. Schema inference
reads the footer. Inserts decode the columns that match the target by name
and fill omitted columns with their defaults.
Use `input_format_parquet_case_insensitive_column_matching` and
`input_format_parquet_allow_missing_columns` to control name matching.
Parquet output supports `none`, `snappy`, `gzip`, `brotli`, `lz4`, and `zstd`
through `output_format_parquet_compression_method`.

Arrow supports both IPC files and streams. Use
`output_format_arrow_compression_method` to select `none`, `lz4_frame`, or
`zstd`, and `output_format_arrow_low_cardinality_as_dictionary` to write
LowCardinality columns as dictionaries. Arrow inserts also support
`input_format_arrow_case_insensitive_column_matching` and
`input_format_arrow_allow_missing_columns`.

```sh
curl -o events.parquet 'http://127.0.0.1:8123/?query=SELECT%20*%20FROM%20analytics.events%20FORMAT%20Parquet'
curl --data-binary @events.parquet 'http://127.0.0.1:8123/?query=INSERT%20INTO%20analytics.events%20FORMAT%20Parquet'
```

## Local file tables

Use `file()` to query and write files in `user_files_path`. The server defaults
to the `user_files` directory under its data directory. Set `user_files_path`
in the XML configuration or `CLICKHOUSE_USER_FILES_PATH` to choose another
directory. Access requires the global `FILE` privilege.

```sql
SELECT * FROM file('events.parquet');
SELECT * FROM file('events.csv', 'CSV', 'id UInt64, action String');
INSERT INTO FUNCTION file('events.parquet', 'Parquet', 'id UInt64, action String')
VALUES (1, 'view'), (2, 'click');
```

File paths can include `*`, `?`, `**`, and brace alternatives such as
`events_{1..3}.csv`. A list of paths is also supported for reads. The
`_file`, `_path`, `_size`, and `_time` columns provide file information.
Formats are inferred from extensions, and schemas can be supplied explicitly or
inferred from supported file contents. Compression can be selected by extension
or by the fourth argument, with `gzip`, `brotli`, `zstd`, `lz4`, and
`deflate` available. For appendable formats, each insert into a gzip, LZ4,
or Zstandard file writes a new compressed frame. Reads combine the frames in
order. Larger batches can improve the compression ratio by giving the encoder
more rows per frame. Set `engine_file_truncate_on_insert=1` to replace an
existing file during an insert.

## Inline format tables

Use `format()` to query a string as a table. Supply a format and structure
for typed input, or let the engine infer them from the data.

```sql
SELECT * FROM format(CSV, 'id UInt32, name String', $$1,sample-1
2,sample-3
$$);
SELECT * FROM format($${"id":1,"name":"sample-1"}
{"id":2,"name":"sample-3"}
$$);
```

## Merging tables

Create a read-only `Merge` table to keep a reusable schema over matching tables.

```sql
CREATE TABLE all_events ENGINE = Merge(currentDatabase(), '^events_');
SELECT id, _table FROM all_events WHERE _table = 'events_today';
CREATE TABLE selected_events (id UInt64)
ENGINE = Merge(REGEXP('^analytics_'), '^events_');
```

The schema is inferred at creation when columns are omitted. Matching tables
are discovered on each read, so newly created sources are included. Explicit
schemas can also be copied with `CREATE TABLE ... AS source ENGINE = Merge(...)`.

Use `merge()` to query tables whose names match a regular expression. Their
columns are combined by name and converted to a common type. Missing columns
use their type's default value. `_table` and `_database` identify each source.

```sql
SELECT id, _table FROM merge('^events_') WHERE _table = 'events_today';
SELECT count() FROM merge(REGEXP('^analytics_'), '^events_');
```

The current database is used by default. The first argument can also be a
database name or a `REGEXP()` expression. Table visibility and `SELECT`
privileges apply to the matched tables.

## Input tables

Use `input()` in an `INSERT SELECT` to transform incoming rows before storing
them. Define the incoming schema in the function and send the data in the
format named by the query.

```sql
INSERT INTO analytics.events
SELECT id, upper(action)
FROM input('id UInt64, action String')
FORMAT CSV
```

For HTTP, send the query in the `query` parameter and the data in the request
body. Native clients send blocks using the input schema. Column defaults can
reference other input columns. To reuse the input within a query, place it in
a `MATERIALIZED` CTE and enable `enable_materialized_cte=1`.

## Users and access control

The built-in `default` user starts as an administrator with an empty password. SQL
can create users and roles, change passwords, grant scoped privileges, assign
roles, and inspect grants. Access records persist in `.access/access.json`
under the configured data directory. HTTP accepts `X-ClickHouse-User` and
`X-ClickHouse-Key` headers, Basic authentication, or `user` and `password` URL
parameters. Native TCP authenticates the user and password from its hello
packet.

```sql
CREATE USER analyst IDENTIFIED BY 'change-me';
CREATE ROLE event_reader;
GRANT SELECT ON analytics.events TO event_reader;
GRANT event_reader TO analyst;
SHOW GRANTS FOR analyst;

SELECT name, auth_type FROM system.users;
SELECT * FROM system.role_grants;
```

## Storage direction

MergeTree is the default persistent table engine. Inserts create immutable
parts sorted by the table's `ORDER BY` key. `PARTITION BY` assigns each part to
a key, and inserts create a separate part for each key in the input batch.
Background merges and `OPTIMIZE TABLE ... FINAL` combine parts within a key;
`ALTER TABLE ... DROP PARTITION` removes all active parts for a key. Use the
partition value or `DROP PARTITION ID 'partition_id'` with the ID from
`system.parts`. `TRUNCATE
TABLE` clears active data and keeps the table definition. Inactive part files
are cleaned after the configured lifetime, which defaults to 480 seconds;
`truncate_removes_parts_immediately = 1` removes them immediately. Replicated
tables propagate truncation, and `SYNC` waits for active replicas. `ON CLUSTER`
applies the statement across configured replicas. To clear data behind a
`Distributed` table, truncate its remote MergeTree table with `ON CLUSTER`.
Data is stored by column,
with a sparse primary index and marks at the configured
granularity. Scans read only
the requested column ranges, and predicates on the leading sort key use the
sparse index to narrow the granules read. Nullable scalar columns store their
values with a separate row null map. New parts use ClickHouse-style compressed
blocks per granule: each block has a CityHash128 checksum and the 9-byte
compression header, with Zstandard frames by default and raw bytes for
`CODEC(NONE)`. `Date` values use 16-bit day numbers, `Date32` values use
signed 32-bit day numbers, and `DateTime` values use 32-bit Unix seconds.
`DateTime64` values use signed 64-bit ticks at the column's declared precision.
`Time` uses signed 32-bit seconds, and `Time64` uses signed 64-bit ticks.
Explicit timezones control text conversion. Types with an implicit timezone use the
session timezone when set and the server timezone otherwise.
Table metadata records each column's codec so inserts and part merges write
granules consistently. Part metadata records the storage encoding version, so
parts created before the checksummed block format remain readable alongside new
parts.

MergeTree queries can select virtual columns such as `_part`, `_part_offset`,
`_partition_id`, and `_partition_value`. Part indexes, starting offsets,
granule offsets, data versions, and UUIDs are also available. Virtual columns
can be used in filters and joins and remain outside `SELECT *`. The partition
value is a tuple of key values and is available for tables with a partition key.
Filters on partition expressions and part metadata can select matching parts
before reading their columns. Equality, ranges, `IN`, and combinations with
`AND` and `OR` work with partition keys such as `toYYYYMM(timestamp)`.
Date and timestamp bounds can also select calendar partitions. Timestamp ranges
use fixed-offset time zones for ordered bounds, and equality works in any time zone.
The same selection is reflected in `EXPLAIN ESTIMATE` and `EXPLAIN PLAN indexes=1`.

~~~sql
SELECT _part, _part_offset, _partition_id, _partition_value
FROM events
WHERE _partition_id = '202501';
~~~

Leading-key filters combine index ranges across `AND`, `OR`, and `BETWEEN`, and
use exact integer and String `IN` lists. New parts record integer key maxima and verified
floating-point key ordering, including NaNs. Existing parts remain readable
through conservative scans.

`DELETE FROM ... WHERE ...` writes a compact row mask for matching MergeTree
rows. Reads omit masked rows, and later part merges remove them from the data.
`ALTER TABLE ... DELETE WHERE ...` rewrites the affected parts directly.

MergeTree tables support column-based `minmax` skipping indexes for scalar
columns. Each index summarizes the minimum and maximum values across its
configured number of table granules, so simple equality and range filters can
skip granules outside the requested range. Define an index in `CREATE TABLE`, or
use `ALTER TABLE ... ADD INDEX` to register it and `MATERIALIZE INDEX` to build it
for existing parts. `ALTER TABLE ... DROP INDEX` removes it.

```sql
CREATE TABLE analytics.measurements
(
  site_id UInt64,
  reading Float64,
  INDEX reading_minmax reading TYPE minmax GRANULARITY 1
)
ENGINE = MergeTree
ORDER BY site_id;

ALTER TABLE analytics.measurements
  ADD INDEX site_minmax site_id TYPE minmax GRANULARITY 2;

SELECT site_id, reading
FROM analytics.measurements
WHERE reading >= 100;
```

## Third-party code

Some algorithms and tables follow other projects, so that results are the same as
in ClickHouse. [LICENSE.third-party.md](LICENSE.third-party.md) names them with
their licences.

## Transfer Arrow batches over HTTP

Use `FORMAT Arrow` for an IPC file or `FORMAT ArrowStream` for an IPC stream.
HTTP responses identify the encoding with
[`application/vnd.apache.arrow.file`](https://www.iana.org/assignments/media-types/application/vnd.apache.arrow.file)
or [`application/vnd.apache.arrow.stream`](https://www.iana.org/assignments/media-types/application/vnd.apache.arrow.stream).
Both formats carry column names, nullability and numeric types. A receiving
service can use the response bytes and media type directly.

Start the [local server](README.md#quick-start), install `arrow-typescript`
and run this example in a Node.js module.

```js
import { tableFromIPC } from 'arrow-typescript';

const response = await fetch('http://127.0.0.1:8123/', {
  method: 'POST',
  body: `SELECT toInt64('9007199254740993') AS id,
                CAST('12.3456' AS Decimal(20, 4)) AS amount,
                [toFloat32(1), toFloat32(0)] AS embedding
         FORMAT ArrowStream`,
});
if (!response.ok) throw new Error(await response.text());
const bytes = new Uint8Array(await response.arrayBuffer());
const table = tableFromIPC(bytes);
console.log(table.get(0));
```

The ID is `9007199254740993n`. The amount uses coefficient `123456n` and
scale 4. The embedding is a list with two Float32 elements. Use
`SETTINGS output_format_arrow_record_batch_size=1024` before `FORMAT`
to limit the rows in each record batch.

For imports, send the IPC bytes as the body and put
`INSERT INTO orders FORMAT ArrowStream` in the URL's `query` parameter.
A fixed-size or variable-size float list maps to `Array(Float32)` or
`Array(Float64)`. With `arrow-typescript` 0.2 the reader also accepts
list views and run-end encoded columns. Arrow decimal scales can be
negative. A coefficient of 123 at scale -2 represents 12,300.
