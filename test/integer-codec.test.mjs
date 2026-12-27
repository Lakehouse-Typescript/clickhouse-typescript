import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeColumn, encodeColumn } from '../dist/storage/codec.js';

test('32-bit columns retain signedness, byte order and nulls in sliced granules', () => {
  const bytes = Buffer.from('ff0102030400000080ffffffff00000000ff', 'hex').subarray(1, -1);
  const codec = { method: 'NONE' };
  const nulls = Buffer.of(0, 1, 0, 0);
  for (const type of ['UInt32', 'DateTime', 'Int32', 'Date32', 'Time']) {
    const unsigned = type === 'UInt32' || type === 'DateTime';
    const expected = [0x04030201, unsigned ? 2147483648 : -2147483648, unsigned ? 4294967295 : -1, 0];
    assert.deepEqual(decodeColumn(type, bytes, 4, undefined, codec, 'legacy'), expected, type);
    const nullable = 'Nullable(' + type + ')';
    expected[1] = null;
    assert.deepEqual(decodeColumn(nullable, bytes, 4, nulls, codec, 'legacy'), expected, nullable);
    const compression = { method: 'ZSTD', level: 1 };
    const { data, nullMap } = encodeColumn(nullable, expected, 4, compression, 'native');
    assert.deepEqual(decodeColumn(nullable, data, 4, nullMap, compression, 'native'), expected, nullable);
  }
  assert.throws(() => decodeColumn('Int32', bytes, 5, undefined, codec, 'legacy'), /ended before/);
  assert.throws(() => decodeColumn('UInt32', bytes, 3, undefined, codec, 'legacy'), /trailing bytes/);
});
