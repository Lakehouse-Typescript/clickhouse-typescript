import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-dot-product-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('arrayDotProduct accumulates typed products with ClickHouse overflow behavior', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayDotProduct([1,2,3],[4,5,6]) AS basic, ' +
      'arrayDotProduct([true,false],[true,true]) AS booleans, ' +
      'arrayDotProduct([255,255],[255,255]) AS overflow, ' +
      'arrayDotProduct(CAST([1] AS Array(Int8)),CAST([2] AS Array(Int8))) AS signed, ' +
      'arrayDotProduct(CAST([1] AS Array(UInt8)),CAST([2] AS Array(UInt16))) AS wider, ' +
      'arrayDotProduct(CAST([9223372036854775807] AS Array(Int64)),CAST([2] AS Array(Int64))) AS int64_overflow, ' +
      'arrayDotProduct(CAST([] AS Array(UInt8)),CAST([] AS Array(UInt8))) AS empty',
    );
    assert.deepEqual(result.rows[0], {
      basic: 32, booleans: 1, overflow: 64514, signed: 2, wider: 2,
      int64_overflow: -2n, empty: 0,
    });
    const types = await engine.execute(
      'SELECT toTypeName(arrayDotProduct([1,2,3],[4,5,6])) AS small_int, ' +
      'toTypeName(arrayDotProduct(CAST([1] AS Array(Int8)),CAST([2] AS Array(Int8)))) AS signed, ' +
      'toTypeName(arrayDotProduct(CAST([1] AS Array(UInt8)),CAST([2] AS Array(UInt16)))) AS wider, ' +
      'toTypeName(arrayDotProduct([toFloat32(1)],[toFloat32(2)])) AS float32, ' +
      'toTypeName(arrayDotProduct([1.0],[2.0])) AS float64',
    );
    assert.deepEqual(types.rows[0], {
      small_int: 'UInt16', signed: 'Int16', wider: 'UInt32', float32: 'Float32', float64: 'Float64',
    });
  });
});

test('arrayDotProduct validates vector sizes and supported element types', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT arrayDotProduct([1,2],[3])'), /equal sizes/);
    await assert.rejects(engine.execute("SELECT arrayDotProduct([1],['a'])"), /cannot process values of type String/);
    await assert.rejects(
      engine.execute('SELECT arrayDotProduct(CAST([1] AS Array(Nullable(UInt8))),[2])'),
      /cannot process values of type Nullable\(UInt8\)/,
    );
  });
});

test('arrayDotProduct matches ClickHouse values and return types', { skip: !binary }, async () => {
  const expressions = [
    'arrayDotProduct([1,2,3],[4,5,6])',
    'arrayDotProduct([true,false],[true,true])',
    'arrayDotProduct([255,255],[255,255])',
    'arrayDotProduct(CAST([1] AS Array(Int8)),CAST([2] AS Array(Int8)))',
    'arrayDotProduct(CAST([1] AS Array(UInt8)),CAST([2] AS Array(UInt16)))',
    'arrayDotProduct(CAST([9223372036854775807] AS Array(Int64)),CAST([2] AS Array(Int64)))',
    'arrayDotProduct(CAST([] AS Array(UInt8)),CAST([] AS Array(UInt8)))',
    'arrayDotProduct([toFloat32(1.1),toFloat32(2.2)],[toFloat32(3.3),toFloat32(4.4)])',
    'arrayDotProduct([1.0,2.0],[3.0,4.0])',
  ];
  const serialize = (value) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? Number(item) : item);
  await withEngine(async (engine) => {
    for (const expression of expressions) {
      const query = `SELECT ${expression} AS value,toTypeName(${expression}) AS type`;
      const reference = spawnSync(binary, [
        'local', '--query', `${query} SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow`,
      ], { timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr.toString());
      const expected = JSON.parse(reference.stdout.toString());
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(actual.type, expected.type, expression);
      if (actual.type === 'Float32') {
        assert.ok(Math.abs(actual.value - expected.value) < 0.00001, expression);
      } else {
        assert.equal(serialize(actual.value), serialize(expected.value), expression);
      }
    }
  });
});
