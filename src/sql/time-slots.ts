/** The start of the half hour of a moment, in seconds or, if the result has the type of the moment, in its ticks. */
export function roundTimeSlot(value: number | bigint, precision: number, isWide: boolean): number | bigint {
  const scale = 10n ** BigInt(precision);
  const ticks = BigInt(value);
  const width = 1800n * scale;
  const rounded = ticks >= 0n ? ticks / width * 1800n : -((-ticks + width - 1n) / width) * 1800n;
  if (isWide) return rounded * scale;
  return Number(rounded < 0n ? 0n : rounded > 4_294_967_295n ? 4_294_967_295n : rounded);
}

export function calculateTimeSlots(
  start: number | bigint | null, duration: number | bigint | null, size: bigint,
  startScale: number, durationScale: number, sizeScale: number, resultScale: number, wide: boolean,
): readonly (number | bigint)[] {
  const scale = (value: number | bigint | null, from: number): bigint =>
    BigInt.asIntN(64, BigInt(value ?? 0) * 10n ** BigInt(resultScale - from));
  if (wide) {
    const first = scale(start, startScale);
    const last = BigInt.asIntN(64, first + scale(duration, durationScale));
    const step = BigInt.asIntN(64, size * 10n ** BigInt(resultScale - sizeScale));
    if (step <= 0n) throw new Error('Time slot size must be positive');
    const from = first / step;
    const to = last / step;
    if (to - from > 10_000_000n) throw new Error('Too many time slots');
    const result: bigint[] = [];
    for (let index = from; index <= to; index++) result.push(BigInt.asIntN(64, index * step));
    return result;
  }
  const first = BigInt.asUintN(32, BigInt(start ?? 0));
  const last = BigInt.asUintN(32, first + BigInt(duration ?? 0));
  const step = BigInt.asUintN(32, size);
  if (step === 0n) throw new Error('Time slot size must be positive');
  const from = first / step;
  const to = last / step;
  if (to - from > 10_000_000n) throw new Error('Too many time slots');
  const result: number[] = [];
  for (let index = from; index <= to; index++) result.push(Number(index * step));
  return result;
}
