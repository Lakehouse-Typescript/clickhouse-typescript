const bits = new DataView(new ArrayBuffer(8));

function positiveFloatParts(raw: bigint): readonly [bigint, number] {
  const exponent = Number(raw >> 52n);
  const fraction = raw & 0x000f_ffff_ffff_ffffn;
  return exponent === 0 ? [fraction, -1074] : [fraction | 0x0010_0000_0000_0000n, exponent - 1075];
}

function compareMidpointCube(left: bigint, right: bigint, value: bigint, valueExponent: number): bigint {
  const [a, ae] = positiveFloatParts(left);
  const [b, be] = positiveFloatParts(right);
  const exponent = Math.min(ae, be);
  const midpoint = (a << BigInt(ae - exponent)) + (b << BigInt(be - exponent));
  const cube = midpoint * midpoint * midpoint;
  const cubeExponent = 3 * (exponent - 1);
  return cubeExponent >= valueExponent
    ? (cube << BigInt(cubeExponent - valueExponent)) - value
    : cube - (value << BigInt(valueExponent - cubeExponent));
}

export function roundedCubeRoot(value: number): number {
  if (!Number.isFinite(value) || value === 0) return value;
  const magnitude = Math.abs(value);
  bits.setFloat64(0, magnitude, true);
  const [significand, exponent] = positiveFloatParts(bits.getBigUint64(0, true));
  bits.setFloat64(0, Math.cbrt(magnitude), true);
  let candidate = bits.getBigUint64(0, true);
  for (;;) {
    const odd = (candidate & 1n) !== 0n;
    const lower = compareMidpointCube(candidate - 1n, candidate, significand, exponent);
    if (lower > 0n || lower === 0n && odd) {
      candidate -= 1n;
      continue;
    }
    const upper = compareMidpointCube(candidate, candidate + 1n, significand, exponent);
    if (upper < 0n || upper === 0n && odd) {
      candidate += 1n;
      continue;
    }
    bits.setBigUint64(0, candidate, true);
    const result = bits.getFloat64(0, true);
    return value < 0 ? -result : result;
  }
}
