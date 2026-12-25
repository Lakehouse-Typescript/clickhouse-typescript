import test from 'node:test';
import { checkCases, withEngine } from './helpers/sql-cases.mjs';

test('states merge in the background: values and moments', async () => {
  await withEngine(async (engine) => {
    await engine.execute(
      'CREATE TABLE merge_values (g UInt8, a AggregateFunction(any_respect_nulls, Nullable(UInt64)), l AggregateFunction(anyLast_respect_nulls, Nullable(UInt64)), o AggregateFunction(singleValueOrNull, UInt8), w AggregateFunction(skewPop, Float64), r AggregateFunction(kurtSamp, Float64), d AggregateFunction(deltaSum, UInt64), t AggregateFunction(deltaSumTimestamp, UInt64, UInt64), c AggregateFunction(regr_count, Float64, UInt64)) ENGINE = AggregatingMergeTree ORDER BY g',
    );
    await engine.execute(
      'INSERT INTO merge_values SELECT n % 2 AS g, any_respect_nullsState(x), anyLast_respect_nullsState(x), singleValueOrNullState(k), skewPopState(v), kurtSampState(v), deltaSumState(n), deltaSumTimestampState(n, n), regr_countState(v, n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(20)) GROUP BY g',
    );
    await engine.execute(
      'INSERT INTO merge_values SELECT n % 2 AS g, any_respect_nullsState(x), anyLast_respect_nullsState(x), singleValueOrNullState(k), skewPopState(v), kurtSampState(v), deltaSumState(n), deltaSumTimestampState(n, n), regr_countState(v, n) FROM (SELECT number + 20 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(15)) GROUP BY g',
    );
    await engine.execute(
      'INSERT INTO merge_values SELECT n % 2 AS g, any_respect_nullsState(x), anyLast_respect_nullsState(x), singleValueOrNullState(k), skewPopState(v), kurtSampState(v), deltaSumState(n), deltaSumTimestampState(n, n), regr_countState(v, n) FROM (SELECT number + 35 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(1)) GROUP BY g',
    );
    await checkCases(engine, [
      ['SELECT g, any_respect_nullsMerge(a) FROM merge_values GROUP BY g ORDER BY g', '0\t\\N\n1\t1'],
      ['SELECT g, anyLast_respect_nullsMerge(l) FROM merge_values GROUP BY g ORDER BY g', '0\t34\n1\t35'],
      ['SELECT g, singleValueOrNullMerge(o) FROM merge_values GROUP BY g ORDER BY g', '0\t\\N\n1\t\\N'],
      ['SELECT g, skewPopMerge(w) FROM merge_values GROUP BY g ORDER BY g', '0\t-0.111279900835875\n1\t0.16805333977904807'],
      ['SELECT g, kurtSampMerge(r) FROM merge_values GROUP BY g ORDER BY g', '0\t1.559169475483437\n1\t1.6576974665229496'],
      ['SELECT g, deltaSumMerge(d) FROM merge_values GROUP BY g ORDER BY g', '0\t34\n1\t34'],
      ['SELECT g, deltaSumTimestampMerge(t) FROM merge_values GROUP BY g ORDER BY g', '0\t34\n1\t34'],
      ['SELECT g, regr_countMerge(c) FROM merge_values GROUP BY g ORDER BY g', '0\t18\n1\t18'],
    ]);
    await engine.execute('OPTIMIZE TABLE merge_values FINAL');
    await checkCases(engine, [
      ['SELECT count() FROM merge_values', '2'],
      ['SELECT finalizeAggregation(a), hex(a) FROM merge_values ORDER BY g', '\\N\t02\n1\t03000100000000000000'],
      [
        'SELECT finalizeAggregation(l), hex(l) FROM merge_values ORDER BY g',
        '34\t03002200000000000000\n35\t03002300000000000000',
      ],
      ['SELECT finalizeAggregation(o), hex(o) FROM merge_values ORDER BY g', '\\N\t00\n\\N\t00'],
      [
        'SELECT finalizeAggregation(w), hex(w) FROM merge_values ORDER BY g',
        '-0.111279900835875\t00000000000032400000000000186D400000000060DCAF4000000040C365F340\n0.16805333977904807\t00000000000032400000000000E86A40000000006019AB40000000801C38EF40',
      ],
      [
        'SELECT finalizeAggregation(r), hex(r) FROM merge_values ORDER BY g',
        '1.559169475483437\t00000000000032400000000000186D400000000060DCAF4000000040C365F340000000873E013941\n1.6576974665229496\t00000000000032400000000000E86A40000000006019AB40000000801C38EF40000000CB415D3341',
      ],
      [
        'SELECT finalizeAggregation(d), hex(d) FROM merge_values ORDER BY g',
        '34\t22000000000000000000000000000000220000000000000001\n34\t22000000000000000100000000000000230000000000000001',
      ],
      [
        'SELECT finalizeAggregation(t), hex(t) FROM merge_values ORDER BY g',
        '34\t2200000000000000000000000000000000000000000000002200000000000000220000000000000001\n34\t2200000000000000010000000000000001000000000000002300000000000000230000000000000001',
      ],
      ['SELECT finalizeAggregation(c), hex(c) FROM merge_values ORDER BY g', '18\t1200000000000000\n18\t1200000000000000'],
    ]);
  });
});

test('states merge in the background: counts of values', async () => {
  await withEngine(async (engine) => {
    await engine.execute(
      'CREATE TABLE merge_counts (g UInt8, e AggregateFunction(entropy, String), h AggregateFunction(histogram(5), UInt64), a AggregateFunction(approx_top_k(3), String), s AggregateFunction(approx_top_sum(3), String, UInt64), c AggregateFunction(cramersV, UInt8, UInt8), u AggregateFunction(uniqTheta, UInt64)) ENGINE = AggregatingMergeTree ORDER BY g',
    );
    await engine.execute(
      'INSERT INTO merge_counts SELECT n % 2 AS g, entropyState(s), histogramState(5)(n), approx_top_kState(3)(s), approx_top_sumState(3)(s, n), cramersVState(k, b), uniqThetaState(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(20)) GROUP BY g',
    );
    await engine.execute(
      'INSERT INTO merge_counts SELECT n % 2 AS g, entropyState(s), histogramState(5)(n), approx_top_kState(3)(s), approx_top_sumState(3)(s, n), cramersVState(k, b), uniqThetaState(n) FROM (SELECT number + 20 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(15)) GROUP BY g',
    );
    await engine.execute(
      'INSERT INTO merge_counts SELECT n % 2 AS g, entropyState(s), histogramState(5)(n), approx_top_kState(3)(s), approx_top_sumState(3)(s, n), cramersVState(k, b), uniqThetaState(n) FROM (SELECT number + 35 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(1)) GROUP BY g',
    );
    await checkCases(engine, [
      ['SELECT g, entropyMerge(e) FROM merge_counts GROUP BY g ORDER BY g', '0\t2.3082708345352603\n1\t2.3082708345352603'],
      [
        'SELECT g, histogramMerge(5)(h) FROM merge_counts GROUP BY g ORDER BY g',
        '0\t[(0,7,4),(7,15,4),(15,22.5,3.875),(22.5,29,3.125),(29,34,3)]\n1\t[(1,8,4),(8,16,4),(16,23.5,3.875),(23.5,30,3.125),(30,35,3)]',
      ],
      [
        'SELECT g, approx_top_kMerge(3)(a) FROM merge_counts GROUP BY g ORDER BY g',
        '0\t[(\'2\',4,0),(\'0\',4,0),(\'4\',4,0)]\n1\t[(\'3\',4,0),(\'1\',4,0),(\'0\',4,0)]',
      ],
      [
        'SELECT g, approx_top_sumMerge(3)(s) FROM merge_counts GROUP BY g ORDER BY g',
        '0\t[(\'4\',76,0),(\'2\',68,0),(\'0\',60,0)]\n1\t[(\'0\',80,0),(\'3\',72,0),(\'1\',64,0)]',
      ],
      ['SELECT g, cramersVMerge(c) FROM merge_counts GROUP BY g ORDER BY g', '0\tnan\n1\tnan'],
      ['SELECT g, uniqThetaMerge(u) FROM merge_counts GROUP BY g ORDER BY g', '0\t18\n1\t18'],
    ]);
    await engine.execute('OPTIMIZE TABLE merge_counts FINAL');
    await checkCases(engine, [
      ['SELECT count() FROM merge_counts', '2'],
      [
        'SELECT finalizeAggregation(e), hex(e) FROM merge_counts ORDER BY g',
        '2.3082708345352603\t0581975AA9C2A06ECDFC2CA9EE286268DE03000000000000001CBD58166F514200C648CCFA8F48103C0400000000000000ADDF864E8EE5D47DB8518C4A051D02640400000000000000AEDFF4B9D0390B261B545B90DC1EC56C0400000000000000DF006C40673C88A040BDB06AAE278CAD0300000000000000\n2.3082708345352603\t0581975AA9C2A06ECDFC2CA9EE286268DE04000000000000001CBD58166F514200C648CCFA8F48103C0300000000000000ADDF864E8EE5D47DB8518C4A051D02640400000000000000AEDFF4B9D0390B261B545B90DC1EC56C0300000000000000DF006C40673C88A040BDB06AAE278CAD0400000000000000',
      ],
      [
        'SELECT finalizeAggregation(h), hex(h) FROM merge_counts ORDER BY g',
        '[(0,7,4),(7,15,4),(15,22.5,3.875),(22.5,29,3.125),(29,34,3)]\t0000000000000000000000000000414008000000000000084000000000000010400000000000002640000000000000104000000000000031400000000000000040000000000000354000000000000000400000000000003A4000000000000008400000000000003E40000000000000F03F0000000000004040000000000000F03F0000000000004140000000000000F03F\n[(1,8,4),(8,16,4),(16,23.5,3.875),(23.5,30,3.125),(30,35,3)]\t000000000000F03F000000000080414008000000000000104000000000000010400000000000002840000000000000104000000000000032400000000000000040000000000000364000000000000000400000000000003B4000000000000008400000000000003F40000000000000F03F0000000000804040000000000000F03F0000000000804140000000000000F03F',
      ],
      [
        'SELECT finalizeAggregation(a), hex(a) FROM merge_counts ORDER BY g',
        '[(\'0\',4,0),(\'2\',4,0),(\'4\',4,0)]\t0501300400013404000132040001330300013103004000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000\n[(\'1\',4,0),(\'3\',4,0),(\'0\',4,0)]\t0501310400013004000133040001340300013203004000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      ],
      [
        'SELECT finalizeAggregation(s), hex(s) FROM merge_counts ORDER BY g',
        '[(\'4\',76,0),(\'2\',68,0),(\'0\',60,0)]\t0501344C000132440001303C0001333600013130004000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000\n[(\'0\',80,0),(\'3\',72,0),(\'1\',64,0)]\t0501305000013348000131400001343900013233004000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      ],
      [
        'SELECT finalizeAggregation(c), hex(c) FROM merge_counts ORDER BY g',
        'nan\t120000000000000003D2D33DBDEA4FD1AC06000000000000004769A5692A31096206000000000000007C758E394E655F080600000000000000017C758E394E655F08120000000000000003D2D33DBDEA4FD1AC7C758E394E655F0806000000000000004769A5692A3109627C758E394E655F0806000000000000007C758E394E655F087C758E394E655F080600000000000000\nnan\t120000000000000003D2D33DBDEA4FD1AC06000000000000004769A5692A31096206000000000000007C758E394E655F080600000000000000014769A5692A310962120000000000000003D2D33DBDEA4FD1AC4769A5692A31096206000000000000007C758E394E655F084769A5692A31096206000000000000004769A5692A3109624769A5692A3109620600000000000000',
      ],
      [
        'SELECT finalizeAggregation(u), hex(u) FROM merge_counts ORDER BY g',
        '18\tA00102030300001ACC93120000000000000040DE2EE1C9DB3D08698BB991B8685708FE162113FB98BC10919DF55CF66FBA119BA3841106DDC91BC397FC1281709D1E23A55B381AFD741FE56B61EEC88044203EBADCA36F6FB620CB5D302DF6C43C28D5B943D7862936299AD4182833A6A12D5CAB5440133D793DB7621A298D094B48643D126E8BD73B49DC9FFCB1D447286FCF16B50168520E72D82D23774BB9357E\n18\tA00102030300001ACC931200000000000000FB38798913248F01E2DACF9FCDEABE0415F97DCBBD86A105BD3273724691CC144FF24DE0BC0CAE1C6DA916BC4A66611E1AD1300B998C2F22F796FBD50949AA2567D0F76013084C2E46E2C432AB245535571EC49CAF41973AC234E6E259841D3B67F8ADF578D98B3FE1EE28E20AD8CD44E30C3516C90AEE4EBA40B3C1DA06695DAC3FEAD8311A0A7BE0F48BEA9983C37C',
      ],
    ]);
  });
});

test('states merge in the background: tests of samples', async () => {
  await withEngine(async (engine) => {
    await engine.execute(
      'CREATE TABLE merge_tests (g UInt8, m AggregateFunction(mannWhitneyUTest, Float64, UInt8), o AggregateFunction(studentTTestOneSample, Float64, Float64), w AggregateFunction(welchTTest, Float64, UInt8), r AggregateFunction(rankCorr, Float64, UInt64)) ENGINE = AggregatingMergeTree ORDER BY g',
    );
    await engine.execute(
      'INSERT INTO merge_tests SELECT n % 2 AS g, mannWhitneyUTestState(v, n % 3 = 0), studentTTestOneSampleState(v, 1.5), welchTTestState(v, n % 3 = 0), rankCorrState(v, n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(20)) GROUP BY g',
    );
    await engine.execute(
      'INSERT INTO merge_tests SELECT n % 2 AS g, mannWhitneyUTestState(v, n % 3 = 0), studentTTestOneSampleState(v, 1.5), welchTTestState(v, n % 3 = 0), rankCorrState(v, n) FROM (SELECT number + 20 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(15)) GROUP BY g',
    );
    await engine.execute(
      'INSERT INTO merge_tests SELECT n % 2 AS g, mannWhitneyUTestState(v, n % 3 = 0), studentTTestOneSampleState(v, 1.5), welchTTestState(v, n % 3 = 0), rankCorrState(v, n) FROM (SELECT number + 35 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(1)) GROUP BY g',
    );
    await checkCases(engine, [
      [
        'SELECT g, mannWhitneyUTestMerge(m) FROM merge_tests GROUP BY g ORDER BY g',
        '0\t(45,0.4259751115136057)\n1\t(36,0.9626492841297098)',
      ],
      [
        'SELECT g, studentTTestOneSampleMerge(o) FROM merge_tests GROUP BY g ORDER BY g',
        '0\t(6.919427635276803,0.000002480105033304297)\n1\t(6.99363992040892,0.000002163404589941048)',
      ],
      [
        'SELECT g, welchTTestMerge(w) FROM merge_tests GROUP BY g ORDER BY g',
        '0\t(0.8267885492397503,0.4288023373128255)\n1\t(0,1)',
      ],
      ['SELECT g, rankCorrMerge(r) FROM merge_tests GROUP BY g ORDER BY g', '0\t0.2693498452012384\n1\t0.1207430340557275'],
    ]);
    await engine.execute('OPTIMIZE TABLE merge_tests FINAL');
    await checkCases(engine, [
      ['SELECT count() FROM merge_tests', '2'],
      [
        'SELECT finalizeAggregation(m), hex(m) FROM merge_tests ORDER BY g',
        '(45,0.4259751115136057)\t0C0600000000008034400000000000802F400000000000001940000000000000F83F00000000004031400000000000002940000000000000084000000000008037400000000000002C400000000000802240000000000000394000000000004034400000000000000000000000000000264000000000000036400000000000001F400000000000C032400000000000001240\n(36,0.9626492841297098)\t0C060000000000802440000000000000E83F000000000040354000000000008027400000000000001C400000000000C03640000000000000324000000000000021400000000000000E4000000000008033400000000000802D4000000000000015400000000000001640000000000080304000000000000002400000000000802A4000000000004038400000000000002440',
      ],
      [
        'SELECT finalizeAggregation(o), hex(o) FROM merge_tests ORDER BY g',
        '(6.919427635276803,0.000002480105033304297)\t00000000000032400000000000186D400000000060DCAF400000000000000000\n(6.99363992040892,0.000002163404589941048)\t00000000000032400000000000E86A40000000006019AB400000000000000000',
      ],
      [
        'SELECT finalizeAggregation(w), hex(w) FROM merge_tests ORDER BY g',
        '(0.8267885492397503,0.4288023373128255)\t000000000000284000000000000018400000000000186540000000000000504000000000A0C2A7400000000080339040\n(0,1)\t000000000000284000000000000018400000000000F061400000000000F051400000000000F3A14000000000C04C9240',
      ],
      [
        'SELECT finalizeAggregation(r), hex(r) FROM merge_tests ORDER BY g',
        '0.2693498452012384\t1212000000000000000000000000008034400000000000802F4000000000000026400000000000001940000000000000F83F0000000000003640000000000040314000000000000029400000000000001F40000000000000084000000000008037400000000000C032400000000000002C40000000000080224000000000000012400000000000003940000000000040344000000000000000000000000000000040000000000000104000000000000018400000000000002040000000000000244000000000000028400000000000002C40000000000000304000000000000032400000000000003440000000000000364000000000000038400000000000003A400000000000003C400000000000003E4000000000000040400000000000004140\n0.1207430340557275\t121200000000008024400000000000001640000000000000E83F0000000000403540000000000080304000000000008027400000000000001C4000000000000002400000000000C0364000000000000032400000000000802A4000000000000021400000000000000E40000000000040384000000000008033400000000000802D4000000000000024400000000000001540000000000000F03F000000000000084000000000000014400000000000001C40000000000000224000000000000026400000000000002A400000000000002E40000000000000314000000000000033400000000000003540000000000000374000000000000039400000000000003B400000000000003D400000000000003F4000000000008040400000000000804140',
      ],
    ]);
  });
});

test('states merge in the background: arrays and samples', async () => {
  await withEngine(async (engine) => {
    await engine.execute(
      `CREATE TABLE merge_arrays (g UInt8, i AggregateFunction(groupArrayIntersect, Array(UInt8)), p AggregateFunction(groupArraySample(3, 7), UInt64), m AggregateFunction(sumMappedArrays, Array(UInt8), Array(UInt64)), f AggregateFunction(groupFormat('CSV'), UInt64, String), h AggregateFunction(hierarchicalKMeans(2, 16, 20, 5, 1), Array(Float32)), l AggregateFunction(largestTriangleThreeBuckets(4), UInt64, Float64)) ENGINE = AggregatingMergeTree ORDER BY g`,
    );
    await engine.execute(
      `INSERT INTO merge_arrays SELECT n % 2 AS g, groupArrayIntersectState([k, 1, 2]), groupArraySampleState(3, 7)(n), sumMappedArraysState([k], [n]), groupFormatState('CSV')(n, s), hierarchicalKMeansState(2, 16, 20, 5, 1)([toFloat32(n), toFloat32(v)]), largestTriangleThreeBucketsState(4)(n, v) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(20)) GROUP BY g`,
    );
    await engine.execute(
      `INSERT INTO merge_arrays SELECT n % 2 AS g, groupArrayIntersectState([k, 1, 2]), groupArraySampleState(3, 7)(n), sumMappedArraysState([k], [n]), groupFormatState('CSV')(n, s), hierarchicalKMeansState(2, 16, 20, 5, 1)([toFloat32(n), toFloat32(v)]), largestTriangleThreeBucketsState(4)(n, v) FROM (SELECT number + 20 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(15)) GROUP BY g`,
    );
    await engine.execute(
      `INSERT INTO merge_arrays SELECT n % 2 AS g, groupArrayIntersectState([k, 1, 2]), groupArraySampleState(3, 7)(n), sumMappedArraysState([k], [n]), groupFormatState('CSV')(n, s), hierarchicalKMeansState(2, 16, 20, 5, 1)([toFloat32(n), toFloat32(v)]), largestTriangleThreeBucketsState(4)(n, v) FROM (SELECT number + 35 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(1)) GROUP BY g`,
    );
    await checkCases(engine, [
      ['SELECT g, groupArrayIntersectMerge(i) FROM merge_arrays GROUP BY g ORDER BY g', '0\t[1,2]\n1\t[1,2]'],
      ['SELECT g, groupArraySampleMerge(3, 7)(p) FROM merge_arrays GROUP BY g ORDER BY g', '0\t[2,4,16]\n1\t[3,23,17]'],
      [
        'SELECT g, sumMappedArraysMerge(m) FROM merge_arrays GROUP BY g ORDER BY g',
        '0\t([0,1,2],[90,114,102])\n1\t([0,1,2],[108,96,120])',
      ],
      [
        `SELECT g, groupFormatMerge('CSV')(f) FROM merge_arrays GROUP BY g ORDER BY g`,
        '0\t0,"0"\\n2,"2"\\n4,"4"\\n6,"1"\\n8,"3"\\n10,"0"\\n12,"2"\\n14,"4"\\n16,"1"\\n18,"3"\\n20,"0"\\n22,"2"\\n24,"4"\\n26,"1"\\n28,"3"\\n30,"0"\\n32,"2"\\n34,"4"\\n\n1\t1,"1"\\n3,"3"\\n5,"0"\\n7,"2"\\n9,"4"\\n11,"1"\\n13,"3"\\n15,"0"\\n17,"2"\\n19,"4"\\n21,"1"\\n23,"3"\\n25,"0"\\n27,"2"\\n29,"4"\\n31,"1"\\n33,"3"\\n35,"0"\\n',
      ],
      [
        'SELECT g, hierarchicalKMeansMerge(2, 16, 20, 5, 1)(h) FROM merge_arrays GROUP BY g ORDER BY g',
        '0\t[[22,6.6666665],[7,8.625]]\n1\t[[23,16.916666],[8,18.875]]',
      ],
      [
        'SELECT g, largestTriangleThreeBucketsMerge(4)(l) FROM merge_arrays GROUP BY g ORDER BY g',
        '0\t[(0,0),(2,20.5),(20,3),(34,20.25)]\n1\t[(1,10.25),(5,0.75),(27,24.25),(35,5.25)]',
      ],
    ]);
    await engine.execute('OPTIMIZE TABLE merge_arrays FINAL');
    await checkCases(engine, [
      ['SELECT count() FROM merge_arrays', '2'],
      ['SELECT finalizeAggregation(i), hex(i) FROM merge_arrays ORDER BY g', '[1,2]\t02020102\n[1,2]\t03020102'],
      [
        'SELECT finalizeAggregation(p), hex(p) FROM merge_arrays ORDER BY g',
        '[2,4,16]\t0302000000000000000400000000000000100000000000000012000000000000002A363336343133363232333834363739333030352030203136323833393331303031373836393834343237\n[3,23,17]\t0303000000000000001700000000000000110000000000000012000000000000002A363336343133363232333834363739333030352030203130363534313330303330303737383237343037',
      ],
      [
        'SELECT finalizeAggregation(m), hex(m) FROM merge_arrays ORDER BY g',
        '([0,1,2],[90,114,102])\t03005A00000000000000017200000000000000026600000000000000\n([0,1,2],[108,96,120])\t03006C00000000000000016000000000000000027800000000000000',
      ],
      [
        'SELECT finalizeAggregation(f), hex(f) FROM merge_arrays ORDER BY g',
        '0,"0"\\n2,"2"\\n4,"4"\\n6,"1"\\n8,"3"\\n10,"0"\\n12,"2"\\n14,"4"\\n16,"1"\\n18,"3"\\n20,"0"\\n22,"2"\\n24,"4"\\n26,"1"\\n28,"3"\\n30,"0"\\n32,"2"\\n34,"4"\\n\t0212000000000000000002000000000000000400000000000000060000000000000008000000000000000A000000000000000C000000000000000E00000000000000100000000000000012000000000000001400000000000000160000000000000018000000000000001A000000000000001C000000000000001E0000000000000020000000000000002200000000000000013001320134013101330130013201340131013301300132013401310133013001320134\n1,"1"\\n3,"3"\\n5,"0"\\n7,"2"\\n9,"4"\\n11,"1"\\n13,"3"\\n15,"0"\\n17,"2"\\n19,"4"\\n21,"1"\\n23,"3"\\n25,"0"\\n27,"2"\\n29,"4"\\n31,"1"\\n33,"3"\\n35,"0"\\n\t0212010000000000000003000000000000000500000000000000070000000000000009000000000000000B000000000000000D000000000000000F00000000000000110000000000000013000000000000001500000000000000170000000000000019000000000000001B000000000000001D000000000000001F0000000000000021000000000000002300000000000000013101330130013201340131013301300132013401310133013001320134013101330130',
      ],
      [
        'SELECT finalizeAggregation(h), hex(h) FROM merge_arrays ORDER BY g',
        '[[22,6.6666665],[7,8.625]]\t02120A000000410000C840000090410000F8400000C040000030410000A041000040400000E041000014412836333634313336323233383436373933303035203020393136313038333631383839373739353637\n[[23,16.916666],[8,18.875]]\t02120A000010410000844100009841000090410000E0400000AA410000A841000054410000E84100009C412A363336343133363232333834363739333030352030203133343830383631313534303538313932373731',
      ],
      [
        'SELECT finalizeAggregation(l), hex(l) FROM merge_arrays ORDER BY g',
        '[(0,0),(2,20.5),(20,3),(34,20.25)]\t121200000000000000000000000000000040000000000000104000000000000018400000000000002040000000000000244000000000000028400000000000002C40000000000000304000000000000032400000000000003440000000000000364000000000000038400000000000003A400000000000003C400000000000003E4000000000000040400000000000004140000000000000000000000000008034400000000000802F4000000000000026400000000000001940000000000000F83F0000000000003640000000000040314000000000000029400000000000001F40000000000000084000000000008037400000000000C032400000000000002C400000000000802240000000000000124000000000000039400000000000403440\n[(1,10.25),(5,0.75),(27,24.25),(35,5.25)]\t1212000000000000F03F000000000000084000000000000014400000000000001C40000000000000224000000000000026400000000000002A400000000000002E40000000000000314000000000000033400000000000003540000000000000374000000000000039400000000000003B400000000000003D400000000000003F400000000000804040000000000080414000000000008024400000000000001640000000000000E83F0000000000403540000000000080304000000000008027400000000000001C4000000000000002400000000000C0364000000000000032400000000000802A4000000000000021400000000000000E40000000000040384000000000008033400000000000802D4000000000000024400000000000001540',
      ],
    ]);
  });
});

test('states merge in the background: combinators', async () => {
  await withEngine(async (engine) => {
    await engine.execute(
      'CREATE TABLE merge_combinators (g UInt8, a AggregateFunction(sumResample(0, 3, 1), UInt64, UInt8), b AggregateFunction(sumArgMax, UInt64, Float64), c AggregateFunction(avgArgMin, UInt64, Float64), d AggregateFunction(skewPopIf, Float64, UInt8), e AggregateFunction(deltaSumOrNull, UInt64), f AggregateFunction(entropyArray, Array(UInt8)), h AggregateFunction(kurtPopForEach, Array(Float64)), i AggregateFunction(histogramDistinct(3), UInt8)) ENGINE = AggregatingMergeTree ORDER BY g',
    );
    await engine.execute(
      'INSERT INTO merge_combinators SELECT n % 2 AS g, sumResampleState(0, 3, 1)(n, k), sumArgMaxState(n, v), avgArgMinState(n, v), skewPopIfState(v, b = 1), deltaSumOrNullState(n), entropyArrayState([k, b]), kurtPopForEachState([v, v * 2]), histogramDistinctState(3)(k) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(20)) GROUP BY g',
    );
    await engine.execute(
      'INSERT INTO merge_combinators SELECT n % 2 AS g, sumResampleState(0, 3, 1)(n, k), sumArgMaxState(n, v), avgArgMinState(n, v), skewPopIfState(v, b = 1), deltaSumOrNullState(n), entropyArrayState([k, b]), kurtPopForEachState([v, v * 2]), histogramDistinctState(3)(k) FROM (SELECT number + 20 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(15)) GROUP BY g',
    );
    await engine.execute(
      'INSERT INTO merge_combinators SELECT n % 2 AS g, sumResampleState(0, 3, 1)(n, k), sumArgMaxState(n, v), avgArgMinState(n, v), skewPopIfState(v, b = 1), deltaSumOrNullState(n), entropyArrayState([k, b]), kurtPopForEachState([v, v * 2]), histogramDistinctState(3)(k) FROM (SELECT number + 35 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(1)) GROUP BY g',
    );
    await checkCases(engine, [
      ['SELECT g, sumResampleMerge(0, 3, 1)(a) FROM merge_combinators GROUP BY g ORDER BY g', '0\t[90,114,102]\n1\t[108,96,120]'],
      ['SELECT g, sumArgMaxMerge(b) FROM merge_combinators GROUP BY g ORDER BY g', '0\t32\n1\t27'],
      ['SELECT g, avgArgMinMerge(c) FROM merge_combinators GROUP BY g ORDER BY g', '0\t0\n1\t5'],
      ['SELECT g, skewPopIfMerge(d) FROM merge_combinators GROUP BY g ORDER BY g', '0\tnan\n1\t0.16805333977904807'],
      ['SELECT g, deltaSumOrNullMerge(e) FROM merge_combinators GROUP BY g ORDER BY g', '0\t34\n1\t34'],
      [
        'SELECT g, entropyArrayMerge(f) FROM merge_combinators GROUP BY g ORDER BY g',
        '0\t1.2516291673878228\n1\t1.2516291673878228',
      ],
      [
        'SELECT g, kurtPopForEachMerge(h) FROM merge_combinators GROUP BY g ORDER BY g',
        '0\t[1.7479962285696666,1.7479962285696666]\n1\t[1.8584566752714038,1.8584566752714038]',
      ],
      [
        'SELECT g, histogramDistinctMerge(3)(i) FROM merge_combinators GROUP BY g ORDER BY g',
        '0\t[(0,0.5,1),(0.5,1.5,1),(1.5,2,1)]\n1\t[(0,0.5,1),(0.5,1.5,1),(1.5,2,1)]',
      ],
    ]);
    await engine.execute('OPTIMIZE TABLE merge_combinators FINAL');
    await checkCases(engine, [
      ['SELECT count() FROM merge_combinators', '2'],
      [
        'SELECT finalizeAggregation(a), hex(a) FROM merge_combinators ORDER BY g',
        '[90,114,102]\t5A0000000000000072000000000000006600000000000000\n[108,96,120]\t6C0000000000000060000000000000007800000000000000',
      ],
      [
        'SELECT finalizeAggregation(b), hex(b) FROM merge_combinators ORDER BY g',
        '32\t2000000000000000010000000000003940\n27\t1B00000000000000010000000000403840',
      ],
      [
        'SELECT finalizeAggregation(c), hex(c) FROM merge_combinators ORDER BY g',
        '0\t000000000000000001010000000000000000\n5\t05000000000000000101000000000000E83F',
      ],
      [
        'SELECT finalizeAggregation(d), hex(d) FROM merge_combinators ORDER BY g',
        'nan\t0000000000000000000000000000000000000000000000000000000000000000\n0.16805333977904807\t00000000000032400000000000E86A40000000006019AB40000000801C38EF40',
      ],
      [
        'SELECT finalizeAggregation(e), hex(e) FROM merge_combinators ORDER BY g',
        '34\t2200000000000000000000000000000022000000000000000101\n34\t2200000000000000010000000000000023000000000000000101',
      ],
      [
        'SELECT finalizeAggregation(f), hex(f) FROM merge_combinators ORDER BY g',
        '1.2516291673878228\t03001800000000000000010600000000000000020600000000000000\n1.2516291673878228\t03000600000000000000011800000000000000020600000000000000',
      ],
      [
        'SELECT finalizeAggregation(h), hex(h) FROM merge_combinators ORDER BY g',
        '[1.7479962285696666,1.7479962285696666]\t020000000000000000000000000032400000000000186D400000000060DCAF4000000040C365F340000000873E01394100000000000032400000000000187D400000000060DCCF4000000040C3652341000000873E017941\n[1.8584566752714038,1.8584566752714038]\t020000000000000000000000000032400000000000E86A40000000006019AB40000000801C38EF40000000CB415D334100000000000032400000000000E87A40000000006019CB40000000801C381F41000000CB415D7341',
      ],
      [
        'SELECT finalizeAggregation(i), hex(i) FROM merge_combinators ORDER BY g',
        '[(0,0.5,1),(0.5,1.5,1),(1.5,2,1)]\t03000201\n[(0,0.5,1),(0.5,1.5,1),(1.5,2,1)]\t03000201',
      ],
    ]);
  });
});

test('simple aggregate function columns', async () => {
  await withEngine(async (engine) => {
    await engine.execute(
      'CREATE TABLE simple (k UInt8, v SimpleAggregateFunction(any_respect_nulls, Nullable(UInt8)), w SimpleAggregateFunction(anyLast_respect_nulls, Nullable(UInt8)), m SimpleAggregateFunction(sumMappedArrays, Tuple(Array(UInt8), Array(UInt64)))) ENGINE = AggregatingMergeTree ORDER BY k',
    );
    await engine.execute('INSERT INTO simple VALUES (1, NULL, 3, ([1, 2], [5, 6])), (2, 4, 4, ([1], [1]))');
    await engine.execute('INSERT INTO simple VALUES (1, 7, NULL, ([2, 3], [10, 20])), (2, NULL, 5, ([], []))');
    await checkCases(engine, [
      ['SELECT * FROM simple FINAL ORDER BY k', '1\t\\N\t\\N\t([1,2,3],[5,16,20])\n2\t4\t5\t([1],[1])'],
    ]);
    await engine.execute('OPTIMIZE TABLE simple FINAL');
    await checkCases(engine, [
      ['SELECT * FROM simple ORDER BY k', '1\t\\N\t\\N\t([1,2,3],[5,16,20])\n2\t4\t5\t([1],[1])'],
      [
        'SELECT toTypeName(v), toTypeName(w), toTypeName(m) FROM simple LIMIT 1',
        'SimpleAggregateFunction(any_respect_nulls, Nullable(UInt8))\tSimpleAggregateFunction(anyLast_respect_nulls, Nullable(UInt8))\tSimpleAggregateFunction(sumMap, Tuple(Array(UInt8), Array(UInt64)))',
      ],
    ]);
  });
});

test('a MergeTree keeps only the bytes of a state', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE plain (g UInt8, a AggregateFunction(singleValueOrNull, UInt8)) ENGINE = MergeTree ORDER BY g');
    await engine.execute('INSERT INTO plain SELECT number, singleValueOrNullState(toUInt8(5)) FROM numbers(2) GROUP BY number');
    await checkCases(engine, [
      ['SELECT hex(a), finalizeAggregation(a) FROM plain ORDER BY g', '0105\t\\N\n0105\t\\N'],
    ]);
  });
});

test('totals, rollup and cube merge the states of the groups', async () => {
  await withEngine(async (engine) => {
    await checkCases(engine, [
      [
        'SELECT n % 2 AS g, any_respect_nulls(x) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t\\N\n1\t1\n\n0\t\\N',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, any_respect_nulls(x) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t2\n0\t0\t2\n0\t0\t2\n0\t1\t\\N\n1\t0\t1\n1\t0\t1\n1\t1\t3',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, any_respect_nulls(x) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t2\n0\t0\t2\n0\t0\t2\n0\t0\t2\n0\t1\t\\N\n0\t1\t\\N\n1\t0\t1\n1\t0\t1\n1\t1\t3',
      ],
      [
        'SELECT n % 2 AS g, singleValueOrNull(k) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t\\N\n1\t\\N\n\n0\t\\N',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, singleValueOrNull(k) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t\\N\n0\t0\t\\N\n0\t0\t\\N\n0\t1\t0\n1\t0\t\\N\n1\t0\t\\N\n1\t1\t0',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, singleValueOrNull(k) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t\\N\n0\t0\t\\N\n0\t0\t\\N\n0\t0\t\\N\n0\t1\t0\n0\t1\t0\n1\t0\t\\N\n1\t0\t\\N\n1\t1\t0',
      ],
      [
        'SELECT n % 2 AS g, deltaSum(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t38\n1\t38\n\n0\t76',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, deltaSum(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t36\n0\t0\t72\n0\t0\t144\n0\t1\t36\n1\t0\t36\n1\t0\t72\n1\t1\t36',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, deltaSum(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t36\n0\t0\t72\n0\t0\t72\n0\t0\t144\n0\t1\t36\n0\t1\t72\n1\t0\t36\n1\t0\t72\n1\t1\t36',
      ],
      [
        'SELECT n % 2 AS g, deltaSumTimestamp(n, n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t38\n1\t38\n\n0\t38',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, deltaSumTimestamp(n, n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t36\n0\t0\t36\n0\t0\t36\n0\t1\t36\n1\t0\t36\n1\t0\t36\n1\t1\t36',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, deltaSumTimestamp(n, n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t36\n0\t0\t36\n0\t0\t36\n0\t0\t36\n0\t1\t36\n0\t1\t36\n1\t0\t36\n1\t0\t36\n1\t1\t36',
      ],
      [
        'SELECT n % 2 AS g, histogram(4)(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t[(0,13,7.5),(13,23,4.5),(23,31,4),(31,38,4)]\n1\t[(1,14,7.5),(14,24,4.5),(24,32,4),(32,39,4)]\n\n0\t[(0,13.5,15),(13.5,23.5,9),(23.5,31.5,8),(31.5,39,8)]',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, histogram(4)(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t[(2,12,4),(12,22.5,3.75),(22.5,30.833333333333332,2.375),(30.833333333333332,38,2.875)]\n0\t0\t[(0,11,6),(11,22,5.75),(22,31,4.25),(31,38,4)]\n0\t0\t[(0,10.545454545454545,11),(10.545454545454545,20.795454545454547,10.625),(20.795454545454547,29.95,8.625),(29.95,39,9.75)]\n0\t1\t[(0,9,2),(9,21,2),(21,31.5,1.875),(31.5,36,1.125)]\n1\t0\t[(1,9.666666666666668,3.125),(9.666666666666668,19.5,3.625),(19.5,28.5,2.5),(28.5,37,3.75)]\n1\t0\t[(1,10,5),(10,19.5,4.875),(19.5,29,4.375),(29,39,5.75)]\n1\t1\t[(3,12,2),(12,24,2),(24,34.5,1.875),(34.5,39,1.125)]',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, histogram(4)(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t[(2,12,4),(12,22.5,3.75),(22.5,30.833333333333332,2.375),(30.833333333333332,38,2.875)]\n0\t0\t[(0,11,6),(11,22,5.75),(22,31,4.25),(31,38,4)]\n0\t0\t[(1,10.892857142857142,7.125),(10.892857142857142,21,7.375),(21,29.607142857142858,4.875),(29.607142857142858,38,6.625)]\n0\t0\t[(0,10.545454545454547,11),(10.545454545454547,20.474025974025977,10.5),(20.474025974025977,29.42857142857143,8),(29.42857142857143,39,10.5)]\n0\t1\t[(0,9,2),(9,21,2),(21,31.5,1.875),(31.5,36,1.125)]\n0\t1\t[(0,10.5,4),(10.5,21.75,3.875),(21.75,31.5,3.125),(31.5,39,3)]\n1\t0\t[(1,9.666666666666668,3.125),(9.666666666666668,19.5,3.625),(19.5,28.5,2.5),(28.5,37,3.75)]\n1\t0\t[(1,10,5),(10,19.5,4.875),(19.5,29,4.375),(29,39,5.75)]\n1\t1\t[(3,12,2),(12,24,2),(24,34.5,1.875),(34.5,39,1.125)]',
      ],
      [
        'SELECT n % 2 AS g, approx_top_k(2)(s) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t[(\'4\',4,0),(\'3\',4,0)]\n1\t[(\'0\',4,0),(\'4\',4,0)]\n\n0\t[(\'4\',8,0),(\'3\',8,0)]',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, approx_top_k(2)(s) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t[(\'3\',3,0),(\'4\',3,0)]\n0\t0\t[(\'3\',4,0),(\'1\',4,0)]\n0\t0\t[(\'3\',8,0),(\'1\',8,0)]\n0\t1\t[(\'0\',2,0),(\'1\',2,0)]\n1\t0\t[(\'2\',3,0),(\'0\',3,0)]\n1\t0\t[(\'2\',4,0),(\'4\',4,0)]\n1\t1\t[(\'3\',2,0),(\'4\',2,0)]',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, approx_top_k(2)(s) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t[(\'3\',3,0),(\'4\',3,0)]\n0\t0\t[(\'3\',4,0),(\'1\',4,0)]\n0\t0\t[(\'2\',6,0),(\'0\',5,0)]\n0\t0\t[(\'3\',8,0),(\'1\',8,0)]\n0\t1\t[(\'0\',2,0),(\'1\',2,0)]\n0\t1\t[(\'4\',3,0),(\'3\',3,0)]\n1\t0\t[(\'2\',3,0),(\'0\',3,0)]\n1\t0\t[(\'2\',4,0),(\'4\',4,0)]\n1\t1\t[(\'3\',2,0),(\'4\',2,0)]',
      ],
      [
        'SELECT n % 2 AS g, studentTTestOneSample(v, 1.5) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t(7.681742451492958,3.0464692098868774e-7)\n1\t(6.934221215777203,0.0000013080505115237374)\n\n0\t(10.437097865109923,7.513638148047779e-13)',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, studentTTestOneSample(v, 1.5) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t(5.901981672795161,0.00007230566407802494)\n0\t0\t(7.681742451492958,3.0464692098868774e-7)\n0\t0\t(10.437097865109923,7.513638148047779e-13)\n0\t1\t(3.3022135318675487,0.01636267156259031)\n1\t0\t(4.512442089452516,0.0007110882347058921)\n1\t0\t(6.934221215777203,0.0000013080505115237374)\n1\t1\t(3.889747676431129,0.008079088947922086)',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, studentTTestOneSample(v, 1.5) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t(6.621285689167071,0.000024605652967160758)\n0\t0\t(7.681742451492958,3.0464692098868774e-7)\n0\t0\t(8.389956190813567,9.760242860211308e-9)\n0\t0\t(10.437097865109923,7.513638148047779e-13)\n0\t1\t(3.804724286716958,0.00891839459024482)\n0\t1\t(5.981570579365913,0.00004581592302751915)\n1\t0\t(5.219210127559536,0.00021499625023396575)\n1\t0\t(6.934221215777203,0.0000013080505115237374)\n1\t1\t(4.38631120959255,0.004636436373740637)',
      ],
      [
        'SELECT n % 2 AS g, groupArraySample(3, 7)(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t[16,24,4]\n1\t[17,25,5]\n\n0\t[17,4,16]',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, groupArraySample(3, 7)(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t[26,38,8]\n0\t0\t[38,8,12]\n0\t0\t[37,12,38]\n0\t1\t[36,6,12]\n1\t0\t[25,37,7]\n1\t0\t[37,7,15]\n1\t1\t[39,9,15]',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, groupArraySample(3, 7)(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t[26,38,8]\n0\t0\t[38,8,12]\n0\t0\t[25,8,7]\n0\t0\t[7,25,6]\n0\t1\t[36,6,12]\n0\t1\t[39,9,15]\n1\t0\t[25,37,7]\n1\t0\t[37,7,15]\n1\t1\t[39,9,15]',
      ],
      [
        'SELECT n % 2 AS g, groupArrayIntersect([k, 1, 2]) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t[1,2]\n1\t[1,2]\n\n0\t[1,2]',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, groupArrayIntersect([k, 1, 2]) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t[1,2]\n0\t0\t[1,2]\n0\t0\t[1,2]\n0\t1\t[0,1,2]\n1\t0\t[1,2]\n1\t0\t[1,2]\n1\t1\t[0,1,2]',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, groupArrayIntersect([k, 1, 2]) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t[1,2]\n0\t0\t[1,2]\n0\t0\t[1,2]\n0\t0\t[1,2]\n0\t1\t[0,1,2]\n0\t1\t[0,1,2]\n1\t0\t[1,2]\n1\t0\t[1,2]\n1\t1\t[0,1,2]',
      ],
      [
        'SELECT n % 2 AS g, kurtPop(v) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t1.9040009815209111\n1\t1.7417653047465131\n\n0\t1.8036038684685793',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, kurtPop(v) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t1.9426888058027914\n0\t0\t1.9040009815209111\n0\t0\t1.8036038684685793\n0\t1\t1.7558339434578774\n1\t0\t1.7123038910923938\n1\t0\t1.7417653047465131\n1\t1\t1.75',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, kurtPop(v) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t1.9426888058027914\n0\t0\t1.9040009815209111\n0\t0\t1.801599250298059\n0\t0\t1.8036038684685793\n0\t1\t1.7558339434578774\n0\t1\t1.8065796461647003\n1\t0\t1.7123038910923938\n1\t0\t1.7417653047465131\n1\t1\t1.75',
      ],
      [
        'SELECT n % 2 AS g, entropy(s) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t2.321928094887362\n1\t2.321928094887362\n\n0\t2.321928094887362',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, entropy(s) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t2.2954656791802917\n0\t0\t2.321928094887362\n0\t0\t2.321928094887362\n0\t1\t2.2359263506290326\n1\t0\t2.295465679180292\n1\t0\t2.321928094887362\n1\t1\t2.235926350629032',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, entropy(s) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t2.2954656791802917\n0\t0\t2.321928094887362\n0\t0\t2.3178113757536236\n0\t0\t2.321928094887362\n0\t1\t2.2359263506290326\n0\t1\t2.305958492868042\n1\t0\t2.295465679180292\n1\t0\t2.321928094887362\n1\t1\t2.235926350629032',
      ],
      [
        `SELECT n % 2 AS g, groupFormat('CSV')(n, s) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g`,
        '0\t0,"0"\\n2,"2"\\n4,"4"\\n6,"1"\\n8,"3"\\n10,"0"\\n12,"2"\\n14,"4"\\n16,"1"\\n18,"3"\\n20,"0"\\n22,"2"\\n24,"4"\\n26,"1"\\n28,"3"\\n30,"0"\\n32,"2"\\n34,"4"\\n36,"1"\\n38,"3"\\n\n1\t1,"1"\\n3,"3"\\n5,"0"\\n7,"2"\\n9,"4"\\n11,"1"\\n13,"3"\\n15,"0"\\n17,"2"\\n19,"4"\\n21,"1"\\n23,"3"\\n25,"0"\\n27,"2"\\n29,"4"\\n31,"1"\\n33,"3"\\n35,"0"\\n37,"2"\\n39,"4"\\n\n\n0\t0,"0"\\n2,"2"\\n4,"4"\\n6,"1"\\n8,"3"\\n10,"0"\\n12,"2"\\n14,"4"\\n16,"1"\\n18,"3"\\n20,"0"\\n22,"2"\\n24,"4"\\n26,"1"\\n28,"3"\\n30,"0"\\n32,"2"\\n34,"4"\\n36,"1"\\n38,"3"\\n1,"1"\\n3,"3"\\n5,"0"\\n7,"2"\\n9,"4"\\n11,"1"\\n13,"3"\\n15,"0"\\n17,"2"\\n19,"4"\\n21,"1"\\n23,"3"\\n25,"0"\\n27,"2"\\n29,"4"\\n31,"1"\\n33,"3"\\n35,"0"\\n37,"2"\\n39,"4"\\n',
      ],
      [
        `SELECT n % 2 AS g, n % 3 = 0 AS h, groupFormat('CSV')(n, s) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)`,
        '0\t0\t2,"2"\\n4,"4"\\n8,"3"\\n10,"0"\\n14,"4"\\n16,"1"\\n20,"0"\\n22,"2"\\n26,"1"\\n28,"3"\\n32,"2"\\n34,"4"\\n38,"3"\\n\n0\t0\t2,"2"\\n4,"4"\\n8,"3"\\n10,"0"\\n14,"4"\\n16,"1"\\n20,"0"\\n22,"2"\\n26,"1"\\n28,"3"\\n32,"2"\\n34,"4"\\n38,"3"\\n0,"0"\\n6,"1"\\n12,"2"\\n18,"3"\\n24,"4"\\n30,"0"\\n36,"1"\\n\n0\t0\t2,"2"\\n4,"4"\\n8,"3"\\n10,"0"\\n14,"4"\\n16,"1"\\n20,"0"\\n22,"2"\\n26,"1"\\n28,"3"\\n32,"2"\\n34,"4"\\n38,"3"\\n0,"0"\\n6,"1"\\n12,"2"\\n18,"3"\\n24,"4"\\n30,"0"\\n36,"1"\\n1,"1"\\n5,"0"\\n7,"2"\\n11,"1"\\n13,"3"\\n17,"2"\\n19,"4"\\n23,"3"\\n25,"0"\\n29,"4"\\n31,"1"\\n35,"0"\\n37,"2"\\n3,"3"\\n9,"4"\\n15,"0"\\n21,"1"\\n27,"2"\\n33,"3"\\n39,"4"\\n\n0\t1\t0,"0"\\n6,"1"\\n12,"2"\\n18,"3"\\n24,"4"\\n30,"0"\\n36,"1"\\n\n1\t0\t1,"1"\\n5,"0"\\n7,"2"\\n11,"1"\\n13,"3"\\n17,"2"\\n19,"4"\\n23,"3"\\n25,"0"\\n29,"4"\\n31,"1"\\n35,"0"\\n37,"2"\\n\n1\t0\t1,"1"\\n5,"0"\\n7,"2"\\n11,"1"\\n13,"3"\\n17,"2"\\n19,"4"\\n23,"3"\\n25,"0"\\n29,"4"\\n31,"1"\\n35,"0"\\n37,"2"\\n3,"3"\\n9,"4"\\n15,"0"\\n21,"1"\\n27,"2"\\n33,"3"\\n39,"4"\\n\n1\t1\t3,"3"\\n9,"4"\\n15,"0"\\n21,"1"\\n27,"2"\\n33,"3"\\n39,"4"\\n',
      ],
      [
        `SELECT n % 2 AS g, n % 3 = 0 AS h, groupFormat('CSV')(n, s) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)`,
        '0\t0\t2,"2"\\n4,"4"\\n8,"3"\\n10,"0"\\n14,"4"\\n16,"1"\\n20,"0"\\n22,"2"\\n26,"1"\\n28,"3"\\n32,"2"\\n34,"4"\\n38,"3"\\n\n0\t0\t2,"2"\\n4,"4"\\n8,"3"\\n10,"0"\\n14,"4"\\n16,"1"\\n20,"0"\\n22,"2"\\n26,"1"\\n28,"3"\\n32,"2"\\n34,"4"\\n38,"3"\\n0,"0"\\n6,"1"\\n12,"2"\\n18,"3"\\n24,"4"\\n30,"0"\\n36,"1"\\n\n0\t0\t2,"2"\\n4,"4"\\n8,"3"\\n10,"0"\\n14,"4"\\n16,"1"\\n20,"0"\\n22,"2"\\n26,"1"\\n28,"3"\\n32,"2"\\n34,"4"\\n38,"3"\\n1,"1"\\n5,"0"\\n7,"2"\\n11,"1"\\n13,"3"\\n17,"2"\\n19,"4"\\n23,"3"\\n25,"0"\\n29,"4"\\n31,"1"\\n35,"0"\\n37,"2"\\n\n0\t0\t2,"2"\\n4,"4"\\n8,"3"\\n10,"0"\\n14,"4"\\n16,"1"\\n20,"0"\\n22,"2"\\n26,"1"\\n28,"3"\\n32,"2"\\n34,"4"\\n38,"3"\\n1,"1"\\n5,"0"\\n7,"2"\\n11,"1"\\n13,"3"\\n17,"2"\\n19,"4"\\n23,"3"\\n25,"0"\\n29,"4"\\n31,"1"\\n35,"0"\\n37,"2"\\n0,"0"\\n6,"1"\\n12,"2"\\n18,"3"\\n24,"4"\\n30,"0"\\n36,"1"\\n3,"3"\\n9,"4"\\n15,"0"\\n21,"1"\\n27,"2"\\n33,"3"\\n39,"4"\\n\n0\t1\t0,"0"\\n6,"1"\\n12,"2"\\n18,"3"\\n24,"4"\\n30,"0"\\n36,"1"\\n\n0\t1\t0,"0"\\n6,"1"\\n12,"2"\\n18,"3"\\n24,"4"\\n30,"0"\\n36,"1"\\n3,"3"\\n9,"4"\\n15,"0"\\n21,"1"\\n27,"2"\\n33,"3"\\n39,"4"\\n\n1\t0\t1,"1"\\n5,"0"\\n7,"2"\\n11,"1"\\n13,"3"\\n17,"2"\\n19,"4"\\n23,"3"\\n25,"0"\\n29,"4"\\n31,"1"\\n35,"0"\\n37,"2"\\n\n1\t0\t1,"1"\\n5,"0"\\n7,"2"\\n11,"1"\\n13,"3"\\n17,"2"\\n19,"4"\\n23,"3"\\n25,"0"\\n29,"4"\\n31,"1"\\n35,"0"\\n37,"2"\\n3,"3"\\n9,"4"\\n15,"0"\\n21,"1"\\n27,"2"\\n33,"3"\\n39,"4"\\n\n1\t1\t3,"3"\\n9,"4"\\n15,"0"\\n21,"1"\\n27,"2"\\n33,"3"\\n39,"4"\\n',
      ],
      [
        'SELECT n % 2 AS g, rankCorr(v, n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t0.18796992481203012\n1\t0.052631578947368474\n\n0\t0.14652908067542214',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, rankCorr(v, n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t0.13736263736263732\n0\t0\t0.18796992481203012\n0\t0\t0.14652908067542214\n0\t1\t0.25\n1\t0\t-0.2197802197802199\n1\t0\t0.052631578947368474\n1\t1\t0.5',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, rankCorr(v, n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t0.13736263736263732\n0\t0\t0.18796992481203012\n0\t0\t-0.006495726495726606\n0\t0\t0.14652908067542214\n0\t1\t0.25\n0\t1\t0.3846153846153846\n1\t0\t-0.2197802197802199\n1\t0\t0.052631578947368474\n1\t1\t0.5',
      ],
      [
        'SELECT n % 2 AS g, cramersV(k, b) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\tnan\n1\tnan\n\n0\t0.062017367294604116',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, cramersV(k, b) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\tnan\n0\t0\tnan\n0\t0\t0.062017367294604116\n0\t1\tnan\n1\t0\tnan\n1\t0\tnan\n1\t1\tnan',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, cramersV(k, b) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\tnan\n0\t0\tnan\n0\t0\t0.07692307692307712\n0\t0\t0.062017367294604116\n0\t1\tnan\n0\t1\tnan\n1\t0\tnan\n1\t0\tnan\n1\t1\tnan',
      ],
      [
        'SELECT n % 2 AS g, maxIntersections(n, n + 5) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t3\n1\t3\n\n0\t5',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, maxIntersections(n, n + 5) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t2\n0\t0\t3\n0\t0\t5\n0\t1\t1\n1\t0\t2\n1\t0\t3\n1\t1\t1',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, maxIntersections(n, n + 5) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t2\n0\t0\t3\n0\t0\t4\n0\t0\t5\n0\t1\t1\n0\t1\t2\n1\t0\t2\n1\t0\t3\n1\t1\t1',
      ],
      [
        'SELECT n % 2 AS g, uniqTheta(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t20\n1\t20\n\n0\t40',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, uniqTheta(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t13\n0\t0\t20\n0\t0\t40\n0\t1\t7\n1\t0\t13\n1\t0\t20\n1\t1\t7',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, uniqTheta(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t13\n0\t0\t20\n0\t0\t26\n0\t0\t40\n0\t1\t7\n0\t1\t14\n1\t0\t13\n1\t0\t20\n1\t1\t7',
      ],
      [
        'SELECT n % 2 AS g, hierarchicalKMeans(2)([v]) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t[[6.65],[19.25]]\n1\t[[19.027779],[5.9545455]]\n\n0\t[[6.285714],[19.144737]]',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, hierarchicalKMeans(2)([v]) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t[[18.59375],[6.15]]\n0\t0\t[[6.65],[19.25]]\n0\t0\t[[6.285714],[19.144737]]\n0\t1\t[[16.8125],[4.0833335]]\n1\t0\t[[5.96875],[19.25]]\n1\t0\t[[19.027779],[5.9545455]]\n1\t1\t[[18.75],[5.9166665]]',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, hierarchicalKMeans(2)([v]) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t[[18.59375],[6.15]]\n0\t0\t[[6.65],[19.25]]\n0\t0\t[[19.375],[6.5]]\n0\t0\t[[5.975],[18.8125]]\n0\t1\t[[16.8125],[4.0833335]]\n0\t1\t[[18.75],[5.857143]]\n1\t0\t[[5.96875],[19.25]]\n1\t0\t[[19.027779],[5.9545455]]\n1\t1\t[[18.75],[5.9166665]]',
      ],
      [
        'SELECT n % 2 AS g, sumArgMax(n, v) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t32\n1\t27\n\n0\t32',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, sumArgMax(n, v) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t32\n0\t0\t32\n0\t0\t32\n0\t1\t12\n1\t0\t17\n1\t0\t27\n1\t1\t27',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, sumArgMax(n, v) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t32\n0\t0\t32\n0\t0\t32\n0\t0\t32\n0\t1\t12\n0\t1\t27\n1\t0\t17\n1\t0\t27\n1\t1\t27',
      ],
      [
        'SELECT n % 2 AS g, estimateCompressionRatio(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY g WITH TOTALS ORDER BY g',
        '0\t1.8181818181818181\n1\t1.8181818181818181\n\n0\t1.8181818181818181',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, estimateCompressionRatio(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY ROLLUP(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t1.4054054054054055\n0\t0\t1.1851851851851851\n0\t0\t1.1851851851851851\n0\t1\t0.9180327868852459\n1\t0\t1.4054054054054055\n1\t0\t1.1851851851851851\n1\t1\t0.9180327868852459',
      ],
      [
        'SELECT n % 2 AS g, n % 3 = 0 AS h, estimateCompressionRatio(n) FROM (SELECT number + 0 AS n, (n * 7919 % 101) / 4 AS v, n % 3 AS k, toUInt8(n % 2) AS b, toString(n % 5) AS s, if(n % 4 = 0, NULL, n) AS x FROM numbers(40)) GROUP BY CUBE(g, h) ORDER BY g, h, grouping(g), grouping(h)',
        '0\t0\t1.4054054054054055\n0\t0\t1.1851851851851851\n0\t0\t1.4054054054054055\n0\t0\t1.1851851851851851\n0\t1\t0.9180327868852459\n0\t1\t0.9180327868852459\n1\t0\t1.4054054054054055\n1\t0\t1.1851851851851851\n1\t1\t0.9180327868852459',
      ],
    ]);
  });
});
