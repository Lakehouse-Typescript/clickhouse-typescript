declare module 'lz4js' {
  const lz4: {
    compress(input: Uint8Array): Uint8Array;
  };
  export default lz4;
}
