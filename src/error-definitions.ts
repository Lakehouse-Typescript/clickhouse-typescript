export class RowBinaryIncompleteError extends Error {
  constructor(readonly requiredLength: number) {
    super('RowBinary body ended before its declared value was complete');
  }
}
