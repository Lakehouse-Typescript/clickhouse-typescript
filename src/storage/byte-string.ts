import { isUtf8 } from 'node:buffer';

export function decodeByteString(bytes: Uint8Array): string | Buffer {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return isUtf8(buffer) ? buffer.toString('utf8') : Buffer.from(buffer);
}
