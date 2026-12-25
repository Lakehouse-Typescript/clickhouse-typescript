import { testCases } from './helpers/sql-cases.mjs';

testCases({
  cume_dist: [
    [
      `select n, cume_dist()(n) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t0.3333333333333333\n1\t0.3333333333333333\n2\t0.6666666666666666\n3\t0.6666666666666666\n4\t1\n5\t1',
    ],
    [
      `select n, cume_dist() over (order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0.16666666666666666\n1\t0.8333333333333334\n2\t0.5\n3\t0.25\n4\t0.9166666666666666\n5\t0.5833333333333334\n6\t0.3333333333333333\n7\t1\n8\t0.6666666666666666\n9\t0.4166666666666667\n10\t0.16666666666666666\n11\t0.8333333333333334',
    ],
    [
      `select n, cume_dist() over (partition by p order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0.25\n1\t0.5\n2\t0.25\n3\t0.5\n4\t0.75\n5\t0.5\n6\t0.75\n7\t1\n8\t0.75\n9\t1\n10\t0.25\n11\t1',
    ],
    [
      `select n, cume_dist() over (partition by p order by s) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0.25\n1\t0.5\n2\t0.75\n3\t0.75\n4\t1\n5\t0.25\n6\t0.5\n7\t0.75\n8\t1\n9\t1\n10\t0.25\n11\t0.5',
    ],
    [
      `select n, cume_dist() over (order by s desc) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t0.75\n2\t0.5\n3\t0.3333333333333333\n4\t0.16666666666666666\n5\t1\n6\t0.75\n7\t0.5\n8\t0.3333333333333333\n9\t0.16666666666666666\n10\t1\n11\t0.75',
    ],
    [
      `select n, cume_dist() over (partition by p order by d) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0.25\n1\t0.25\n2\t0.25\n3\t0.5\n4\t0.5\n5\t0.5\n6\t0.75\n7\t0.75\n8\t0.75\n9\t1\n10\t1\n11\t1',
    ],
    [
      `select n, cume_dist() over (partition by p) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t1\n4\t1\n5\t1\n6\t1\n7\t1\n8\t1\n9\t1\n10\t1\n11\t1',
    ],
    [
      `select n, cume_dist() over (partition by p order by v range between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0.25\n1\t0.5\n2\t0.25\n3\t0.5\n4\t0.75\n5\t0.5\n6\t0.75\n7\t1\n8\t0.75\n9\t1\n10\t0.25\n11\t1',
    ],
    [
      `select n, cume_dist() over () as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t1\n4\t1\n5\t1\n6\t1\n7\t1\n8\t1\n9\t1\n10\t1\n11\t1',
    ],
    [
      `select n, cume_dist() over (partition by p order by v rows between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'cume_dist'`],
    ],
    [
      `select n, cume_dist() over (partition by p order by v rows between 1 preceding and 1 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'cume_dist'`],
    ],
    [
      `select n, cume_dist() over (partition by p order by v rows between unbounded preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'cume_dist'`],
    ],
    [
      `select n, cume_dist() over (partition by p order by v groups between 1 preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'cume_dist'`],
    ],
  ],
  dense_rank: [
    [
      `select n, dense_rank() over (order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t8\n2\t5\n3\t2\n4\t9\n5\t6\n6\t3\n7\t10\n8\t7\n9\t4\n10\t1\n11\t8',
    ],
    [
      `select n, dense_rank() over (partition by p order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, dense_rank() over (partition by p order by s) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t3\n3\t3\n4\t4\n5\t1\n6\t2\n7\t3\n8\t4\n9\t4\n10\t1\n11\t2',
    ],
    [
      `select n, dense_rank() over (order by s desc) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t5\n1\t4\n2\t3\n3\t2\n4\t1\n5\t5\n6\t4\n7\t3\n8\t2\n9\t1\n10\t5\n11\t4',
    ],
    [
      `select n, dense_rank() over (partition by p) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t1\n4\t1\n5\t1\n6\t1\n7\t1\n8\t1\n9\t1\n10\t1\n11\t1',
    ],
    [
      `select n, dense_rank() over (partition by p order by v rows between 1 preceding and 1 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, dense_rank() over (partition by p order by v rows between unbounded preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, dense_rank() over (partition by p order by v range between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, dense_rank() over (partition by p order by v groups between 1 preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, dense_rank(1) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Number of arguments for window function denseRank doesn\'t match: passed 1, should be 0. Set `allow_rank_dense_rank_arguments = 1` to restore the legacy behavior of silently ignoring arguments'],
    ],
    [
      `select n, dense_rank()(n) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Number of arguments for window function denseRank doesn\'t match: passed 1, should be 0. Set `allow_rank_dense_rank_arguments = 1` to restore the legacy behavior of silently ignoring arguments'],
    ],
  ],
  denseRank: [
    [
      `select n, denseRank() over (order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t8\n2\t5\n3\t2\n4\t9\n5\t6\n6\t3\n7\t10\n8\t7\n9\t4\n10\t1\n11\t8',
    ],
    [
      `select n, denseRank() over (partition by p order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, denseRank() over (partition by p order by s) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t3\n3\t3\n4\t4\n5\t1\n6\t2\n7\t3\n8\t4\n9\t4\n10\t1\n11\t2',
    ],
    [
      `select n, denseRank() over (order by s desc) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t5\n1\t4\n2\t3\n3\t2\n4\t1\n5\t5\n6\t4\n7\t3\n8\t2\n9\t1\n10\t5\n11\t4',
    ],
    [
      `select n, denseRank() over (partition by p order by d) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t2\n4\t2\n5\t2\n6\t3\n7\t3\n8\t3\n9\t4\n10\t4\n11\t4',
    ],
    [
      `select n, denseRank() over (partition by p) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t1\n4\t1\n5\t1\n6\t1\n7\t1\n8\t1\n9\t1\n10\t1\n11\t1',
    ],
  ],
  first_value: [
    [
      `select n, first_value(x) over (partition by p order by v rows between 1 following and 2 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t9\n1\t1\n2\t2\n3\t7\n4\t10\n5\t2\n6\t\\N\n7\t\\N\n8\t0\n9\t\\N\n10\t1\n11\t\\N',
    ],
    [
      `select n, first_value(x) over (partition by p order by v range between unbounded preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t8\n2\t6\n3\t0\n4\t8\n5\t6\n6\t0\n7\t8\n8\t6\n9\t0\n10\t8\n11\t6',
    ],
    [
      `select n, first_value(x) over (partition by p order by v range between 3 preceding and 1 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t\\N\n2\t\\N\n3\t0\n4\t\\N\n5\t6\n6\t0\n7\t1\n8\t6\n9\t0\n10\t\\N\n11\t6',
    ],
    [
      `select n, first_value(x) respect nulls over (partition by p order by v rows between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t8\n2\t6\n3\t0\n4\t8\n5\t6\n6\t0\n7\t8\n8\t6\n9\t0\n10\t8\n11\t6',
    ],
    [
      `select n, first_value(x) respect nulls over (partition by p order by v rows 2 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t8\n2\t6\n3\t0\n4\t8\n5\t6\n6\t0\n7\t\\N\n8\t6\n9\t9\n10\t8\n11\t\\N',
    ],
    [
      `select n, first_value(x) respect nulls over (partition by p order by v range 2 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t\\N\n2\t6\n3\t0\n4\t\\N\n5\t6\n6\t0\n7\t\\N\n8\t6\n9\t9\n10\t8\n11\t\\N',
    ],
    [
      `select n, first_value(x) ignore nulls over (partition by p order by v ) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t8\n2\t6\n3\t0\n4\t8\n5\t6\n6\t0\n7\t8\n8\t6\n9\t0\n10\t8\n11\t6',
    ],
    [
      `select n, first_value(x) ignore nulls over (partition by p order by v rows between 2 preceding and 1 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t8\n2\t\\N\n3\t0\n4\t8\n5\t6\n6\t0\n7\t1\n8\t6\n9\t9\n10\t\\N\n11\t2',
    ],
    [
      `select n, first_value(x) ignore nulls over (partition by p order by v rows current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t\\N\n2\t6\n3\t9\n4\t1\n5\t\\N\n6\t7\n7\t10\n8\t2\n9\t\\N\n10\t8\n11\t0',
    ],
    [
      `select n, first_value() over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function any requires single argument'],
    ],
    [
      `select n, first_value(n,1) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function any requires single argument'],
    ],
  ],
  lag: [
    [
      `select n, lag(n,1,300) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t300\n1\t300\n2\t0\n3\t1\n4\t2\n5\t3',
    ],
    [
      `select n, lag(l,1,'q') over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\tq\n1\tq\n2\t0\n3\t1\n4\t2\n5\t3',
    ],
    [
      `select n, lag(n,0) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t0\n1\t1\n2\t2\n3\t3\n4\t4\n5\t5',
    ],
    [
      `select n, lag(n,100,5) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t5\n1\t5\n2\t5\n3\t5\n4\t5\n5\t5',
    ],
    [
      `select n, lag(f,1,1) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t1\n1\t1\n2\t0\n3\t0.5\n4\t1\n5\t1.5',
    ],
    [
      `select n, LAG(n) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t1\n4\t2\n5\t3',
    ],
    [
      `select toTypeName(lag(x) over (order by n)) from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) limit 1`,
      'Nullable(UInt64)',
    ],
    [
      `select n, lag(x) over (partition by p order by v ) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t8\n2\t\\N\n3\t0\n4\t\\N\n5\t6\n6\t9\n7\t1\n8\t\\N\n9\t7\n10\t\\N\n11\t2',
    ],
    [
      `select n, lag(v,2) over (partition by p order by v ) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0\n6\t0\n7\t7\n8\t4\n9\t1\n10\t0\n11\t5',
    ],
    [
      `select n, lag(x,1,2,3) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['TOO_MANY_ARGUMENTS_FOR_FUNCTION', `Function 'lag' accepts at most 3 arguments, 4 given`],
    ],
    [
      `select n, lag(x,1,'a') over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NO_COMMON_TYPE', 'There is no supertype for types UInt64, String because some of them are String/FixedString/Enum and some of them are not'],
    ],
    [
      `select n, lag(x,1.5) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['BAD_ARGUMENTS', `Offset must be an integer, 'Float64' given`],
    ],
    [
      `select n, lag(s,1,1) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NO_COMMON_TYPE', 'There is no supertype for types String, UInt8 because some of them are String/FixedString/Enum and some of them are not'],
    ],
  ],
  lagInFrame: [
    [
      `select n, lagInFrame(x) over (partition by p order by v rows between 2 preceding and 1 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t8\n2\t\\N\n3\t0\n4\t\\N\n5\t6\n6\t9\n7\t1\n8\t\\N\n9\t7\n10\t\\N\n11\t2',
    ],
    [
      `select n, lagInFrame(x) over (partition by p order by v range between current row and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t\\N\n2\t\\N\n3\t\\N\n4\t\\N\n5\t\\N\n6\t\\N\n7\t\\N\n8\t\\N\n9\t\\N\n10\t\\N\n11\t\\N',
    ],
    [
      `select n, lagInFrame(v,2) over (partition by p order by v ) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0\n6\t0\n7\t7\n8\t4\n9\t1\n10\t0\n11\t5',
    ],
    [
      `select n, lagInFrame(v,2) over (partition by p order by v rows between current row and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0\n6\t0\n7\t0\n8\t0\n9\t0\n10\t0\n11\t0',
    ],
    [
      `select n, lagInFrame(v,2) over (partition by p order by v rows current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0\n6\t0\n7\t0\n8\t0\n9\t0\n10\t0\n11\t0',
    ],
    [
      `select n, lagInFrame(v,2) over (partition by p order by v range between 1 following and 3 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0\n6\t0\n7\t0\n8\t0\n9\t0\n10\t0\n11\t0',
    ],
    [
      `select n, lagInFrame(v,1,v) over (partition by p order by v rows between 1 preceding and 1 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t4\n3\t0\n4\t7\n5\t4\n6\t1\n7\t8\n8\t5\n9\t2\n10\t0\n11\t6',
    ],
    [
      `select n, lagInFrame(v,1,v) over (partition by p order by v range between 2 preceding and 1 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t7\n2\t4\n3\t0\n4\t7\n5\t4\n6\t1\n7\t8\n8\t5\n9\t2\n10\t0\n11\t6',
    ],
    [
      `select n, lagInFrame(v,1,v) over (partition by p order by v groups between 1 preceding and 1 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t4\n3\t0\n4\t7\n5\t4\n6\t1\n7\t8\n8\t5\n9\t2\n10\t0\n11\t6',
    ],
    [
      `select n, lagInFrame(x,1,'a') over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NO_COMMON_TYPE', 'There is no supertype for types UInt64, String because some of them are String/FixedString/Enum and some of them are not'],
    ],
    [
      `select n, lagInFrame(n,1,-1) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NO_COMMON_TYPE', 'There is no supertype for types Int8, UInt64 because some of them are signed integers and some are unsigned integers, but there is no signed integer type, that can exactly represent all required unsigned integer values'],
    ],
    [
      `select n, lagInFrame(s,1,1) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NO_COMMON_TYPE', 'There is no supertype for types String, UInt8 because some of them are String/FixedString/Enum and some of them are not'],
    ],
    [
      `select n, lagInFrame(n,null) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['BAD_ARGUMENTS', `Offset must be an integer, 'Nullable(Nothing)' given`],
    ],
  ],
  last_value: [
    [
      `select n, last_value(x) over (partition by p order by v rows between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t7\n1\t10\n2\t0\n3\t7\n4\t10\n5\t0\n6\t7\n7\t10\n8\t0\n9\t7\n10\t10\n11\t0',
    ],
    [
      `select n, last_value(x) over (partition by p order by v range between unbounded preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t8\n2\t6\n3\t9\n4\t1\n5\t6\n6\t7\n7\t10\n8\t2\n9\t7\n10\t8\n11\t0',
    ],
    [
      `select n, last_value(x) over (partition by p order by v range 2 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t\\N\n2\t6\n3\t9\n4\t1\n5\t6\n6\t7\n7\t10\n8\t2\n9\t7\n10\t8\n11\t0',
    ],
    [
      `select n, last_value(x) respect nulls over (partition by p order by v rows between 2 preceding and 1 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t8\n2\t\\N\n3\t0\n4\t\\N\n5\t6\n6\t9\n7\t1\n8\t\\N\n9\t7\n10\t\\N\n11\t2',
    ],
    [
      `select n, last_value(x) respect nulls over (partition by p order by v range between current row and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t10\n2\t0\n3\t\\N\n4\t10\n5\t0\n6\t\\N\n7\t10\n8\t0\n9\t\\N\n10\t10\n11\t0',
    ],
    [
      `select n, last_value(x) ignore nulls over (partition by p order by v ) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t8\n2\t6\n3\t9\n4\t1\n5\t6\n6\t7\n7\t10\n8\t2\n9\t7\n10\t8\n11\t0',
    ],
    [
      `select n, last_value(x) ignore nulls over (partition by p order by v rows between current row and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t7\n1\t10\n2\t0\n3\t7\n4\t10\n5\t0\n6\t7\n7\t10\n8\t0\n9\t\\N\n10\t10\n11\t0',
    ],
    [
      `select n, last_value(x) ignore nulls over (partition by p order by v rows current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t\\N\n2\t6\n3\t9\n4\t1\n5\t\\N\n6\t7\n7\t10\n8\t2\n9\t\\N\n10\t8\n11\t0',
    ],
    [
      `select n, last_value(x) ignore nulls over (partition by p order by v range between 1 following and 3 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t7\n1\t10\n2\t0\n3\t7\n4\t10\n5\t0\n6\t\\N\n7\t\\N\n8\t0\n9\t\\N\n10\t\\N\n11\t\\N',
    ],
    [
      `select n, last_value() over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function anyLast requires single argument'],
    ],
    [
      `select n, last_value(n,1) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Aggregate function anyLast requires single argument'],
    ],
  ],
  lead: [
    [
      `select n, lead(n,n) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t0\n1\t3\n2\t0\n3\t0\n4\t0\n5\t0',
    ],
    [
      `select n, lead(n,1,n) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t2\n1\t3\n2\t4\n3\t5\n4\t4\n5\t5',
    ],
    [
      `select n, lead(l) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t2\n1\t3\n2\t4\n3\t5\n4\t\n5\t',
    ],
    [
      `select n, lead(x) ignore nulls over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t2\n1\t3\n2\t4\n3\t5\n4\t\\N\n5\t\\N',
    ],
    [
      `select n, Lead(n) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t2\n1\t3\n2\t4\n3\t5\n4\t0\n5\t0',
    ],
    [
      `select toTypeName(lead(s) over (order by n)) from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) limit 1`,
      'String',
    ],
    [
      `select n, lead(x) over (partition by p order by v ) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t9\n1\t1\n2\t\\N\n3\t7\n4\t10\n5\t2\n6\t\\N\n7\t\\N\n8\t0\n9\t\\N\n10\t\\N\n11\t\\N',
    ],
    [
      `select n, lead(v,2,100) over (partition by p order by v ) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t2\n1\t9\n2\t6\n3\t3\n4\t100\n5\t7\n6\t100\n7\t100\n8\t100\n9\t100\n10\t8\n11\t100',
    ],
    [
      `select n, lead() over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['TOO_FEW_ARGUMENTS_FOR_FUNCTION', 'Function lead takes at least one argument'],
    ],
    [
      `select n, lead(x,-1) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['BAD_ARGUMENTS', 'The offset for function lead must be in (0, 9223372036854775807], -1 given'],
    ],
    [
      `select n, lead(n,1,'a') over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NO_COMMON_TYPE', 'There is no supertype for types UInt64, String because some of them are String/FixedString/Enum and some of them are not'],
    ],
  ],
  leadInFrame: [
    [
      `select n, leadInFrame(x) over (partition by p order by v ) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t\\N\n2\t\\N\n3\t\\N\n4\t\\N\n5\t\\N\n6\t\\N\n7\t\\N\n8\t\\N\n9\t\\N\n10\t\\N\n11\t\\N',
    ],
    [
      `select n, leadInFrame(x) over (partition by p order by v rows between 2 preceding and 1 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t\\N\n2\t\\N\n3\t\\N\n4\t\\N\n5\t\\N\n6\t\\N\n7\t\\N\n8\t\\N\n9\t\\N\n10\t\\N\n11\t\\N',
    ],
    [
      `select n, leadInFrame(x) over (partition by p order by v rows between current row and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t9\n1\t1\n2\t\\N\n3\t7\n4\t10\n5\t2\n6\t\\N\n7\t\\N\n8\t0\n9\t\\N\n10\t\\N\n11\t\\N',
    ],
    [
      `select n, leadInFrame(x) over (partition by p order by v rows current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t\\N\n2\t\\N\n3\t\\N\n4\t\\N\n5\t\\N\n6\t\\N\n7\t\\N\n8\t\\N\n9\t\\N\n10\t\\N\n11\t\\N',
    ],
    [
      `select n, leadInFrame(x) over (partition by p order by v range between 1 following and 3 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t9\n1\t1\n2\t\\N\n3\t7\n4\t10\n5\t2\n6\t\\N\n7\t\\N\n8\t0\n9\t\\N\n10\t\\N\n11\t\\N',
    ],
    [
      `select n, leadInFrame(v,2,100) over (partition by p order by v rows between 1 preceding and 1 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t100\n1\t100\n2\t100\n3\t100\n4\t100\n5\t100\n6\t100\n7\t100\n8\t100\n9\t100\n10\t100\n11\t100',
    ],
    [
      `select n, leadInFrame(v,2,100) over (partition by p order by v rows between current row and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t2\n1\t9\n2\t6\n3\t3\n4\t100\n5\t7\n6\t100\n7\t100\n8\t100\n9\t100\n10\t8\n11\t100',
    ],
    [
      `select n, leadInFrame(v,2,100) over (partition by p order by v range between 2 preceding and 1 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t100\n1\t100\n2\t100\n3\t100\n4\t100\n5\t100\n6\t100\n7\t100\n8\t100\n9\t100\n10\t100\n11\t100',
    ],
    [
      `select n, leadInFrame(v,2,100) over (partition by p order by v groups between 1 preceding and 1 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t100\n1\t100\n2\t100\n3\t100\n4\t100\n5\t100\n6\t100\n7\t100\n8\t100\n9\t100\n10\t100\n11\t100',
    ],
    [
      `select n, leadInFrame() over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['TOO_FEW_ARGUMENTS_FOR_FUNCTION', 'Function leadInFrame takes at least one argument'],
    ],
    [
      `select n, leadInFrame(x,-1) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['BAD_ARGUMENTS', 'The offset for function leadInFrame must be in (0, 9223372036854775807], -1 given'],
    ],
    [
      `select n, leadInFrame(n,1,'a') over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NO_COMMON_TYPE', 'There is no supertype for types UInt64, String because some of them are String/FixedString/Enum and some of them are not'],
    ],
    [
      `select toTypeName(leadInFrame(n,1,-1) over (order by n)) from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) limit 1`,
      ['NO_COMMON_TYPE', 'There is no supertype for types Int8, UInt64 because some of them are signed integers and some are unsigned integers, but there is no signed integer type, that can exactly represent all required unsigned integer values'],
    ],
  ],
  nth_value: [
    [
      `select n, nth_value(x,2) over (partition by p order by v rows between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t9\n1\t\\N\n2\t\\N\n3\t9\n4\t\\N\n5\t\\N\n6\t9\n7\t\\N\n8\t\\N\n9\t9\n10\t\\N\n11\t\\N',
    ],
    [
      `select n, nth_value(x,2) over (partition by p order by v rows 2 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t\\N\n2\t\\N\n3\t9\n4\t\\N\n5\t\\N\n6\t9\n7\t1\n8\t\\N\n9\t7\n10\t\\N\n11\t2',
    ],
    [
      `select n, nth_value(x,2) over (partition by p order by v range between unbounded preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t\\N\n2\t\\N\n3\t9\n4\t\\N\n5\t\\N\n6\t9\n7\t\\N\n8\t\\N\n9\t9\n10\t\\N\n11\t\\N',
    ],
    [
      `select n, nth_value(x,2) over (partition by p order by v range 2 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t\\N\n1\t\\N\n2\t\\N\n3\t9\n4\t1\n5\t\\N\n6\t9\n7\t1\n8\t\\N\n9\t7\n10\t\\N\n11\t2',
    ],
    [
      `select n, nth_value(v,3) over (partition by p order by v rows between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t2\n1\t8\n2\t6\n3\t2\n4\t8\n5\t6\n6\t2\n7\t8\n8\t6\n9\t2\n10\t8\n11\t6',
    ],
    [
      `select n, nth_value(v,3) over (partition by p order by v rows between 2 preceding and 1 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0\n6\t0\n7\t0\n8\t0\n9\t0\n10\t0\n11\t0',
    ],
    [
      `select n, nth_value(v,3) over (partition by p order by v rows 2 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t8\n5\t0\n6\t2\n7\t9\n8\t6\n9\t3\n10\t0\n11\t7',
    ],
    [
      `select n, nth_value(v,3) over (partition by p order by v range between current row and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t2\n1\t9\n2\t6\n3\t3\n4\t0\n5\t7\n6\t0\n7\t0\n8\t0\n9\t0\n10\t8\n11\t0',
    ],
    [
      `select n, nth_value(v,3) over (partition by p order by v range 2 preceding) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0\n6\t2\n7\t9\n8\t6\n9\t3\n10\t0\n11\t7',
    ],
    [
      `select n, nth_value(n,0) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['BAD_ARGUMENTS', 'The offset for function nth_value must be in (1, 9223372036854775807], 0 given'],
    ],
    [
      `select n, nth_value(n,1.5) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['BAD_ARGUMENTS', `Offset must be an integer, 'Float64' given`],
    ],
    [
      `select n, nth_value(n,null) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['BAD_ARGUMENTS', `Offset must be an integer, 'Nullable(Nothing)' given`],
    ],
    [
      `select n, nth_value(x,1) respect nulls over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NOT_IMPLEMENTED', 'Function nth_value does not support RESPECT NULLS'],
    ],
  ],
  ntile: [
    [
      `select n, ntile(3) over (partition by p order by v, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t1\n4\t2\n5\t1\n6\t2\n7\t3\n8\t2\n9\t3\n10\t1\n11\t3',
    ],
    [
      `select n, ntile(3) over (partition by p order by s, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t2\n3\t2\n4\t3\n5\t1\n6\t1\n7\t2\n8\t3\n9\t3\n10\t1\n11\t1',
    ],
    [
      `select n, ntile(3) over (order by s desc, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t3\n1\t2\n2\t2\n3\t1\n4\t1\n5\t3\n6\t2\n7\t2\n8\t1\n9\t1\n10\t3\n11\t3',
    ],
    [
      `select n, ntile(3) over (partition by p order by d, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t1\n4\t1\n5\t1\n6\t2\n7\t2\n8\t2\n9\t3\n10\t3\n11\t3',
    ],
    [
      `select n, ntile(5) over (order by v, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t4\n2\t2\n3\t1\n4\t5\n5\t3\n6\t2\n7\t5\n8\t3\n9\t2\n10\t1\n11\t4',
    ],
    [
      `select n, ntile(5) over (partition by p order by v, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, ntile(5) over (order by s desc, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t4\n1\t3\n2\t2\n3\t1\n4\t1\n5\t5\n6\t3\n7\t2\n8\t2\n9\t1\n10\t5\n11\t4',
    ],
    [
      `select n, ntile(5) over (partition by p order by d, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t2\n4\t2\n5\t2\n6\t3\n7\t3\n8\t3\n9\t4\n10\t4\n11\t4',
    ],
    [
      `select n, ntile(2) over (partition by p order by v range between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t1\n4\t2\n5\t1\n6\t2\n7\t2\n8\t2\n9\t2\n10\t1\n11\t2',
    ],
    [
      `select n, ntile(3) over (partition by p) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'ntile'`],
    ],
    [
      `select n, ntile(2) over (partition by p order by v rows between unbounded preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'ntile'`],
    ],
    [
      `select n, ntile(2) over (partition by p order by v groups between 1 preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'ntile'`],
    ],
    [
      `select n, ntile(2) over () as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'ntile'`],
    ],
  ],
  percent_rank: [
    [
      `select n, percent_rank() over (order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0.7272727272727273\n2\t0.45454545454545453\n3\t0.18181818181818182\n4\t0.9090909090909091\n5\t0.5454545454545454\n6\t0.2727272727272727\n7\t1\n8\t0.6363636363636364\n9\t0.36363636363636365\n10\t0\n11\t0.7272727272727273',
    ],
    [
      `select n, percent_rank() over (partition by p order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0.3333333333333333\n2\t0\n3\t0.3333333333333333\n4\t0.6666666666666666\n5\t0.3333333333333333\n6\t0.6666666666666666\n7\t1\n8\t0.6666666666666666\n9\t1\n10\t0\n11\t1',
    ],
    [
      `select n, percent_rank() over (partition by p order by s) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0.3333333333333333\n2\t0.6666666666666666\n3\t0.6666666666666666\n4\t1\n5\t0\n6\t0.3333333333333333\n7\t0.6666666666666666\n8\t1\n9\t1\n10\t0\n11\t0.3333333333333333',
    ],
    [
      `select n, percent_rank() over (order by s desc) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0.8181818181818182\n1\t0.5454545454545454\n2\t0.36363636363636365\n3\t0.18181818181818182\n4\t0\n5\t0.8181818181818182\n6\t0.5454545454545454\n7\t0.36363636363636365\n8\t0.18181818181818182\n9\t0\n10\t0.8181818181818182\n11\t0.5454545454545454',
    ],
    [
      `select n, percent_rank() over (partition by p order by d) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0.3333333333333333\n4\t0.3333333333333333\n5\t0.3333333333333333\n6\t0.6666666666666666\n7\t0.6666666666666666\n8\t0.6666666666666666\n9\t1\n10\t1\n11\t1',
    ],
    [
      `select n, percent_rank() over (partition by p) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0\n6\t0\n7\t0\n8\t0\n9\t0\n10\t0\n11\t0',
    ],
    [
      `select n, percent_rank() over (partition by p order by v range between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0.3333333333333333\n2\t0\n3\t0.3333333333333333\n4\t0.6666666666666666\n5\t0.3333333333333333\n6\t0.6666666666666666\n7\t1\n8\t0.6666666666666666\n9\t1\n10\t0\n11\t1',
    ],
    [
      `select n, percent_rank() over () as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0\n6\t0\n7\t0\n8\t0\n9\t0\n10\t0\n11\t0',
    ],
    [
      `select n, percent_rank() over (partition by p) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0',
    ],
    [
      `select n, percent_rank() over (partition by p order by v rows between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'percentRank'`],
    ],
    [
      `select n, percent_rank() over (partition by p order by v rows between 1 preceding and 1 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'percentRank'`],
    ],
    [
      `select n, percent_rank() over (partition by p order by v rows between unbounded preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'percentRank'`],
    ],
    [
      `select n, percent_rank() over (partition by p order by v groups between 1 preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      ['BAD_ARGUMENTS', `Unsupported window frame type for function 'percentRank'`],
    ],
  ],
  percentRank: [
    [
      `select n, percentRank() over (order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0.7272727272727273\n2\t0.45454545454545453\n3\t0.18181818181818182\n4\t0.9090909090909091\n5\t0.5454545454545454\n6\t0.2727272727272727\n7\t1\n8\t0.6363636363636364\n9\t0.36363636363636365\n10\t0\n11\t0.7272727272727273',
    ],
    [
      `select n, percentRank() over (partition by p order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0.3333333333333333\n2\t0\n3\t0.3333333333333333\n4\t0.6666666666666666\n5\t0.3333333333333333\n6\t0.6666666666666666\n7\t1\n8\t0.6666666666666666\n9\t1\n10\t0\n11\t1',
    ],
    [
      `select n, percentRank() over (partition by p order by s) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0.3333333333333333\n2\t0.6666666666666666\n3\t0.6666666666666666\n4\t1\n5\t0\n6\t0.3333333333333333\n7\t0.6666666666666666\n8\t1\n9\t1\n10\t0\n11\t0.3333333333333333',
    ],
    [
      `select n, percentRank() over (order by s desc) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0.8181818181818182\n1\t0.5454545454545454\n2\t0.36363636363636365\n3\t0.18181818181818182\n4\t0\n5\t0.8181818181818182\n6\t0.5454545454545454\n7\t0.36363636363636365\n8\t0.18181818181818182\n9\t0\n10\t0.8181818181818182\n11\t0.5454545454545454',
    ],
    [
      `select n, percentRank() over (partition by p order by d) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0.3333333333333333\n4\t0.3333333333333333\n5\t0.3333333333333333\n6\t0.6666666666666666\n7\t0.6666666666666666\n8\t0.6666666666666666\n9\t1\n10\t1\n11\t1',
    ],
    [
      `select n, percentRank() over (partition by p) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t0\n1\t0\n2\t0\n3\t0\n4\t0\n5\t0\n6\t0\n7\t0\n8\t0\n9\t0\n10\t0\n11\t0',
    ],
  ],
  rank: [
    [
      `select n, rank() over (order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t9\n2\t6\n3\t3\n4\t11\n5\t7\n6\t4\n7\t12\n8\t8\n9\t5\n10\t1\n11\t9',
    ],
    [
      `select n, rank() over (partition by p order by v) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, rank() over (order by s desc) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t10\n1\t7\n2\t5\n3\t3\n4\t1\n5\t10\n6\t7\n7\t5\n8\t3\n9\t1\n10\t10\n11\t7',
    ],
    [
      `select n, rank() over (partition by p order by d) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t2\n4\t2\n5\t2\n6\t3\n7\t3\n8\t3\n9\t4\n10\t4\n11\t4',
    ],
    [
      `select n, rank() over (partition by p order by v rows between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, rank() over (partition by p order by v rows between 1 preceding and 1 following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, rank() over (partition by p order by v rows between unbounded preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, rank() over (partition by p order by v groups between 1 preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, rank() over () as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t1\n4\t1\n5\t1\n6\t1\n7\t1\n8\t1\n9\t1\n10\t1\n11\t1',
    ],
    [
      `select n, rank(1) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Number of arguments for window function rank doesn\'t match: passed 1, should be 0. Set `allow_rank_dense_rank_arguments = 1` to restore the legacy behavior of silently ignoring arguments'],
    ],
    [
      `select n, rank()(n) over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Number of arguments for window function rank doesn\'t match: passed 1, should be 0. Set `allow_rank_dense_rank_arguments = 1` to restore the legacy behavior of silently ignoring arguments'],
    ],
  ],
  row_number: [
    [
      `select n, row_number() over (order by v, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t9\n2\t6\n3\t3\n4\t11\n5\t7\n6\t4\n7\t12\n8\t8\n9\t5\n10\t2\n11\t10',
    ],
    [
      `select n, row_number() over (partition by p order by v, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, row_number() over (partition by p order by s, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t3\n3\t3\n4\t4\n5\t1\n6\t2\n7\t3\n8\t4\n9\t4\n10\t1\n11\t2',
    ],
    [
      `select n, row_number() over (partition by p order by d, n) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t2\n4\t2\n5\t2\n6\t3\n7\t3\n8\t3\n9\t4\n10\t4\n11\t4',
    ],
    [
      `select n, row_number() over (partition by p) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t1\n2\t1\n3\t2\n4\t2\n5\t2\n6\t3\n7\t3\n8\t3\n9\t4\n10\t4\n11\t4',
    ],
    [
      `select n, row_number() over (partition by p order by v rows between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, row_number() over (partition by p order by v rows between unbounded preceding and current row) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, row_number() over (partition by p order by v range between unbounded preceding and unbounded following) as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t1\n3\t2\n4\t3\n5\t2\n6\t3\n7\t4\n8\t3\n9\t4\n10\t1\n11\t4',
    ],
    [
      `select n, row_number() over () as r from (select number as n, number%3 as p, (number*7)%10 as v, if(number%4=1,null,number*3%11) as x, toString(number%5) as s, toDate('2024-01-01')+intDiv(number,2) as d from numbers(12)) order by n`,
      '0\t1\n1\t2\n2\t3\n3\t4\n4\t5\n5\t6\n6\t7\n7\t8\n8\t9\n9\t10\n10\t11\n11\t12',
    ],
    [
      'select row_number()',
      ['BAD_ARGUMENTS', `The function 'row_number' can only be used as a window function, not as an aggregate function`],
    ],
    [
      `select n, row_number() respect nulls over (partition by p order by n) as r from (select number as n, number%2 as p, if(number=1,null,number) as x, toString(number) as s, toLowCardinality(toString(number)) as l, [number] as a, number/2 as f, toDate('2024-01-01')+number as d from numbers(6)) order by n`,
      ['NOT_IMPLEMENTED', 'Function row_number does not support RESPECT NULLS'],
    ],
  ],
});
