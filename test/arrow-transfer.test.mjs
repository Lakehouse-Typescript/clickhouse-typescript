import assert from 'node:assert/strict';
import test from 'node:test';
import * as arrow from 'arrow-typescript';
import { decodeArrow, encodeArrow } from '../dist/protocol/arrow-ipc.js';
import { rowsFromArrowTable } from '../dist/protocol/columnar.js';
import { DEFAULT_INSERT_VALUE } from '../dist/sql/ast.js';

test('Arrow requests report the input format and the missing field', () => {
  const table = arrow.tableFromArrays({ id: Int32Array.of(1) });
  const schema = { columns: ['request_id'], columnTypes: ['Int64'] };
  for (const [format, frame] of [['Arrow', 'file'], ['ArrowStream', 'stream']]) {
    const bytes = arrow.tableToIPC(table, frame);
    assert.throws(() => decodeArrow(bytes, format.toUpperCase(), schema, { allowMissingColumns: false }), {
      message: 'Column request_id was not found in ' + format + ' schema',
    });
    assert.deepEqual(decodeArrow(bytes, format.toUpperCase(), schema), [{ request_id: DEFAULT_INSERT_VALUE }]);
  }
});

test('Arrow transfer retains exact integers, timestamps and text across sliced record batches', () => {
  const names = [null, '', '\ufeffnorth', 'e\u0301', 'é', 'A\0B', '🛞', '東京', 'São Paulo', 'Zürich', ''];
  const ids = [-(1n << 63n), (1n << 63n) - 1n, -9007199254740993n, 0n, 9007199254740993n];
  const schema = {
    columns: ['id', 'at_ns', 'uc', 'city', 'ok', 'qty'],
    columnTypes: ['Int64', 'Int64', 'UInt64', 'Nullable(String)', 'Bool', 'Nullable(Int32)'],
  };
  const rows = names.map((city, i) => ({
    id: ids[i % ids.length], at_ns: 1798550000000000000n + BigInt(i),
    uc: (1n << 64n) - 1n - BigInt(i), city, ok: i % 2 === 0, qty: i % 3 ? i : null,
  }));
  for (const frame of ['ARROW', 'ARROWSTREAM']) {
    for (const stringAsString of [true, false]) {
      const settings = { stringAsString, recordBatchSize: 3 };
      const bytes = encodeArrow({ ...schema, kind: 'rows', rows, outputSettings: { arrow: settings } }, frame);
      const table = arrow.tableFromIPC(bytes);
      assert.deepEqual(table.batches.map(batch => batch.numRows), [3, 3, 3, 2]);
      assert.equal(table.schema.fields[3].type, stringAsString ? 'utf8' : 'binary');
      assert.deepEqual(decodeArrow(bytes, frame, schema), rows);
      assert.deepEqual(rowsFromArrowTable(table.slice(2, 10), schema), rows.slice(2, 10));
    }
  }
});

test('binary strings preserve individual boundaries even when the concatenation is valid UTF-8', () => {
  const schema = { columns: ['name'], columnTypes: ['Nullable(String)'] };
  const rows = [Buffer.from([0xc3]), Buffer.from([0xa9]), 'é', null, ''].map(name => ({ name }));
  const bytes = encodeArrow({ ...schema, kind: 'rows', rows }, 'ARROWSTREAM');
  assert.equal(arrow.tableFromIPC(bytes).schema.fields[0].type, 'binary');
  assert.deepEqual(decodeArrow(bytes, 'ARROWSTREAM', schema), rows);
});

test('Arrow input binds dictionaries per batch, preserving offsets, casts and missing values', () => {
  const first = arrow.recordBatchFromArrays({
    label: new arrow.DictionaryVector(
      arrow.vectorFromArray([1, 0, 1, null], 'int32'),
      arrow.vectorFromArray(['north', 'south'], 'utf8'),
    ),
    id: arrow.vectorFromArray([77n, 1n, null, 3n], 'int64'),
    priority: arrow.vectorFromArray([0, 255, 128, 1], 'uint8'),
  });
  const second = arrow.recordBatchFromArrays({
    label: new arrow.DictionaryVector(
      arrow.vectorFromArray([0, 1, null], 'int32'),
      arrow.vectorFromArray(['west', 'east'], 'utf8'),
    ),
    id: arrow.vectorFromArray([4n, null, 6n], 'int64'),
    priority: arrow.vectorFromArray([255, 0, 127], 'uint8'),
  });
  const schema = { columns: ['id', 'label', 'priority'], columnTypes: ['Int64', 'LowCardinality(Nullable(String))', 'Int8'] };
  const table = new arrow.Table(first.schema, [first.slice(1), second]);
  const rows = [
    { id: 1n, label: 'north', priority: -1 }, { id: null, label: 'south', priority: -128 },
    { id: 3n, label: null, priority: 1 }, { id: 4n, label: 'west', priority: -1 },
    { id: null, label: 'east', priority: 0 }, { id: 6n, label: null, priority: 127 },
  ];
  assert.deepEqual(rowsFromArrowTable(table, schema, { nullAsDefault: false }), rows);
  assert.deepEqual(rowsFromArrowTable(table, schema), rows.map(r => ({ ...r, id: r.id ?? DEFAULT_INSERT_VALUE })));
});
