import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-bit-packing-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

function packedHex(value) {
  assert.ok(value instanceof Uint8Array, 'expected a byte string');
  return Buffer.from(value).toString('hex').toUpperCase();
}

test('array bit-packing functions pack bits and groups across output forms', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayPackBitsToString(x -> x, [0,0,1,1,0,0,0,0]) AS bits, ' +
      'arrayPackBitsToFixedString(x -> x, 2, [0,0,1,1,0,0,0,0,0,0,1,1,0,0,0,1]) AS fixed_bits, ' +
      'arrayPackBitsToUInt64(x -> x, [1,0,0,0,0,0]) AS bits_uint64, ' +
      'arrayPackBitGroupsToString(x -> x, 4, [3,0,3,1]) AS groups, ' +
      'arrayPackBitGroupsToFixedString(x -> x, 2, 4, [3,0,3,1]) AS fixed_groups, ' +
      'arrayPackBitGroupsToUInt64(x -> x, 4, [1,2,3]) AS groups_uint64, ' +
      'arrayPackBitsToString((x,y) -> x+y, [1,0,1], [0,1,0]) AS multiple_arrays, ' +
      "arrayPackBitsToString(x -> x, CAST([], 'Array(Int8)')) AS empty_bits, " +
      "arrayPackBitsToUInt64(x -> x, CAST([], 'Array(Int8)')) AS empty_uint64, " +
      "arrayPackBitsToFixedString(x -> x, 2, CAST([], 'Array(Int8)')) AS empty_fixed, " +
      'arrayPackBitGroupsToString(x -> x, 4, [-1,2]) AS signed_groups, ' +
      'arrayPackBitsToUInt64(x -> x, range(70)) AS truncated_uint64',
    );
    const row = result.rows[0];
    assert.equal(packedHex(row.bits), '30');
    assert.equal(packedHex(row.fixed_bits), '3031');
    assert.equal(row.bits_uint64, 128n);
    assert.equal(packedHex(row.groups), '3031');
    assert.equal(packedHex(row.fixed_groups), '3031');
    assert.equal(row.groups_uint64, 12306n);
    assert.equal(packedHex(row.multiple_arrays), 'E0');
    assert.equal(packedHex(row.empty_bits), '');
    assert.equal(row.empty_uint64, 0n);
    assert.equal(packedHex(row.empty_fixed), '0000');
    assert.equal(packedHex(row.signed_groups), 'F2');
    assert.equal(row.truncated_uint64, 18446744073709551487n);

    const types = await engine.execute(
      'SELECT toTypeName(arrayPackBitsToString(x -> x,[1])) AS bits, ' +
      'toTypeName(arrayPackBitsToFixedString(x -> x,2,[1])) AS fixed_bits, ' +
      'toTypeName(arrayPackBitsToUInt64(x -> x,[1])) AS bits_uint64, ' +
      'toTypeName(arrayPackBitGroupsToString(x -> x,4,[1])) AS groups, ' +
      'toTypeName(arrayPackBitGroupsToFixedString(x -> x,2,4,[1])) AS fixed_groups, ' +
      'toTypeName(arrayPackBitGroupsToUInt64(x -> x,4,[1])) AS groups_uint64',
    );
    assert.deepEqual(types.rows[0], {
      bits: 'String', fixed_bits: 'FixedString(2)', bits_uint64: 'UInt64',
      groups: 'String', fixed_groups: 'FixedString(2)', groups_uint64: 'UInt64',
    });

    await assert.rejects(engine.execute('SELECT arrayPackBitGroupsToString(x -> x,0,[1])'), /between 1 and 64/);
    await assert.rejects(engine.execute('SELECT arrayPackBitsToFixedString(x -> x,0,[1])'), /at least 1/);
    await assert.rejects(engine.execute('SELECT arrayPackBitsToString(x -> toFloat64(x),[1])'), /must return an integer/);
    await assert.rejects(engine.execute('SELECT arrayPackBitsToString(x -> x,[1],[0])'), /must be a function with 2 arguments/);
    await assert.rejects(
      engine.execute('SELECT arrayPackBitsToString((x,y) -> x+y,[1],[0,1])'),
      /must have equal size/,
    );
    await assert.rejects(
      engine.execute('SELECT arrayPackBitGroupsToString(x -> x,number+1,[1]) FROM numbers(2)'),
      /constant integer/,
    );
  });
});

test('array bit-packing values and types match ClickHouse', { skip: !binary }, async () => {
  const cases = [
    { expression: 'arrayPackBitsToString(x -> x, [0,0,1,1,0,0,0,0])', output: 'bytes' },
    { expression: 'arrayPackBitsToString((x,y) -> x+y, [1,0,1], [0,1,0])', output: 'bytes' },
    { expression: 'arrayPackBitsToFixedString(x -> x, 2, [0,0,1,1,0,0,0,0,0,0,1,1,0,0,0,1])', output: 'bytes' },
    { expression: 'arrayPackBitsToUInt64(x -> x, [1,0,0,0,0,0])', output: 'uint64' },
    { expression: 'arrayPackBitsToUInt64(x -> x, range(70))', output: 'uint64' },
    { expression: 'arrayPackBitGroupsToString(x -> x,4,[3,0,3,1])', output: 'bytes' },
    { expression: 'arrayPackBitGroupsToFixedString(x -> x,2,4,[3,0,3,1])', output: 'bytes' },
    { expression: 'arrayPackBitGroupsToUInt64(x -> x,4,[1,2,3])', output: 'uint64' },
    { expression: 'arrayPackBitGroupsToUInt64(x -> x,3,[1,2,3,4,5,6,7,1,2,3,4,5,6,7,1,2,3,4,5,6,7,1])', output: 'uint64' },
    { expression: "arrayPackBitsToString(x -> x, CAST([], 'Array(Int8)'))", output: 'bytes' },
    { expression: "arrayPackBitsToUInt64(x -> x, CAST([], 'Array(Int8)'))", output: 'uint64' },
  ];

  await withEngine(async (engine) => {
    for (const { expression, output } of cases) {
      const referenceExpression = output === 'bytes' ? `hex(${expression})` : expression;
      const referenceQuery = `SELECT ${referenceExpression} AS value,toTypeName(${expression}) AS type`;
      const reference = spawnSync(binary, [
        'local', '--query', `${referenceQuery} SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow`,
      ], { timeout: 60000, env: { ...process.env, TMPDIR: '/dev/shm' } });
      assert.equal(reference.status, 0, reference.stderr.toString());
      const expected = JSON.parse(reference.stdout.toString());
      const query = `SELECT ${expression} AS value,toTypeName(${expression}) AS type`;
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(actual.type, expected.type, expression);
      if (output === 'bytes') {
        assert.equal(packedHex(actual.value), expected.value, expression);
      } else {
        assert.equal(Number(actual.value), expected.value, expression);
      }
    }
  });
});

test('arrayPackBitsToString retains binary bytes through String storage', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE packed_bytes (payload String) ENGINE=MergeTree ORDER BY tuple()');
    await engine.execute(
      'INSERT INTO packed_bytes SELECT arrayPackBitsToString(x -> x, [1,0,1,1,0,0,0,0])',
    );
    const result = await engine.execute(
      'SELECT length(payload) AS byte_length,payload,toTypeName(payload) AS payload_type FROM packed_bytes',
    );
    assert.equal(result.rows[0].byte_length, 1n);
    assert.equal(result.rows[0].payload_type, 'String');
    assert.equal(packedHex(result.rows[0].payload), 'B0');
  });
});
