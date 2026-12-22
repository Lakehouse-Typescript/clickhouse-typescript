declare module 'lz4js' {
  const lz4: {
    compress(input: Uint8Array): Uint8Array;
    decompress(input: Uint8Array, maxSize?: number): Uint8Array;
    decompressBound(input: Uint8Array): number;
  };
  export default lz4;
}
