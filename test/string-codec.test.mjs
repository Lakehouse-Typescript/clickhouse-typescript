import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeColumn, decodeNativeValue, encodeColumn } from '../dist/storage/codec.js';

test('ASCII granules preserve byte boundaries, nulls and sliced input buffers', () => {
  const values = ['', 'a\0b', null, '\x7f'.repeat(127), 'tail'];
  for (const format of ['legacy', 'clickhouse', 'native']) {
    for (const codec of [{ method: 'NONE' }, { method: 'ZSTD', level: 1 }]) {
      const { data, nullMap } = encodeColumn('Nullable(String)', values, values.length, codec, format);
      const view = Buffer.concat([Buffer.of(255), data, Buffer.of(255)]).subarray(1, -1);
      assert.deepEqual(decodeColumn('Nullable(String)', view, values.length, nullMap, codec, format), values);
    }
  }
});

test('String columns retain text, binary values and NULL across length encodings', () => {
  const values = ['', null, 'a\0b', '東京', '\uFFFD', Buffer.of(0xc3, 0x28),
    'x'.repeat(127), 'é'.repeat(64), '🦫'.repeat(4096), 'tail'];
  for (const format of ['legacy', 'clickhouse', 'native']) {
    for (const codec of [{ method: 'NONE' }, { method: 'ZSTD', level: 1 }]) {
      const { data, nullMap } = encodeColumn('Nullable(String)', values, values.length, codec, format);
      assert.deepEqual(decodeColumn('Nullable(String)', data, values.length, nullMap, codec, format), values);
    }
  }
});

test('String decoders reject incomplete lengths, truncated payloads and extra bytes', () => {
  const legacy = (data) => decodeColumn('String', data, 1, undefined, { method: 'NONE' }, 'legacy');
  assert.throws(() => legacy(Buffer.of(1, 0, 0)), /ended before/);
  assert.throws(() => legacy(Buffer.of(2, 0, 0, 0, 97)), /ended before/);
  assert.throws(() => legacy(Buffer.of(0, 0, 0, 0, 97)), /trailing bytes/);
  assert.throws(() => decodeNativeValue('String', Buffer.of(128)), /Invalid variable integer/);
  assert.throws(() => decodeNativeValue('String', Buffer.of(2, 97)), /ended before/);
});
