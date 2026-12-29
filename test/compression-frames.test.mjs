import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeCompressedBlocks, encodeCompressedBlocks } from '../dist/protocol/compressed-block.js';
import { compressContent, compressionStream, decompressContent } from '../dist/server/http-compression.js';
import { compressFile, decompressFile } from '../dist/sql/file-table.js';
import { xxHash32 } from '../dist/storage/xxhash.js';

const skip = Buffer.from('502a4d1803000000010203', 'hex');

for (const method of ['lz4', 'zstd']) {
  const encode = (data) => compressContent(data, method, 3);
  const pieces = [Buffer.from('a'.repeat(100)), Buffer.alloc(0), Buffer.alloc(16384, 42), Buffer.from('last')];
  const data = Buffer.concat(pieces);
  const frames = Buffer.concat([encode(pieces[0]), skip, ...pieces.slice(1).map(encode)]);
  test(`${method} reads consecutive frames from files and HTTP bodies within the decoded byte limit`, () => {
    assert.deepEqual(decompressFile(frames, method), data);
    assert.deepEqual(decompressContent(frames, method, data.length), data);
    assert.deepEqual(decompressContent(encode(pieces[0]), method, 100), pieces[0]);
    assert.throws(() => decompressContent(frames, method, data.length - 1), { errorName: 'QUERY_IS_TOO_LARGE' });
  });

  test(`${method} rejects a truncated final frame`, () => {
    const partial = frames.subarray(0, -1);
    assert.throws(() => decompressFile(partial, method));
    assert.throws(() => decompressContent(partial, method, 1e6), { errorName: method.toUpperCase() + '_DECODER_FAILED' });
  });

  test(`${method} Native blocks check the total size before decoding the next block`, () => {
    const blocks = Buffer.concat(pieces.map((piece) => encodeCompressedBlocks(piece, method)));
    assert.deepEqual(decodeCompressedBlocks(blocks, data.length), data);
    blocks[blocks.length - 1] ^= 1;
    assert.throws(() => decodeCompressedBlocks(blocks, data.length - 1), { errorName: 'QUERY_IS_TOO_LARGE' });
    assert.throws(() => decodeCompressedBlocks(blocks, data.length), { errorName: 'CHECKSUM_DOESNT_MATCH' });
  });
}

test('LZ4 linked blocks use earlier bytes and verify block and content checksums', () => {
  const word = (n) => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(n);
    return buffer;
  };
  const expected = Buffer.from('abcdabcdabcdabcdabcdef');
  const descriptor = Buffer.from([0x5c, 0x40, expected.length, 0, 0, 0, 0, 0, 0, 0]);
  const raw = Buffer.from('abcd');
  const match = Buffer.from([8, 4, 0, 0x60, ...Buffer.from('abcdef')]);
  const frame = Buffer.concat([
    word(0x184d2204), descriptor, Buffer.from([xxHash32(descriptor) >>> 8]),
    word(0x80000000 + raw.length), raw, word(xxHash32(raw)),
    word(match.length), match, word(xxHash32(match)), word(0), word(xxHash32(expected)),
  ]);
  assert.deepEqual(decompressFile(frame, 'lz4'), expected);
  for (const index of [14, 23, frame.length - 1]) {
    const corrupted = Buffer.from(frame);
    corrupted[index] ^= 1;
    assert.throws(() => decompressFile(corrupted, 'lz4'));
  }
});

test('LZ4 file and HTTP writers use independent blocks and store short tails verbatim', async () => {
  const prefix = Buffer.alloc(65536, 0x61);
  const tail = Buffer.from('xyz');
  const data = Buffer.concat([prefix, tail]);
  const frame = compressFile(data, 'lz4');
  assert.deepEqual(frame, compressContent(data, 'lz4', 1));
  assert.equal(frame.subarray(0, 7).toString('hex'), '04224d18604082');
  const length = frame.readUInt32LE(7);
  assert.ok(length > 0 && length < prefix.length);
  assert.equal(frame.readUInt32LE(11 + length), 0x80000000 + tail.length);
  assert.deepEqual(frame.subarray(15 + length, -4), tail);
  assert.equal(frame.readUInt32LE(frame.length - 4), 0);
  assert.deepEqual(decompressFile(frame, 'lz4'), data);
  assert.equal(compressFile(Buffer.alloc(0), 'lz4').toString('hex'), '04224d1860408200000000');

  const stream = compressionStream('lz4', 1);
  stream.write(prefix);
  stream.end(tail);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.deepEqual(decompressContent(Buffer.concat(chunks), 'lz4', data.length), data);
});
