import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, createEmptyAggregateFunctionState,
  finalizeAggregateFunctionState, mergeAggregateFunctionStates, validateAggregateFunctionState,
  ClickHouseEngine, MergeTreeStore,
} from '../dist/index.js';
import { decodeRowBinaryValue, encodeRowBinaryValue } from '../dist/protocol/row-binary.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-sequence-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function native(sql, input, extra = []) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    ...extra, '--query', sql + ' FORMAT RowBinary'], { input, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('sequence patterns match ordered events and time constraints', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT sequenceMatch('(?1).*(?2)')(number,number=1,number=3) AS m," +
      "sequenceMatch('(?1)(?t<2)(?2)')(number,number=1,number=3) AS short," +
      "sequenceMatch('(?1)(?t==2)(?2)')(number,number=1,number=3) AS exact," +
      "sequenceCount('(?1)(?2)')(number,number%2=0,number%2=1) AS c," +
      "sequenceMatchEvents('(?1).*(?2)(?3)')(number,number=1,number=3,number=4) AS e," +
      "sequenceMatchEvents('(?1).*(?2)(?3)')(number,number=1,number=3,number=9) AS partial " +
      'FROM numbers(5)',
    );
    assert.deepEqual(result.rows, [{ m: 1, short: 0, exact: 1, c: 2n, e: [1n, 3n, 4n], partial: [1n, 3n] }]);
    assert.deepEqual((await engine.execute(
      "SELECT sequenceMatch(concat('(?1)','.*(?2)'))(number,number=1,number=3) AS m FROM numbers(5)",
    )).rows, [{ m: 1 }]);
    assert.deepEqual((await engine.execute(
      "SELECT sequenceMatch('(?1)')(toNullable(number),number=0,number=1) AS m," +
      "sequenceCount('(?1)')(toNullable(number),number=0,number=1) AS c," +
      "sequenceMatchEvents('(?1)')(toNullable(number),number=0,number=1) AS e FROM numbers(0)",
    )).rows, [{ m: null, c: null, e: [] }]);
    for (const sql of [
      "SELECT sequenceMatch('(?3)')(number,number=0,number=1) FROM numbers(2)",
      "SELECT sequenceMatch('(?0)')(number,number=0,number=1) FROM numbers(2)",
      "SELECT sequenceMatch('(?1)(?t!=2)')(number,number=0,number=1) FROM numbers(2)",
      "SELECT sequenceMatch('(?1)(?t<1)(?t>2)')(number,number=0,number=1) FROM numbers(2)",
      "SELECT sequenceMatch('(?1)')(toInt64(number),number=0,number=1) FROM numbers(2)",
      "SELECT sequenceMatch('(?1)')(number,toUInt16(1),number=1) FROM numbers(2)",
      "SELECT sequenceMatch('(?1)')(number,number=0) FROM numbers(2)",
      "SELECT sequencematch('(?1)')(number,number=0,number=1) FROM numbers(2)",
    ]) await assert.rejects(engine.execute(sql), sql);
  });
});

test('sequence states merge and round trip through binary formats', async () => {
  for (const name of ['sequenceMatch', 'sequenceCount', 'sequenceMatchEvents']) {
    const type = aggregateFunctionDataType(name, ['DateTime64(3)', 'UInt8', 'UInt8'], ['(?1)(?t<=2)(?2)']);
    const a = aggregateFunctionStateForRows(type, [[-1000n, 1, 0]]);
    const b = aggregateFunctionStateForRows(type, [[500n, 0, 1]]);
    const state = mergeAggregateFunctionStates(type, a, b);
    const expected = name === 'sequenceMatch' ? 1 : name === 'sequenceCount' ? 1n : [-1000n, 500n];
    assert.deepEqual(finalizeAggregateFunctionState(type, state), expected);
    assert.doesNotThrow(() => validateAggregateFunctionState(type, state));
    assert.throws(() => validateAggregateFunctionState(type, state.subarray(0, -1)));
    const decoded = decodeRowBinaryValue(type, Buffer.concat([state, Buffer.from([42])]));
    assert.equal(decoded.nextOffset, state.length);
    const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: state }] },
      { protocolRevision: 54493, blockInfo: true });
    const [received] = await decodeNativeBlocks(block, 54493);
    assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(state));
    assert.equal(createEmptyAggregateFunctionState(type).length, 9);
  }
});

test('sequence results, types and state bytes agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const patterns = ['', '.*', '(?1)(?2)', '(?1).*(?2)', '(?1)(?t<=2)(?2)',
      '(?1).*(?t>=2)(?2)(?3)', '(?2)(?1)'];
    const inputs = [
      'number,number%2=0,number%3=0,number%5=0',
      'number%5,number%3=0,number%4=0,number%7=0',
      'toDateTime64(number,3),number%2=0,number%3=0,number%5=0',
      'toNullable(number),toNullable(number%3=0),number%4=0,number%7=0',
      'toUInt128(number),toUInt8(number%3=0),toUInt8(number%4=0),toUInt8(number%7=0)',
      'toBool(number%2),toBool(number%3=0),toBool(number%4=0),toBool(number%7=0)',
    ];
    for (const args of inputs) for (const count of [0, 1, 32]) {
      const fields = patterns.flatMap((pattern, index) => ['sequenceMatch', 'sequenceCount', 'sequenceMatchEvents'].flatMap((name, kind) => {
        const call = `${name}('${pattern}')(${args})`;
        const state = `${name}State('${pattern}')(${args})`;
        const id = index * 3 + kind;
        return [`${call} AS v${id}`, `${state} AS s${id}`, `toTypeName(${state}) AS t${id}`];
      }));
      if (args.startsWith('toNullable')) {
        for (const [index, name] of ['sequenceMatch', 'sequenceCount', 'sequenceMatchEvents'].entries()) {
          fields.push(`${name}IfState('(?1).*(?2)')(${args},number%4!=0) AS conditional${index}`);
        }
      }
      const sql = `SELECT ${fields.join(',')} FROM numbers(${count})`;
      const result = await engine.execute(sql, { nativeOutput: true });
      const bytes = native(sql);
      let offset = 0;
      for (let index = 0; index < result.columns.length; index++) {
        const type = result.columnTypes[index];
        const column = result.columns[index];
        const decoded = decodeRowBinaryValue(type, bytes, offset);
        assert.deepEqual(encodeRowBinaryValue(type, result.rows[0][column]), bytes.subarray(offset, decoded.nextOffset),
          `${args}, ${count}, ${column}`);
        offset = decoded.nextOffset;
      }
      assert.equal(offset, bytes.length);
    }
  });
});

test('sequence states exchange with ClickHouse', { skip: !reference }, () => {
  for (const name of ['sequenceMatch', 'sequenceCount', 'sequenceMatchEvents']) {
    const pattern = '(?1)(?t<=2)(?2)';
    const type = aggregateFunctionDataType(name, ['DateTime64(3)', 'UInt8', 'UInt8'], [pattern]);
    const states = [
      aggregateFunctionStateForRows(type, [[-1000n, 1, 0], [0n, 0, 0]]),
      aggregateFunctionStateForRows(type, [[500n, 0, 1]]),
    ];
    const merged = mergeAggregateFunctionStates(type, states[0], states[1]);
    const input = Buffer.concat(states.map((state) => Buffer.from(state)));
    const schema = ['--input-format', 'RowBinary', '--structure', 's ' + type];
    assert.deepEqual(native(`SELECT ${name}MergeState('${pattern}')(s) FROM table`, input, schema), Buffer.from(merged));
    const resultType = name === 'sequenceMatch' ? 'UInt8' : name === 'sequenceCount' ? 'UInt64' : 'Array(DateTime64(3))';
    assert.deepEqual(native(`SELECT ${name}Merge('${pattern}')(s) FROM table`, input, schema),
      encodeRowBinaryValue(resultType, finalizeAggregateFunctionState(type, merged)));
  }
});
