import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-transform-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('array rotations and shifts handle signed counts and defaults', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayRotateLeft([1,2,3,4,5],7) AS rotate_left, ' +
      'arrayRotateRight([1,2,3,4,5],-2) AS rotate_right_negative, ' +
      'arrayRotateLeft([1,2,3],-1) AS rotate_left_negative, ' +
      'arrayShiftLeft([1,2,3],1) AS shift_left, arrayShiftLeft([1,2,3],-1) AS shift_left_negative, ' +
      'arrayShiftRight([1,2,3],1,9) AS shift_right, arrayShiftRight([1,2,3],9) AS shift_right_large, ' +
      'arrayShiftLeft([1,2,3],0) AS shift_zero, ' +
      'arrayShiftLeft([1,2,3],1,NULL) AS null_shift',
    );
    assert.deepEqual(result.rows[0], {
      rotate_left: [3,4,5,1,2], rotate_right_negative: [3,4,5,1,2], rotate_left_negative: [3,1,2],
      shift_left: [2,3,0], shift_left_negative: [0,1,2], shift_right: [9,1,2],
      shift_right_large: [0,0,0], shift_zero: [1,2,3], null_shift: null,
    });
  });
});

test('arrayResize supports signed sizes, defaults, and extensible element types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayResize([1,2],5) AS grow, arrayResize([1,2],0) AS zero_size, ' +
      'arrayResize([1,2],-1) AS last_element, arrayResize([1,2],-3) AS negative_grow, ' +
      'arrayResize([1,2],-5) AS negative_grow_more, arrayResize([1],3,5.5) AS float_extender, ' +
      'arrayResize([1],3,NULL) AS null_extender, ' +
      'arrayResize(CAST([] AS Array(UInt8)),2) AS typed_empty, arrayResize([1,2],2.5) AS float_size',
    );
    assert.deepEqual(result.rows[0], {
      grow: [1,2,0,0,0], zero_size: [], last_element: [2], negative_grow: [0,1,2],
      negative_grow_more: [0,0,0,1,2], float_extender: [1,5.5,5.5], null_extender: [1,null,null],
      typed_empty: [0,0], float_size: [1,2],
    });
    const types = await engine.execute(
      'SELECT toTypeName(arrayRotateLeft([1],1)) AS rotated, ' +
      'toTypeName(arrayShiftLeft([1],1)) AS shifted, ' +
      'toTypeName(arrayShiftLeft([1],1,NULL)) AS null_shift, ' +
      'toTypeName(arrayResize([1],3,5.5)) AS float_extender, ' +
      'toTypeName(arrayResize([1],3,NULL)) AS null_extender',
    );
    assert.deepEqual(types.rows[0], {
      rotated: 'Array(UInt8)', shifted: 'Array(UInt8)', null_shift: 'Nullable(Nothing)',
      float_extender: 'Array(Float64)', null_extender: 'Array(Nullable(UInt8))',
    });
  });
});

test('array transform functions validate counts and shift defaults', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT arrayRotateLeft([1,2],1.5)'), /integer count/);
    await assert.rejects(engine.execute('SELECT arrayShiftLeft([1],1,toFloat64(1))'), /element type/);
    await assert.rejects(engine.execute('SELECT arrayResize([],2)'), /Array\(Nothing\)/);
  });
});

test('prepared array transforms reuse types while counts and defaults change per row', async () => {
  await withEngine(async (engine) => {
    const { rows } = await engine.execute(
      'SELECT arrayRotateRight([1,2,3],toInt64(number)-1) AS rotated, ' +
      'arrayShiftLeft([1,2],number,toUInt8(number+4)) AS shifted, ' +
      'arrayResize([1],number+1,NULL) AS resized, ' +
      'arrayRemoveAt([1,2,3],number+1) AS removed FROM numbers(3)',
    );
    assert.deepEqual(rows, [
      { rotated: [2,3,1], shifted: [1,2], resized: [1], removed: [2,3] },
      { rotated: [1,2,3], shifted: [2,5], resized: [1,null], removed: [1,3] },
      { rotated: [3,1,2], shifted: [6,6], resized: [1,null,null], removed: [1,2] },
    ]);
    const result = await engine.execute('SELECT toTypeName(arrayShiftLeft([],1)) AS type');
    assert.equal(result.rows[0].type, 'Array(Nothing)');
    await assert.rejects(engine.execute('SELECT arrayShiftLeft([],1)'), /cannot fill an Array/);
  });
});

test('array rotations, shifts, and resizing match ClickHouse values and types', { skip: !binary }, async () => {
  const expressions = [
    'arrayRotateLeft([1,2,3,4,5],7)',
    'arrayRotateRight([1,2,3,4,5],-2)',
    'arrayRotateLeft([1,2,3],-1)',
    'arrayRotateLeft([],3)',
    'arrayShiftLeft([1,2,3],1)',
    'arrayShiftLeft([1,2,3],-1)',
    'arrayShiftRight([1,2,3],1,9)',
    'arrayShiftRight([1,2,3],9)',
    'arrayShiftLeft([1,2,3],0)',
    'arrayShiftLeft([1,2,3],1,NULL)',
    'arrayResize([1,2],5)',
    'arrayResize([1,2],0)',
    'arrayResize([1,2],-1)',
    'arrayResize([1,2],-3)',
    'arrayResize([1,2],-5)',
    'arrayResize([1],3,5.5)',
    'arrayResize([1],3,NULL)',
    'arrayResize(CAST([] AS Array(UInt8)),2)',
    'arrayResize([1,2],2.5)',
    'arrayResize([1],3,5.5)',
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
      assert.equal(serialize(actual), serialize(expected), expression);
    }
  });
});
