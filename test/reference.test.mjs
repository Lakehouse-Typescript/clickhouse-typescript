import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const numericTypes = ['UInt8', 'UInt16', 'UInt32', 'UInt64', 'Int8', 'Int16', 'Int32', 'Int64', 'Float32', 'Float64'];
const numericTypeQueries = ['+', '-', '*', '/', '%'].map((operator) => {
  const expressions = numericTypes.flatMap((left) => numericTypes.map((right) =>
    `toTypeName(to${left}(1) ${operator} to${right}(2))`));
  return 'SELECT ' + expressions.map((expression, index) => `${expression} AS t${index}`).join(', ');
});
const arithmeticFunctionQueries = ['intDiv', 'intDivOrZero', 'intDivOrNull', 'modulo', 'gcd', 'lcm'].map((fn) => {
  const types = fn === 'gcd' || fn === 'lcm' ? numericTypes.filter((type) => !type.startsWith('Float')) : numericTypes;
  const expressions = types.flatMap((left) => types.map((right) =>
    `toTypeName(${fn}(to${left}(7), to${right}(2)))`));
  return 'SELECT ' + expressions.map((expression, index) => `${expression} AS t${index}`).join(', ');
});
const rangeTypes = ['Bool', 'UInt8', 'UInt16', 'UInt32', 'UInt64', 'Int8', 'Int16', 'Int32', 'Int64'];
const rangeTypeQuery = 'SELECT ' + rangeTypes.flatMap((left) => rangeTypes
  .filter((right) => !(left === 'UInt64' && right.startsWith('Int')) &&
    !(right === 'UInt64' && left.startsWith('Int')))
  .map((right) => `toTypeName(range(to${left}(0), to${right}(2)))`))
  .map((expression, index) => `${expression} AS t${index}`).join(', ');
const queries = [
  'SELECT medianExact(number),medianExactLow(number),medianExactHigh(number) FROM numbers(4)',
  'SELECT medianExactWeighted(0.5)(number,number) AS a, ' +
    'medianExactWeightedInterpolated(0.5)(number,toUInt8(1)) AS b FROM numbers(4)',
  'SELECT toTypeName(medianExactIfState(0.5)(number,number>1)) AS a FROM numbers(4)',
  'SELECT medianExactMerge(0.9)(s) AS b FROM (SELECT medianExactState(number) AS s FROM numbers(4))',
  'SELECT medianExactLow(number) OVER (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS a FROM numbers(4)',

  'SELECT quantileExactWeightedInterpolated(0.5)(number,toUInt8(1)) AS a, ' +
    'quantilesExactWeightedInterpolated(0,0.25,0.5,0.75,1)(number,number) AS b FROM numbers(4)',
  'SELECT quantileExactWeightedInterpolatedIf(0.5)(toInt32(number)-4,toUInt8(number%3),number%2=0) AS a ' +
    'FROM numbers(8)',
  'SELECT toTypeName(quantileExactWeightedInterpolated(0.5)(toDecimal32(number,2),number)) AS a, ' +
    'toTypeName(quantilesExactWeightedInterpolated(0,1)(toDateTime64(1,3),number)) AS b, ' +
    'toTypeName(quantileExactWeightedInterpolated(0.5)(toNullable(number),number)) AS c FROM numbers(3)',
  'SELECT toString(quantileExactWeightedInterpolated(0.5)(toDate(number),toUInt8(1))) AS a FROM numbers(4)',
  'SELECT quantilesExactWeightedInterpolatedMerge(0,0.5,1)(s) AS a FROM ' +
    '(SELECT quantileExactWeightedInterpolatedState(0.25)(number,number) AS s FROM numbers(4))',

  'SELECT quantileExactWeighted(0.5)(number,number) AS a, quantilesExactWeighted(0,0.25,0.5,0.75,1)(number,number) AS b FROM numbers(8)',
  'SELECT quantileExactWeightedIf(0.5)(number,number,number%2=0) AS a, ' +
    'quantilesExactWeighted(0,0.5,1)(number,toUInt8(0)) AS b FROM numbers(5)',
  'SELECT quantilesExactWeightedMerge(0,0.5,1)(s) AS a FROM ' +
    '(SELECT quantileExactWeightedState(0.25)(number,number) AS s FROM numbers(8) GROUP BY number%2)',
  'SELECT toTypeName(quantileExactWeighted(0.5)(toNullable(number),number)) AS a, ' +
    'toTypeName(quantilesExactWeighted(0.1,0.9)(toDecimal32(number,2),number)) AS b, ' +
    'toTypeName(quantileExactWeightedState(0.5)(number,toBool(number))) AS c FROM numbers(3)',
  'SELECT quantileExactWeighted(0.5)(toInt32(number)-4,toUInt8(number%3)) AS a, ' +
    'quantileExactWeighted(0.5)(number,toBool(number)) AS b FROM numbers(8)',
  'SELECT quantileExactWeighted(0.5)(toNullable(number),toNullable(number)) AS a, ' +
    'quantilesExactWeighted(0,1)(toNullable(number),number) AS b FROM numbers(0)',

  'SELECT quantileExactLow(0.5)(number) AS lo, quantileExactHigh(0.5)(number) AS hi, ' +
    'quantilesExactLow(0,0.25,0.5,0.75,1)(number) AS a, quantilesExactHigh(0,0.25,0.5,0.75,1)(number) AS b FROM numbers(8)',
  'SELECT quantilesExactInclusive(0,0.25,0.5,0.75,1)(number) AS a, ' +
    'quantilesExactExclusive(0.1,0.25,0.5,0.75,0.9)(number) AS b FROM numbers(4)',
  'SELECT quantileExactInclusive(0.5)(toInt32(number)-3) AS a, quantileExactExclusive(0.25)(toFloat32(number)) AS b, ' +
    'quantileExactInclusive(0.5)(toDate(number)) AS c FROM numbers(6)',
  'SELECT toTypeName(quantileExactInclusive(0.5)(toNullable(number))) AS a, ' +
    'toTypeName(quantilesExactExclusive(0.1,0.9)(number)) AS b, ' +
    'toTypeName(quantileExactLowState(0.5)(number)) AS c FROM numbers(4)',
  'SELECT quantilesExactLowMerge(0.1,0.5,0.9)(s) AS a FROM ' +
    '(SELECT quantileExactLowState(0.25)(number) AS s FROM numbers(8) GROUP BY number%2)',
  'SELECT quantileExactInclusiveIf(0.5)(number,number%2=0) AS a FROM numbers(6)',
  'SELECT quantileExactExclusive(0.5)(number) OVER (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS a FROM numbers(4)',

  'SELECT quantilesExactMerge(0,0.9,1)(s) AS a, toTypeName(quantilesExactMergeState(0,1)(s)) AS t FROM ' +
    '(SELECT quantileExactState(0.5)(number) AS s FROM numbers(10))',
  'SELECT quantileExactMerge(0.9)(s) AS a FROM (SELECT quantilesExactState(0.1,0.5)(number) AS s FROM numbers(10))',
  "SELECT quantilesExact(0,0.5,1)(x) AS a FROM (SELECT arrayJoin([toFloat64('nan'),1.,2.,3.]) AS x)",
  "SELECT isNull(quantileExact(0.5)(toNullable(toFloat64('nan')))) AS a FROM numbers(2)",

  'SELECT quantileExact(number) AS a, quantilesExact(1,0,0.5,0.25,0.75)(number) AS b FROM numbers(8)',
  'SELECT quantileExact(0.1)(number) AS a, quantileExact(0.9)(number) AS b, quantileExactIf(0.5)(number,number%2=0) AS c FROM numbers(11)',
  'SELECT quantileExact(0.5)(toInt32(number)-5) AS a, quantilesExact(0.2,0.8)(toFloat64(number)/2) AS b FROM numbers(7)',
  'SELECT toTypeName(quantileExact(0.5)(toNullable(number))) AS a, toTypeName(quantilesExact(0.1,0.9)(toNullable(number))) AS b, ' +
    'toTypeName(quantileExactState(0.5)(number)) AS c FROM numbers(3)',
  'SELECT quantileExactMerge(0.5)(s) AS a FROM ' +
    '(SELECT quantileExactState(0.5)(number) AS s FROM numbers(9) GROUP BY number%3)',
  'SELECT quantilesExactMerge(0.1,0.5,0.9)(s) AS a FROM ' +
    '(SELECT quantilesExactState(0.1,0.5,0.9)(number) AS s FROM numbers(9) GROUP BY number%3)',
  'SELECT quantileExact(0.5)(number) OVER (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS a FROM numbers(5)',
  'SELECT quantileExact(0.5)(toNullable(number)) AS a, quantilesExact(0,1)(toNullable(number)) AS b FROM numbers(0)',
  'SELECT quantileExact(0.5)(toDate(number)) AS a, toTypeName(quantileExact(0.5)(toDateTime64(1,3))) AS b FROM numbers(4)',

  'SELECT 1 AS x WHERE 0',
  'SELECT 1 AS x WHERE NULL',
  'SELECT 1 AS x WHERE 1',
  'SELECT number FROM numbers(6) LIMIT 2 OFFSET 3',
  'SELECT number FROM numbers(6) WHERE number >= 2 ORDER BY number DESC LIMIT 2',
  "SELECT toTypeName(toFixedString('ab', 4)) AS type",
  "SELECT toUInt8(256) AS a, toInt8(255) AS b, toUInt16(-1) AS c, toInt16(3.9) AS d",
  'SELECT toTypeName(1) AS a, toTypeName(-129) AS b, toTypeName(1 + 1) AS c, ' +
    'toTypeName(1 - 2) AS d, toTypeName(1 / 2) AS e, toTypeName(-1 % 2) AS f',
  'SELECT 1 AS x, x + 1 AS y, y + 1 AS z WHERE x = 1',
  'SELECT number AS n, n + 1 AS next FROM numbers(3)',
  'SELECT number % 2 AS parity, count() AS c FROM numbers(5) GROUP BY parity ORDER BY parity',
  'SELECT number + 1 AS number FROM numbers(4) WHERE number = 2',
  'SELECT [1, 2, 3] AS a, length([1, 2, 3]) AS n',
  'SELECT number, row_number() OVER (ORDER BY number DESC) AS rn FROM numbers(4) ORDER BY number',
  'SELECT toTypeName(toUInt8(NULL)) AS type',
  'SELECT sum(number) AS s, avg(number) AS a, min(number) AS m, ' +
    'sum(toNullable(number)) AS ns, avg(toNullable(number)) AS na, min(toNullable(number)) AS nm FROM numbers(0)',
  'SELECT toTypeName(toNullable(1)) AS a, toTypeName(assumeNotNull(toNullable(1))) AS b',
  "SELECT -toUInt64('18446744073709551615') AS x",
  "SELECT CAST('42' AS UInt64) AS n, CAST(255, 'Int8') AS i, CAST(NULL AS Nullable(UInt8)) AS missing",
  'SELECT CAST([1, 2] AS Array(UInt64)) AS items',
  "SELECT toTypeName(CAST(1 AS Decimal(5, 2))) AS a, toTypeName(toDecimal32(1, 2)) AS b, " +
    "toTypeName(CAST(1 AS Decimal(5, 2)) + CAST(1 AS Decimal(7, 3))) AS c, " +
    "toTypeName(CAST(1 AS Decimal(5, 2)) * CAST(1 AS Decimal(12, 3))) AS d, " +
    "toTypeName(CAST(NULL AS Nullable(Decimal(5, 2)))) AS e, " +
    "toTypeName(CAST([1] AS Array(Decimal(5, 2)))) AS f",

  "SELECT toTypeName(CAST(1 AS Decimal(5, 2)) + toUInt8(1)) AS a, " +
    "toTypeName(CAST(1 AS Decimal(5, 2)) * CAST(1 AS Decimal(7, 3))) AS b, " +
    "toTypeName(sum(CAST(1 AS Decimal(5, 2)))) AS c, " +
    "toTypeName(if(1, CAST(1 AS Decimal(5, 2)), CAST(2 AS Decimal(6, 2)))) AS d, " +
    "toTypeName(if(1, CAST(1 AS Decimal(5, 2)), toUInt64(2))) AS e",
  "SELECT dynamicType(CAST(CAST('1.25' AS Decimal(5, 2)) AS Dynamic)) AS type, " +
    "toString(dynamicElement(CAST(CAST('1.25' AS Decimal(5, 2)) AS Dynamic), 'Decimal(5,2)')) AS value, " +
    "dynamicType(CAST(toNullable(toUInt8(1)) AS Dynamic)) AS nullable, dynamicType(CAST(NULL AS Dynamic)) AS missing",
  "SELECT toTypeName(CAST(1 AS Decimal(5, 2)) + 1) AS a, " +
    "toTypeName(CAST(1 AS Decimal(5, 2)) + 1.5) AS b, " +
    "CAST('1.25' AS Decimal(5, 2)) + toFloat64(0.5) AS c, " +
    "toString(CAST('1.25' AS Decimal(5, 2)) / 2) AS d, " +
    "CAST('1.25' AS Decimal(5, 2)) > 1.2 AS e",
  "SELECT 1 = 1 AS a, 2 < 1 AS b, 2 BETWEEN 1 AND 3 AS c, 2 NOT BETWEEN 1 AND 3 AS d, " +
    "2 IN (1, 2) AS e, 1 AND 0 AS f, NOT 0 AS g, 'abc' LIKE 'a%' AS h, NULL IS NULL AS i",
  "SELECT has([1], 1) AS a, empty('') AS b, notEmpty([1]) AS c, isNull(NULL) AS d, " +
    "isNotNull(1) AS e, arrayExists(x -> x > 0, [1]) AS f, arrayAll(x -> x > 0, [0]) AS g, " +
    "mapContains(map('a', 1), 'a') AS h",
  'SELECT NULL IN (NULL) AS a, toNullable(CAST(NULL AS Nullable(UInt8))) IN (1, 2) AS b, ' +
    '1 IN (NULL, 2) AS c, NULL = 1 AS d, NULL AND 1 AS e, NOT NULL AS f, ' +
    'toTypeName(NULL = 1) AS g, toTypeName(NULL AND 1) AS h, toTypeName(NOT NULL) AS i',
  'SELECT intDiv(-7, 2) AS a, intDiv(7, -2) AS b, intDivOrZero(1, 0) AS c, ' +
    'intDivOrNull(toInt8(-128), toInt8(-1)) AS d, modulo(-7, 2) AS e, ' +
    'gcd(-12, 18) AS f, lcm(-12, -18) AS g, intDiv(toFloat64(7.9), 2) AS h, arrayEnumerate([4, 5]) AS i',
  'SELECT a, b FROM (SELECT 1 AS a) AS l LEFT JOIN (SELECT 2 AS b) AS r ON a = b SETTINGS join_use_nulls = 1',
  'SELECT n FROM (SELECT number % 2 AS n FROM numbers(4) INTERSECT DISTINCT SELECT number % 2 AS n FROM numbers(1)) ORDER BY n',
  'SELECT n FROM (SELECT number % 2 AS n FROM numbers(4) EXCEPT ALL SELECT number % 2 AS n FROM numbers(1)) ORDER BY n',
  'SELECT arrayJoin([1, 2]) AS x, arrayJoin([1, 2]) AS y ORDER BY x',
  'SELECT arrayJoin([1, 2]) AS x, arrayJoin([x, x + 1]) AS y ORDER BY x, y',
  'SELECT arrayJoin(arrayJoin([[1, 2], [3]])) AS x ORDER BY x',
  'SELECT number FROM numbers(3) WHERE arrayJoin([1, 2]) > 1 ORDER BY number',
  "SELECT tupleElement(arrayJoin(map('a', 1, 'b', 2)), 'keys') AS k ORDER BY k",
  "SELECT toTypeName(arrayJoin(map('a', 1))) AS t",
  'SELECT if(number = 1, NULL, toInt8(number)) AS x FROM numbers(3) ORDER BY x',
  'SELECT if(number = 1, NULL, toInt8(number)) AS x FROM numbers(3) ORDER BY x DESC',
  'SELECT if(number = 1, NULL, toInt8(number)) AS x FROM numbers(3) ORDER BY x DESC NULLS FIRST',
  'SELECT number, row_number() OVER (ORDER BY if(number = 1, NULL, toInt8(number)) DESC NULLS FIRST) AS rn FROM numbers(3) ORDER BY number',
  "SELECT number FROM numbers(5) ORDER BY multiIf(number = 0, CAST(NULL AS Nullable(Float64)), " +
    "number = 1, toFloat64('nan'), number = 2, toFloat64('inf'), number = 3, toFloat64('-inf'), toFloat64(0)) DESC NULLS FIRST",
  'SELECT number, arrayJoin([1, 2]) AS x FROM numbers() LIMIT 3',
  'SELECT number, arrayJoin([1, 2]) AS x FROM numbers() WHERE x = 2 LIMIT 2 OFFSET 1',
  'SELECT number, x FROM numbers() ARRAY JOIN [1, 2] AS x LIMIT 3',
  'SELECT range(5) AS a, range(2, 7, 2) AS b, range(-2, 3) AS c, range(5, 2, -1) AS d, ' +
    'range(5, 2) AS e, toTypeName(range(toInt8(1), toUInt8(3))) AS t, range(NULL, 3) AS missing',
  'SELECT toTypeName(range(toUInt64(3))) AS a, toTypeName(range(toInt32(0), toUInt32(3))) AS b, ' +
    'toTypeName(range(toNullable(3))) AS c, range(-1, -5, -2) AS d',
  'SELECT arrayJoin(range(3)) AS n ORDER BY n',
  'SELECT arrayElement([10,20,30],[1,3,0,-1,-4]) AS a, ' +
    'arrayElement([10,20],[toNullable(1),NULL]) AS b, ' +
    'arrayElement([1,2],toUInt64(18446744073709551615)) AS c, ' +
    'arrayElement([1,2],CAST(NULL AS Nullable(Int32))) AS d, ' +
    'toTypeName(arrayElement([1,2],NULL)) AS e, ' +
    'toTypeName(arrayElement([1,2],toNullable(1))) AS f, ' +
    "arrayElement([tuple(1,'a')],[toNullable(1),NULL]) AS g, " +
    "toTypeName(arrayElement([tuple(1,'a')],[toNullable(1),NULL])) AS h",
  'SELECT arrayCount(x -> x,[NULL,1,0]) AS a, arrayExists(x -> x,[NULL,0]) AS b, ' +
    'arrayAll(x -> x,[NULL,1]) AS c, arrayCount([toBool(1)]) AS d',
  'SELECT minIf(number,number%2=0) AS a, maxIf(number,number%2=0) AS b, ' +
    'argMaxIf(number,number,number%2=0) AS c, uniqExactIf(number,number%2=0) AS d, ' +
    'groupArrayIf(number,number%2=0) AS e, countIf(number,number%2=0) AS f FROM numbers(5)',
  'SELECT minIf(toNullable(number),NULL) AS a, groupArrayIf(number,NULL) AS b, ' +
    'countIf(toNullable(number%2=0)) AS c FROM numbers(5)',
  'SELECT minIfMerge(s) AS a, toTypeName(minIfMerge(s)) AS t FROM ' +
    '(SELECT minIfState(number,number%2=0) AS s FROM numbers(5))',
  'SELECT toTypeName(argMaxIfState(number,number,number%2=0)) AS t FROM numbers(3)',
  'SELECT argMaxIf(number,toNullable(number),number>9) AS a, ' +
    'toTypeName(argMaxIf(number,toNullable(number),number>9)) AS t FROM numbers(3)',
  'SELECT groupArrayIf(toNullable(number),number%2=0) AS a, ' +
    'toTypeName(groupUniqArrayIf(toNullable(number),number>9)) AS t, ' +
    'groupArrayIf(NULL,number>9) AS n FROM numbers(3)',
  'SELECT sumMerge(s) AS n, toTypeName(sumMergeState(s)) AS t FROM ' +
    '(SELECT sumStateIf(number,number%2=0) AS s FROM numbers(5))',
  'SELECT sumMergeIf(s,number%2=0) AS n, toTypeName(sumMergeStateIf(s,number%2=0)) AS t FROM ' +
    '(SELECT number,sumState(number) AS s FROM numbers(5) GROUP BY number)',
  'SELECT sumIfMerge(s) AS n FROM ' +
    '(SELECT sumIfStateIf(number,number%2=0,number>1) AS s FROM numbers(5))',
  'SELECT toTypeName(sumStateIf(number,NULL)) AS a, ' +
    'toTypeName(sumSimpleStateIf(number,number>1)) AS b FROM numbers(3)',
  'SELECT argMaxMergeIf(s,number>9) AS a, toTypeName(argMaxMergeIf(s,number>9)) AS t FROM ' +
    '(SELECT number,argMaxState(number,toNullable(number)) AS s FROM numbers(3) GROUP BY number)',
  'SELECT toTypeName(sumState(toNullable(number))) AS a, ' +
    'toTypeName(argMaxState(number,toNullable(number))) AS b, ' +
    'toTypeName(groupArrayState(toNullable(number))) AS c FROM numbers(3)',
  'SELECT toTypeName(toLowCardinality(toNullable(toUInt64(1)))) AS a, ' +
    'toTypeName(minState(toLowCardinality(toNullable(number)))) AS b, ' +
    'toTypeName(sumIfState(number,toLowCardinality(number>0))) AS c, ' +
    'min(toLowCardinality(number)) AS n FROM numbers(3)',
  'SELECT range(toBool(1), toUInt8(3)) AS a, range(toUInt8(0), toBool(1)) AS b, ' +
    'toTypeName(range(toBool(0), toBool(1))) AS t',
  "SELECT toBool('YES') AS a, toBool('off') AS b, toBool(2) AS c, toBool(NULL) AS d, " +
    "toTypeName(toBool(NULL)) AS t",
  "SELECT getSetting('function_range_max_elements_in_block') AS n, " +
    "toTypeName(getSetting('function_range_max_elements_in_block')) AS t",
  "SELECT getSetting('function_range_max_elements_in_block') AS n, " +
    "toTypeName(getSetting('function_range_max_elements_in_block')) AS t " +
    "SETTINGS function_range_max_elements_in_block = 5",
  'SELECT range(toUInt8(number)) AS r FROM numbers(4) ' +
    'SETTINGS function_range_max_elements_in_block = 5, max_block_size = 2',
  'SELECT range(3) AS a, range(3) AS b FROM numbers(3) SETTINGS function_range_max_elements_in_block = 3',
  'SELECT range(toUInt8(2 + number % 1)) AS r FROM numbers(6) WHERE number % 2 = 0 ' +
    'SETTINGS function_range_max_elements_in_block = 2, max_block_size = 2',
  rangeTypeQuery,
  'SELECT number FROM numbers_mt(3, 5, 2) ORDER BY number',
  'SELECT zero, toTypeName(zero) AS t FROM zeros_mt(3)',
  'SELECT zero FROM system.zeros LIMIT 2',
  'SELECT groupArray(1+2)(number) AS a, length(groupUniqArray(2)(number%3)) AS u, ' +
    'groupArrayIf(2)(number,number%2=0) AS c FROM numbers(6)',
  'SELECT toTypeName(groupArrayState(3)(number)) AS a, ' +
    'toTypeName(groupUniqArrayIfState(2)(number,number>1)) AS b, ' +
    'toTypeName(groupArrayStateIf(2)(number,number>1)) AS c FROM numbers(5)',
  'SELECT length(groupArrayMerge(3)(s)) AS n, toTypeName(groupArrayMergeState(3)(s)) AS t FROM ' +
    '(SELECT groupArrayState(3)(number) AS s FROM numbers(6) GROUP BY number%2)',
  'SELECT groupArray(2)(number) OVER (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS a ' +
    'FROM numbers(3)',
  ...numericTypeQueries,
  ...arithmeticFunctionQueries,
];

test('SQL results match the local ClickHouse reference', { skip: !binary }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-reference-'));
  try {
    const store = new MergeTreeStore(join(root, 'typescript'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    for (const query of queries) {
      const matrixIndex = numericTypeQueries.indexOf(query);
      const functionIndex = arithmeticFunctionQueries.indexOf(query);
      const label = query === rangeTypeQuery ? 'Range type matrix'
        : matrixIndex >= 0 ? `Numeric type matrix ${['+', '-', '*', '/', '%'][matrixIndex]}`
          : functionIndex >= 0 ? `Arithmetic function type matrix ${['intDiv', 'intDivOrZero', 'intDivOrNull', 'modulo', 'gcd', 'lcm'][functionIndex]}`
            : query;
      await t.test(label, async () => {
        const reference = spawnSync(binary, [
          'local', '--max_threads', '2', '--output_format_json_quote_64bit_integers', '1',
          '--path', join(root, 'reference'),
          '--query', `${query} FORMAT JSONEachRow`,
        ], { encoding: 'utf8', timeout: 60_000 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr);
        const expected = reference.stdout.trim() === ''
          ? []
          : reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
        const rows = (await engine.execute(query)).rows;
        const jsonRows = JSON.parse(JSON.stringify(rows, (_, value) =>
          typeof value === 'bigint' ? value.toString() : value));
        assert.deepEqual(jsonRows, expected);
      });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('The ClickHouse client reads and inserts Native Decimal values', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-client-'));
  let server;
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE amounts (id UInt8, amount Decimal(5, 2)) ENGINE = MergeTree ORDER BY id');
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const run = (query, input = '') => {
      const operation = promisify(execFile)(binary, [
        'client', '--host', '127.0.0.1', '--port', String(port), '--query', query,
      ], { timeout: 30_000 });
      operation.child.stdin.end(input);
      return operation;
    };
    await assert.rejects(
      run('INSERT INTO amounts VALUES', '(3, 123456.78)'),
      (error) => /Too many digits/.test(error.stderr) && !/Expected Native insert Data/.test(error.stderr),
    );
    await run('INSERT INTO amounts VALUES', '(1, 1.25), (2, 12.78)');
    const result = await run('SELECT id, amount, toTypeName(amount) FROM amounts ORDER BY id');
    assert.equal(result.stdout, '1\t1.25\tDecimal(5, 2)\n2\t12.78\tDecimal(5, 2)\n');
    await engine.execute('CREATE TABLE tuples (id UInt8, value Nullable(Tuple(UInt64, String))) ENGINE = MergeTree ORDER BY id');
    await run('INSERT INTO tuples VALUES', "(1, (42, 'a')), (2, NULL)");
    const tuples = await run('SELECT value FROM tuples ORDER BY id');
    assert.equal(tuples.stdout, "(42,'a')\n\\N\n");
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

test('Nullable aggregate states exchange with the ClickHouse client', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ts-states-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'typescript'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, m AggregateFunction(minIf, Nullable(UInt64), UInt8), ' +
      'c AggregateFunction(countIf, Nullable(UInt8)), ' +
      'a AggregateFunction(argMax, UInt64, Nullable(UInt64))) ENGINE = MergeTree ORDER BY id');
    const reference = spawnSync(binary, [
      'local', '--max_threads', '2', '--path', join(root, 'reference'), '--query',
      'SELECT minIfState(toNullable(number),number%2=0), countIfState(toNullable(number>1)), ' +
        'argMaxState(number,toNullable(number)) ' +
        'FROM numbers(5) FORMAT RowBinary',
    ], { timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(binary, [
        'client', '--host', '127.0.0.1', '--port', String(port), '--query', query,
      ], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([1]), reference.stdout]));
    const result = await run('SELECT minIfMerge(m), countIfMerge(c), argMaxMerge(a) FROM states');
    assert.equal(result.stdout.toString(), '0\t3\t4\n');
    const bytes = await run('SELECT m,c,a FROM states FORMAT RowBinary');
    assert.deepEqual(bytes.stdout, reference.stdout);
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
