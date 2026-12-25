import test from 'node:test';
import { checkAnswers } from './helpers/answers.mjs';

test('ORDER BY COLLATE sorts by the rules of a language', async () => {
  await checkAnswers([
    ["SELECT arrayJoin(['b', 'A', 'a', 'B', 'ä']) AS s ORDER BY s COLLATE 'en'", 'a; A; ä; b; B'],
    ["SELECT arrayJoin(['b', 'A', 'a', 'B', 'ä']) AS s ORDER BY s", 'A; B; a; b; ä'],
    ["SELECT arrayJoin(['b', 'A', 'a', 'B', 'ä']) AS s ORDER BY s DESC COLLATE 'en'", 'B; b; ä; A; a'],
    ["SELECT arrayJoin(['z', 'ä', 'a', 'ö', 'å']) AS s ORDER BY s COLLATE 'sv'", 'a; z; å; ä; ö'],
    ["SELECT arrayJoin(['z', 'ä', 'a', 'ö', 'å']) AS s ORDER BY s COLLATE 'DE'", 'a; å; ä; ö; z'],
    ["SELECT arrayJoin(['b', NULL, 'A', 'a']) AS s ORDER BY s NULLS FIRST COLLATE 'en'", '\\N; a; A; b'],
    ["SELECT arrayJoin(['b', NULL, 'A', 'a']) AS s ORDER BY s COLLATE 'en'", 'a; A; b; \\N'],
    ["SELECT arrayJoin([['b'], ['A', 'c'], ['a'], ['A']]) AS s ORDER BY s COLLATE 'en'", "['a']; ['A']; ['A','c']; ['b']"],
    ["SELECT arrayJoin(['b', 'A', 'a']::Array(LowCardinality(String))) AS s ORDER BY s COLLATE 'en'", 'a; A; b'],
    ["SELECT s, row_number() OVER (ORDER BY s COLLATE 'en') AS n FROM (SELECT arrayJoin(['b', 'A', 'a', 'B']) AS s) ORDER BY n", 'a 1; A 2; b 3; B 4'],
    ['SELECT arrayJoin([3, 1, 2]) AS n ORDER BY n ASCENDING', '1; 2; 3'],
    ['SELECT arrayJoin([3, 1, 2]) AS n ORDER BY n DESCENDING', '3; 2; 1'],
    ["SELECT 'a' AS s ORDER BY s COLLATE 'nope'", 186],
    ["SELECT 1 AS n ORDER BY n COLLATE 'en'", 262],
    ["SELECT 'a' AS s ORDER BY ALL COLLATE 'en'", 62],
    ["SELECT 'a' AS s ORDER BY s COLLATE en", 62],
  ]);
});

test('NULL and NaN inside arrays and tuples sort like in ClickHouse', async () => {
  await checkAnswers([
    ['SELECT arrayJoin([[2, 1], [NULL, 3], [1, NULL], [1, 5]]) AS a ORDER BY a', '[1,5]; [1,NULL]; [2,1]; [NULL,3]'],
    ['SELECT arrayJoin([[2, 1], [NULL, 3], [1, NULL], [1, 5]]) AS a ORDER BY a DESC', '[2,1]; [1,5]; [1,NULL]; [NULL,3]'],
    ['SELECT arrayJoin([[2, 1], [NULL, 3], [1, NULL], [1, 5]]) AS a ORDER BY a NULLS FIRST', '[NULL,3]; [1,NULL]; [1,5]; [2,1]'],
    ['SELECT arrayJoin([(1, nan), (1, 2.), (nan, 1.), (0.5, 3.)]) AS t ORDER BY t', '(0.5,3); (1,2); (1,nan); (nan,1)'],
    ['SELECT arrayJoin([(1, nan), (1, 2.), (nan, 1.), (0.5, 3.)]) AS t ORDER BY t DESC', '(1,2); (1,nan); (0.5,3); (nan,1)'],
    ['SELECT arraySort([[2, 1], [NULL, 3], [1, NULL], [1, 5]])', '[[1,5],[1,NULL],[2,1],[NULL,3]]'],
    ['SELECT arrayReverseSort([[2, 1], [NULL, 3], [1, NULL], [1, 5]])', '[[2,1],[1,5],[1,NULL],[NULL,3]]'],
    ['SELECT arraySort([(1, nan), (1, 2.), (nan, 1.), (0.5, 3.)])', '[(0.5,3),(1,2),(1,nan),(nan,1)]'],
    ['SELECT groupArraySorted(4)(a) FROM (SELECT arrayJoin([[2, 1], [NULL, 3], [1, NULL], [1, 5]]) AS a)', '[[NULL,3],[1,NULL],[1,5],[2,1]]'],
    ['SELECT arrayMin([[2, 1], [NULL, 3], [1, NULL], [1, 5]]), arrayMax([[2, 1], [NULL, 3], [1, NULL], [1, 5]])', '[1,5] [2,1]'],
    ['SELECT a, rank() OVER (ORDER BY a) AS r FROM (SELECT arrayJoin([[2, 1], [NULL, 3], [1, NULL], [1, 5]]) AS a) ORDER BY r', '[1,5] 1; [1,NULL] 2; [2,1] 3; [NULL,3] 4'],
  ]);
});
