import assert from 'node:assert/strict';
import test from 'node:test';
import { DynamicValue } from '../dist/index.js';
import {
  decodeRowBinaryDynamicValue, encodeRowBinaryDynamicValue,
} from '../dist/protocol/row-binary.js';

test('Dynamic Decimal RowBinary matches the reference and round trips', () => {
  const reference = Buffer.from('1905027d000000', 'hex');
  assert.deepEqual(encodeRowBinaryDynamicValue(new DynamicValue('Decimal(5, 2)', '1.25')), reference);
  const decoded = decodeRowBinaryDynamicValue(reference);
  assert.equal(decoded.type, 'Decimal(5, 2)');
  assert.equal(decoded.value, 125n);
  assert.deepEqual(encodeRowBinaryDynamicValue(decoded), reference);
});

test('Dynamic nested Decimal and DateTime64 values retain their scaled representation', () => {
  const value = new DynamicValue('Array(Decimal(5, 2))', [125n, -250n]);
  const encoded = encodeRowBinaryDynamicValue(value);
  const decoded = decodeRowBinaryDynamicValue(encoded);
  assert.deepEqual(decoded.value, [125n, -250n]);
  assert.deepEqual(encodeRowBinaryDynamicValue(decoded), encoded);
  const timestamp = new DynamicValue('DateTime64(3)', 1704067200123n);
  const timestampBytes = encodeRowBinaryDynamicValue(timestamp);
  const decodedTimestamp = decodeRowBinaryDynamicValue(timestampBytes);
  assert.equal(decodedTimestamp.value, 1704067200123n);
  assert.deepEqual(encodeRowBinaryDynamicValue(decodedTimestamp), timestampBytes);
});
