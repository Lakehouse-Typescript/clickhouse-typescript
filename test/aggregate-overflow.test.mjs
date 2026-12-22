import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore,
} from '../dist/index.js';

const cases = [
  ["toInt64('9223372036854775807')", 'Int64', '-2', -1],
  ["toUInt64('18446744073709551615')", 'UInt64', '18446744073709551614', Number(18446744073709551614n) / 2],
  ["toInt128('170141183460469231731687303715884105727')", 'Int128', '-2', -1],
  ["toUInt128('340282366920938463463374607431768211455')", 'UInt128',
    '340282366920938463463374607431768211454', Number(340282366920938463463374607431768211454n) / 2],
  ["toDecimal128('999999999999999999999999999999999999.99',2)", 'Decimal(38, 2)',
    '-1402823669209384634633746074317682114.58', Number('-1402823669209384634633746074317682114.58') / 2],
  ['toBool(1)', 'UInt64', '2', 1],
  ['toUInt8(255)', 'UInt64', '510', 255],
];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-aggregate-overflow-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function aggregateQuery(expression) {
  return 'SELECT toString(sum(' + expression + ')) AS s,toTypeName(sum(' + expression + ')) AS t,' +
    'avg(' + expression + ') AS a,toString(sumIf(' + expression + ',number<2)) AS i,' +
    'avgIf(' + expression + ',number<2) AS ai,' +
    'toString(tupleElement(sumCount(' + expression + '),1)) AS c FROM numbers(2)';
}

function windowQuery(expression) {
  return 'SELECT toString(number) AS n,toString(sum(' + expression + ') OVER w) AS s,' +
    'avg(' + expression + ') OVER w AS a,toString(sumIf(' + expression + ',number<2) OVER w) AS i ' +
    'FROM numbers(2) WINDOW w AS (ORDER BY number ROWS UNBOUNDED PRECEDING) ORDER BY number';
}

test('sum and average use the promoted integer or decimal width', async () => {
  await withEngine(async (engine) => {
    for (const [expression, type, sum, average] of cases) {
      const row = (await engine.execute(aggregateQuery(expression))).rows[0];
      assert.deepEqual(row, { s: sum, t: type, a: average, i: sum, ai: average, c: sum }, expression);
      const windows = (await engine.execute(windowQuery(expression))).rows;
      assert.equal(windows[1].s, sum, expression);
      assert.equal(windows[1].a, average, expression);
      assert.equal(windows[1].i, sum, expression);
    }
    const cancellation = await engine.execute(
      "SELECT avg(CAST(if(number=0,'9007199254740993','-9007199254740992') AS Int64)) AS a FROM numbers(2)",
    );
    assert.deepEqual(cancellation.rows, [{ a: 0.5 }]);
  });
});

test('sum and average states wrap consistently when added and merged', () => {
  const max = 9223372036854775807n;
  for (const [name, expected] of [['sum', -2n], ['avg', -1], ['sumCount', [-2n, 2n]]]) {
    const type = aggregateFunctionDataType(name, ['Int64']);
    const first = aggregateFunctionStateForRows(type, [[max]]);
    const both = aggregateFunctionStateForRows(type, [[max], [max]]);
    assert.deepEqual(finalizeAggregateFunctionState(type, both), expected, name);
    assert.deepEqual(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, first, first)), expected, name);
  }
});

test('aggregate overflow and window values agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  await withEngine(async (engine) => {
    for (const [expression] of cases) {
      for (const sql of [aggregateQuery(expression), windowQuery(expression)]) {
        const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
          'local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow',
        ], { encoding: 'utf8', timeout: 60_000 });
        assert.ifError(reference.error);
        assert.equal(reference.status, 0, reference.stderr);
        const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
        assert.deepEqual((await engine.execute(sql)).rows, expected, expression);
      }
    }
  });
});

test('overflowed aggregate states match ClickHouse bytes', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, () => {
  const inputs = [
    ["toInt64('9223372036854775807')", 'Int64', 9223372036854775807n],
    ["toUInt64('18446744073709551615')", 'UInt64', 18446744073709551615n],
    ["toDecimal128('999999999999999999999999999999999999.99',2)", 'Decimal(38, 2)', 10n ** 38n - 1n],
    ['toBool(1)', 'Bool', true],
  ];
  for (const [expression, type, value] of inputs) {
    for (const name of ['sum', 'avg', 'sumCount']) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '2', '--query', 'SELECT ' + name + 'State(' + expression + ') FROM numbers(2) FORMAT RowBinary',
      ], { timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      const state = aggregateFunctionStateForRows(aggregateFunctionDataType(name, [type]), [[value], [value]]);
      assert.deepEqual(Buffer.from(state), reference.stdout, name + ' ' + type);
    }
  }
});
