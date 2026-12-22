import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionInfo, aggregateFunctionStateForRows, ClickHouseEngine,
  finalizeAggregateFunctionState, MergeTreeStore,
} from '../dist/index.js';
import { decodeRowBinaryValue, encodeRowBinaryValue } from '../dist/protocol/row-binary.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;
const setting = ' SETTINGS enable_time_series_aggregate_functions=1';

test('decimal grid parameters retain their types and precision', async () => {
  const parameters = [
    { decimal: '0.0012', width: 64, scale: 4 }, { decimal: '0.0044', width: 32, scale: 4 },
    { decimal: '0.0004', width: 64, scale: 4 }, { decimal: '0.0005', width: 64, scale: 4 },
    { decimal: '1.234500', width: 64, scale: 6 },
  ];
  const type = aggregateFunctionDataType('timeSeriesPredictLinearToGrid', ['DateTime64(4)', 'Float64'], parameters);
  assert.match(type, /'1\.2345'::Decimal64\(6\)/);
  assert.equal(aggregateFunctionInfo(type)?.parameters?.length, 5);
  assert.doesNotThrow(() => aggregateFunctionDataType('timeSeriesSumToGrid', ['UInt32', 'Float64'], [
    { decimal: '0.00129', width: 64, scale: 4 }, { decimal: '0.00121', width: 64, scale: 4 },
    { decimal: '0.0004', width: 64, scale: 4 }, { decimal: '0.0005', width: 64, scale: 4 },
  ]));
  const state = aggregateFunctionStateForRows(type, [[12n, 1], [16n, 2], [20n, 3], [24n, 4]]);
  assert.ok(Array.isArray(finalizeAggregateFunctionState(type, state)));

  const root = await mkdtemp(join(tmpdir(), 'clickhouse-decimal-grid-'));
  const store = new MergeTreeStore(root); await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    const result = await engine.execute("SELECT toTypeName(timeSeriesPredictLinearToGridState(" +
      "toDecimal64('0.0012',4),toDecimal32('0.0044',4),toDecimal64('0.0004',4)," +
      "toDecimal64('0.0005',4),toDecimal64('1.234500',6))(toDateTime64(0,4),toFloat64(1))) AS t" + setting);
    assert.deepEqual(result.rows, [{ t: type }]);
    await assert.rejects(engine.execute("SELECT timeSeriesSumToGrid(toDecimal128('0',4),1,1,1)" +
      "(toUInt32(0),toFloat64(1))" + setting));
  } finally { await engine.closeReplication(); await rm(root, { recursive: true, force: true }); }
});

test('decimal grids and state types agree with ClickHouse', { skip: !reference }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-decimal-grid-reference-'));
  const store = new MergeTreeStore(root); await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    const cases = [
      ["toDecimal64('0.0012',4),toDecimal32('0.0044',4),toDecimal64('0.0004',4),toDecimal64('0.0005',4)", 4, '00', 10],
      ["CAST('0.001200' AS Decimal(18,6)),toDecimal64('0.004400',6),toDecimal64('0.000400',6),toDecimal64('0.000500',6)", 3, '00', 10],
      ["toDecimal64('0.000000012',9),toDecimal64('0.000000044',9),toDecimal64('0.000000004',9),toDecimal64('0.000000005',9)", 9, '0000000', 10],
      ["toDecimal64('0.000000012000000000',18),toDecimal64('0.000000044000000000',18)," +
        "toDecimal64('0.000000004000000000',18),toDecimal64('0.000000005000000000',18)", 9, '0000000', 10],
    ];
    for (const [parameters, precision, prefix, start] of cases) {
      const timestamp = `toDateTime64(concat('1970-01-01 00:00:00.${prefix}',toString(${start}+number%50)),${precision})`;
      const args = `${timestamp},toFloat64(number%7)`;
      const expressions = ['timeSeriesSumToGrid', 'timeSeriesFirstToGrid', 'timeSeriesRateToGrid',
        'timeSeriesPredictLinearToGrid'].flatMap((name) => {
        const p = name.includes('Predict') ? parameters + ",toDecimal64('1.234500',6)" : parameters;
        return [`${name}(${p})(${args})`, `${name}State(${p})(${args})`,
          `toTypeName(${name}State(${p})(${args}))`];
      });
      const sql = 'SELECT ' + expressions.map((expression, index) => `${expression} AS v${index}`).join(',') +
        ' FROM numbers(60)' + setting;
      const native = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '--query', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
      assert.ifError(native.error); assert.equal(native.status, 0, native.stderr.toString());
      const result = await engine.execute(sql, { nativeOutput: true });
      let offset = 0;
      for (let index = 0; index < expressions.length; index++) {
        const type = result.columnTypes[index];
        const decoded = decodeRowBinaryValue(type, native.stdout, offset);
        const value = result.rows[0][result.columns[index]];
        if (expressions[index].includes('State(') && !expressions[index].startsWith('toTypeName(')) {
          assert.deepEqual(finalizeAggregateFunctionState(type, value),
            finalizeAggregateFunctionState(type, decoded.value), expressions[index]);
        } else {
          assert.deepEqual(Buffer.from(encodeRowBinaryValue(type, value)),
            native.stdout.subarray(offset, decoded.nextOffset), expressions[index]);
        }
        offset = decoded.nextOffset;
      }
      assert.equal(offset, native.stdout.length);
    }
  } finally { await engine.closeReplication(); await rm(root, { recursive: true, force: true }); }
});
