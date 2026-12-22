export function exactQuantileValues(
  values: readonly unknown[],
  levels: readonly (number | bigint)[] | undefined,
  plural: boolean,
  emptyValue: unknown,
  variant = '',
): unknown {
  const sorted = values.filter((value) => typeof value !== 'number' || !Number.isNaN(value)).sort((left, right) => {
    const a = typeof left === 'boolean' ? Number(left) : left as number | bigint;
    const b = typeof right === 'boolean' ? Number(right) : right as number | bigint;
    if (typeof a === 'number' && Number.isNaN(a)) return typeof b === 'number' && Number.isNaN(b) ? 0 : 1;
    if (typeof b === 'number' && Number.isNaN(b)) return -1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const interpolated = variant === 'inclusive' || variant === 'exclusive';
  const results = (levels ?? [0.5]).map((level) => {
    const q = Number(level);
    const size = sorted.length;
    if (size === 0) return emptyValue;
    if (interpolated) {
      if (variant === 'exclusive' && (q === 0 || q === 1)) {
        throw new Error('QuantileExactExclusive cannot interpolate for the percentiles 1 and 0');
      }
      const h = variant === 'inclusive' ? q * (size - 1) + 1 : q * (size + 1);
      const n = Math.floor(h);
      if (n >= size) return Number(sorted[size - 1]);
      if (n < 1) return Number(sorted[0]);
      const a = sorted[n - 1] as number | bigint | boolean;
      const b = sorted[n] as number | bigint | boolean;
      const delta = typeof a === 'bigint' && typeof b === 'bigint' ? Number(b - a) : Number(b) - Number(a);
      return Number(a) + (h - n) * delta;
    }
    const index = variant === 'low' && q === 0.5 ? Math.floor((size - 1) / 2)
      : Math.min(Math.floor(q * size), size - 1);
    return sorted[index];
  });
  return plural ? results : results[0];
}

export function exactQuantileVariant(name: string): string {
  return /(?:low|high|inclusive|exclusive)$/.exec(name)?.[0] ?? '';
}

export function weightedExactQuantileValues(
  entries: Iterable<readonly [unknown, bigint]>,
  levels: readonly (number | bigint)[] | undefined,
  plural: boolean,
  emptyValue: unknown,
): unknown {
  const sorted = [...entries].sort(([left], [right]) => {
    const a = typeof left === 'boolean' ? Number(left) : left as number | bigint;
    const b = typeof right === 'boolean' ? Number(right) : right as number | bigint;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const total = sorted.reduce((sum, [, weight]) => sum + Number(weight), 0);
  const results = (levels ?? [0.5]).map((level) => {
    if (sorted.length === 0) return emptyValue;
    const threshold = Math.ceil(total * Number(level));
    let accumulated = 0;
    for (const [value, weight] of sorted) {
      accumulated += Number(weight);
      if (accumulated >= threshold) return value;
    }
    return sorted[sorted.length - 1]![0];
  });
  return plural ? results : results[0];
}

export function weightedInterpolatedQuantileValues(
  entries: Iterable<readonly [unknown, bigint]>,
  levels: readonly (number | bigint)[] | undefined,
  plural: boolean,
  emptyValue: unknown,
  native: boolean,
): unknown {
  const sorted = [...entries].filter(([, weight]) => weight > 0n).sort(([left], [right]) => {
    const a = typeof left === 'boolean' ? Number(left) : left as number | bigint;
    const b = typeof right === 'boolean' ? Number(right) : right as number | bigint;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const total = sorted.reduce((sum, [, weight]) => sum + weight, 0n);
  if (total > 0xffff_ffff_ffff_ffffn) throw new Error('The sum of weights in an exact weighted quantile does not fit UInt64');
  const atRank = (rank: bigint): unknown => {
    let cumulative = 0n;
    for (const [value, weight] of sorted) {
      cumulative += weight;
      if (cumulative > rank) return value;
    }
    return sorted[sorted.length - 1]![0];
  };
  const results = (levels ?? [0.5]).map((level) => {
    if (total === 0n) return emptyValue;
    const position = Number(total - 1n) * Number(level);
    const lower = BigInt(Math.floor(position));
    const higher = BigInt(Math.ceil(position));
    const a = atRank(lower) as number | bigint | boolean;
    const b = atRank(higher) as number | bigint | boolean;
    if (a === b || lower === higher) return native ? a : Number(a);
    const fraction = position - Math.floor(position);
    if (!native) return Number(a) * (1 - fraction) + Number(b) * fraction;
    const lo = BigInt(a);
    const hi = BigInt(b);
    let result: bigint;
    if (lo >= -0x20_0000_0000_0000n && lo <= 0x20_0000_0000_0000n &&
        hi >= -0x20_0000_0000_0000n && hi <= 0x20_0000_0000_0000n) {
      result = BigInt(Math.trunc(Number(lo) * (1 - fraction) + Number(hi) * fraction));
    } else {
      const bits = Buffer.allocUnsafe(8);
      bits.writeDoubleLE(fraction);
      const raw = bits.readBigUInt64LE();
      const exponent = Number((raw >> 52n) & 0x7ffn);
      const significand = (raw & 0x000f_ffff_ffff_ffffn) | (exponent === 0 ? 0n : 1n << 52n);
      const shift = BigInt(exponent === 0 ? 1074 : 1075 - exponent);
      const denominator = 1n << shift;
      result = (lo * denominator + (hi - lo) * significand) / denominator;
    }
    return typeof a === 'bigint' ? result : Number(result);
  });
  return plural ? results : results[0];
}
