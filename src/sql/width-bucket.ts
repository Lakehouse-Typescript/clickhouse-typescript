export type BucketResultType = 'UInt16' | 'UInt32' | 'UInt64';

export function isWidthBucketFunction(name: string, originalName?: string): boolean {
  if (name === 'width_bucket') return true;
  if (name !== 'widthbucket') return false;
  if (originalName !== 'widthBucket') throw new Error('Unknown function ' + (originalName ?? name));
  return true;
}

export function bucketResultType(countType: string): BucketResultType | undefined {
  if (countType === 'Bool' || countType === 'UInt8') return 'UInt16';
  if (countType === 'UInt16') return 'UInt32';
  if (countType === 'UInt32' || countType === 'UInt64') return 'UInt64';
  return undefined;
}

export function isBucketNumber(type: string): boolean {
  return /^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|Bool)$/.test(type);
}

export function widthBucketValue(values: readonly unknown[], countType: string): number | bigint {
  const resultType = bucketResultType(countType)!;
  const [operand, low, high] = values.slice(0, 3).map(Number) as [number, number, number];
  const count = BigInt(values[3] as number | bigint | boolean);
  if (count === 0n) throw new Error('Last argument (count) for function widthBucket cannot be 0');
  if ([operand, low, high].some(Number.isNaN)) {
    throw new Error('The first three arguments (operand, low, high) cannot be NaN in function widthBucket');
  }
  if (!Number.isFinite(low) || !Number.isFinite(high)) {
    throw new Error('The second and third arguments (low, high) cannot be Inf function widthBucket');
  }
  let bucket: bigint;
  if (operand < low || low >= high) bucket = 0n;
  else if (operand >= high) bucket = countType === 'UInt32' ? BigInt.asUintN(32, count + 1n) : count + 1n;
  else {
    const relative = (operand - low) / (high - low);
    if (!Number.isFinite(relative)) throw new Error('The bucket calculation resulted in NaN or Inf');
    bucket = BigInt(Math.trunc(Number(count) * relative + 1));
  }
  if (resultType === 'UInt64') return BigInt.asUintN(64, bucket);
  return Number(BigInt.asUintN(resultType === 'UInt16' ? 16 : 32, bucket));
}
