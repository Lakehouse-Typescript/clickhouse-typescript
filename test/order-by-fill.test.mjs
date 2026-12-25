import assert from 'node:assert/strict';
import test from 'node:test';
import { checkAnswers } from './helpers/answers.mjs';
import { withFormatServer } from './helpers/format-server.mjs';

test('WITH FILL adds the rows that ClickHouse adds and refuses what it refuses', async () => {
  await checkAnswers([
    ['SELECT arrayJoin([1, 4]) AS k ORDER BY k WITH FILL', '1; 2; 3; 4'],
    ['SELECT arrayJoin([1, 4]) AS k ORDER BY k DESC WITH FILL', '4; 3; 2; 1'],
    ['SELECT arrayJoin([1, 4]) AS k ORDER BY k WITH FILL FROM 0 TO 7', '0; 1; 2; 3; 4; 5; 6'],
    ['SELECT arrayJoin([1, 4]) AS k ORDER BY k WITH FILL FROM 0 TO 7 STEP 2', '0; 1; 2; 4; 6'],
    ['SELECT arrayJoin([1, 2.5]) AS k ORDER BY k WITH FILL STEP 0.5', '1; 1.5; 2; 2.5'],
    ['SELECT arrayJoin([1, 10]) AS k ORDER BY k WITH FILL STALENESS 3', '1; 2; 3; 10; 11; 12'],
    ['SELECT arrayJoin([1, 10]) AS k ORDER BY k DESC WITH FILL STALENESS -3', '10; 9; 8; 1'],
    ["SELECT k, s FROM values('k UInt8, s String', (1, 'a'), (4, 'b')) ORDER BY k WITH FILL TO 6", '1 a; 2 ; 3 ; 4 b; 5 '],
    ["SELECT k, s FROM values('k UInt8, s String', (1, 'a'), (4, 'b')) ORDER BY k WITH FILL TO 6 INTERPOLATE", '1 a; 2 a; 3 a; 4 b; 5 b'],
    ["SELECT k, n FROM values('k UInt8, n Int32', (1, 5), (4, 7)) ORDER BY k WITH FILL TO 7 INTERPOLATE (n AS n + 1)", '1 5; 2 6; 3 7; 4 7; 5 8; 6 9'],
    ["SELECT a, b FROM values('a UInt8, b UInt8', (1, 1), (1, 3), (2, 2)) ORDER BY a, b WITH FILL", '1 1; 1 2; 1 3; 2 2'],
    ["SELECT a, b FROM values('a UInt8, b UInt8', (1, 1), (3, 3)) ORDER BY a WITH FILL, b WITH FILL FROM 0 TO 4", '1 0; 1 1; 1 2; 1 3; 2 0; 2 1; 2 2; 2 3; 3 0; 3 1; 3 2; 3 3'],
    ["SELECT a, b FROM values('a UInt8, b UInt8', (1, 1), (3, 3)) ORDER BY a WITH FILL TO 5, b WITH FILL", '1 1; 2 0; 3 3; 4 0'],
    ["SELECT toDate('2026-01-30') AS d ORDER BY d WITH FILL TO toDate('2026-02-02')", '2026-01-30; 2026-01-31; 2026-02-01'],
    ["SELECT toDate('2026-01-31') AS d ORDER BY d WITH FILL TO toDate('2026-05-01') STEP INTERVAL 1 MONTH", '2026-01-31; 2026-02-28; 2026-03-28; 2026-04-28'],
    ["SELECT toDateTime('2026-03-29 00:30:00', 'Europe/Berlin') AS d ORDER BY d WITH FILL TO toDateTime('2026-03-29 05:00:00', 'Europe/Berlin') STEP INTERVAL 1 HOUR", '2026-03-29 00:30:00; 2026-03-29 01:30:00; 2026-03-29 03:30:00; 2026-03-29 04:30:00'],
    ["SELECT toDateTime64('2026-01-01 00:00:00', 3) AS d ORDER BY d WITH FILL TO toDateTime64('2026-01-01 00:00:01', 3) STEP INTERVAL 250 MILLISECOND", '2026-01-01 00:00:00.000; 2026-01-01 00:00:00.250; 2026-01-01 00:00:00.500; 2026-01-01 00:00:00.750'],
    ['SELECT number AS k FROM numbers(3) WHERE number > 5 ORDER BY k WITH FILL FROM 1 TO 4', '1; 2; 3'],
    ['SELECT number AS k FROM numbers(3) WHERE number > 5 ORDER BY k WITH FILL TO 4', ''],
    ['SELECT number AS k FROM numbers(3) ORDER BY k WITH FILL FROM 0 TO 10 LIMIT 3 OFFSET 2', '2; 3; 4'],
    ['SELECT intDiv(number, 2) * 2 AS k, number AS n FROM numbers(6) ORDER BY k WITH FILL, n LIMIT 1 BY k', '0 0; 1 0; 2 2; 3 0; 4 4'],
    ['SELECT arrayJoin([1, 4, NULL]) AS k ORDER BY k WITH FILL', '1; 2; 3; 4; \\N'],
    ['SELECT 1 AS k ORDER BY k WITH FILL STEP 0', 475],
    ['SELECT 1 AS k ORDER BY k WITH FILL STEP -1', 475],
    ['SELECT 1 AS k ORDER BY k DESC WITH FILL STEP 1', 475],
    ['SELECT 1 AS k ORDER BY k WITH FILL FROM 5 TO 1', 475],
    ['SELECT 1 AS k ORDER BY k WITH FILL FROM 1 TO 5 STALENESS 3', 475],
    ["SELECT 'a' AS k ORDER BY k WITH FILL", 475],
    ['SELECT 1 AS k ORDER BY k WITH FILL STEP INTERVAL 1 DAY', 475],
    ["SELECT toDate('2026-01-01') AS k ORDER BY k WITH FILL STEP INTERVAL 1 HOUR", 475],
    ['SELECT 1 AS k, 2 AS v ORDER BY k WITH FILL INTERPOLATE (nope AS 1)', 47],
    ['SELECT 1 AS k ORDER BY ALL WITH FILL', 62],
  ]);
});

test('WITH FILL makes rows only as they are needed', async () => {
  await withFormatServer(async (request) => {
    const started = performance.now();
    const first = await request('SELECT toInt64(1) AS k ORDER BY k WITH FILL FROM 0 TO 1000000000000 LIMIT 3');
    assert.equal(first.body.toString(), '0\n1\n2\n');
    const micros = await request("SELECT toDateTime64('2026-01-01 00:00:00', 6) AS k ORDER BY k " +
      "WITH FILL TO toDateTime64('2027-01-01 00:00:00', 6) STEP INTERVAL 1 MICROSECOND LIMIT 1 OFFSET 2");
    assert.equal(micros.body.toString(), '2026-01-01 00:00:00.000002\n');
    assert.ok(performance.now() - started < 5_000);

    const endless = request('SELECT toInt64(1) AS k ORDER BY k WITH FILL FROM 0 TO 1000000000000', { max_execution_time: '1' });
    const other = await request('SELECT 1');
    assert.equal(other.body.toString(), '1\n');
    assert.equal((await endless).error, 159);
  });
});
