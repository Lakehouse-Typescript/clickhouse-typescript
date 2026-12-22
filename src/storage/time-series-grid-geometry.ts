import { isAggregateDecimalParameter, type AggregateFunctionParameter } from './aggregate-parameters.js';

const MIN_I64 = -(1n << 63n);
const MAX_I64 = (1n << 63n) - 1n;
const MAX_GRID_SIZE = 0xff_ffffn;
type DateTimeFromParts = (year: number, month: number, day: number, hour: number, minute: number, second: number, timeZone: string) => number;

function floorDiv(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return value % divisor < 0n ? quotient - 1n : quotient;
}

function ceilDiv(value: bigint, divisor: bigint): bigint {
  return -floorDiv(-value, divisor);
}

function scaledDecimal(text: string, scale: number): bigint | undefined {
  text = text.replace(/^([+-]?)\./, (_, sign: string) => sign + '0.');
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) return undefined;
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000 || (match[3]?.length ?? 0) > 1000) return undefined;
  const digits = BigInt(match[2]! + (match[3] ?? ''));
  const shift = scale + exponent - (match[3]?.length ?? 0);
  const result = shift < 0 ? digits / (10n ** BigInt(-shift)) : digits * (10n ** BigInt(shift));
  return match[1] === '-' ? -result : result;
}

function gridParameter(value: AggregateFunctionParameter | undefined, scale: number, duration: boolean,
  timeZone: string, fromParts: DateTimeFromParts): bigint {
  let result: bigint | undefined;
  if (typeof value === 'boolean') result = BigInt(value) * 10n ** BigInt(scale);
  else if (typeof value === 'bigint') result = value * 10n ** BigInt(scale);
  else if (isAggregateDecimalParameter(value)) {
    const scaled = scaledDecimal(value.decimal, value.scale);
    if (scaled !== undefined) result = scaled * 10n ** BigInt(scale - value.scale);
  }
  else if (typeof value === 'number' && Number.isFinite(value)) {
    const scaled = value * 10 ** scale;
    if (Number.isFinite(scaled)) result = BigInt(Math.trunc(scaled));
  } else if (typeof value === 'string') {
    result = scaledDecimal(value, scale);
    if (result === undefined && duration) {
      const units: Record<string, [bigint, bigint]> = {
        ms: [1n, 1000n], s: [1n, 1n], m: [60n, 1n], h: [3600n, 1n],
        d: [86400n, 1n], w: [604800n, 1n], y: [31536000n, 1n],
      };
      const sign = value.startsWith('-') ? -1n : 1n;
      const unsigned = /^[+-]/.test(value) ? value.slice(1) : value;
      const parts = [...unsigned.matchAll(/(\d+)(ms|s|m|h|d|w|y)/g)];
      const order = ['y', 'w', 'd', 'h', 'm', 's', 'ms'];
      if (parts.length && parts.map((part) => part[0]).join('') === unsigned &&
          parts.every((part, index) => index === 0 || order.indexOf(part[2]!) > order.indexOf(parts[index - 1]![2]!))) {
        result = parts.reduce((sum, part) => {
          const [numerator, denominator] = units[part[2]!]!;
          return sum + BigInt(part[1]!) * numerator * 10n ** BigInt(scale) / denominator;
        }, 0n) * sign;
      }
    } else if (result === undefined) {
      const match = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)?)?$/.exec(value);
      if (match !== null) {
        const [year, month, day] = match[1]!.split('-').map(Number);
        const [hour, minute, second] = (match[2] ?? '00:00:00').split(':').map(Number);
        const seconds = match[4] === undefined
          ? fromParts(year!, month!, day!, hour!, minute!, second!, timeZone)
          : Date.parse(`${match[1]}T${match[2] ?? '00:00:00'}${match[4]}`) / 1000;
        if (Number.isSafeInteger(seconds)) {
          result = BigInt(seconds) * 10n ** BigInt(scale) +
            (scaledDecimal('0.' + (match[3] ?? '0'), scale) ?? 0n);
        }
      }
    }
  }
  if (result === undefined || result < MIN_I64 || result > MAX_I64) throw new Error('Invalid time series grid parameter');
  return result;
}

export interface TimeSeriesGridGeometry {
  readonly start: bigint;
  readonly step: bigint;
  readonly window: bigint;
  readonly multiplier: bigint;
  readonly size: number;
  readonly perStep: bigint;
  readonly perWindow: bigint;
  readonly firstWindow: bigint;
  readonly remainder: bigint;
  readonly bucketCount: bigint;
  readonly rangeStart: bigint;
  readonly rangeEnd: bigint;
}

export function timeSeriesGridGeometry(
  parameters: readonly AggregateFunctionParameter[] | undefined, timestampScale: number, unsignedTimestamp: boolean,
  timeZone: string, fromParts: DateTimeFromParts,
): TimeSeriesGridGeometry {
  if (parameters?.length !== 4) throw new Error('Time series grids expect start, end, step and window');
  const scale = Math.max(3, timestampScale, ...parameters.map((value) => isAggregateDecimalParameter(value) ? value.scale : 0));
  const start = gridParameter(parameters[0], scale, false, timeZone, fromParts);
  const end = gridParameter(parameters[1], scale, false, timeZone, fromParts);
  let step = gridParameter(parameters[2], scale, true, timeZone, fromParts);
  const window = gridParameter(parameters[3], scale, true, timeZone, fromParts);
  if (end < start || window < 0n || end !== start && step <= 0n) throw new Error('Invalid time series grid range');
  if (end === start) step = 0n;
  const size = step === 0n ? 1n : (end - start) / step + 1n;
  if (size > MAX_GRID_SIZE) throw new Error('Time series grid is too large');
  const multiplier = 10n ** BigInt(scale - timestampScale);
  const remainder = step !== 0n && window > step ? window % step : 0n;
  const perStep = window === 0n ? 0n : remainder === 0n ? 1n : 2n;
  const perWindow = window === 0n ? 0n : step === 0n ? 1n : remainder !== 0n ?
    2n * (window / step) + 1n : window < step ? 1n : window / step;
  let firstWindow = perWindow;
  if (window !== 0n && step !== 0n) {
    const headroom = start - MIN_I64;
    const wholeSteps = headroom / step;
    const reachable = perStep === 1n ? wholeSteps + 1n :
      2n * wholeSteps + 1n + (headroom % step >= remainder ? 1n : 0n);
    if (firstWindow > reachable) firstWindow = reachable;
  }
  const alignedEnd = start + (size - 1n) * step;
  let rangeStart = 1n, rangeEnd = 0n, bucketCount = 0n;
  if (window !== 0n) {
    const offset = -(firstWindow - 1n);
    const firstGrid = start + (perStep === 1n ? offset : offset / 2n) * step;
    const beforeSplit = perStep === 2n && firstWindow % 2n === 0n;
    const firstEnd = firstGrid - (beforeSplit ? remainder : 0n);
    const width = perStep === 1n ? (step === 0n || window < step ? window : step) :
      firstWindow % 2n === 0n ? step - remainder : remainder;
    const firstWidth = width < firstEnd - MIN_I64 + 1n ? width : firstEnd - MIN_I64 + 1n;
    rangeStart = ceilDiv(firstEnd - firstWidth + 1n, multiplier);
    rangeEnd = floorDiv(alignedEnd, multiplier);
    const min = unsignedTimestamp ? 0n : MIN_I64;
    const max = unsignedTimestamp ? 0xffff_ffffn : MAX_I64;
    if (rangeStart < min) rangeStart = min;
    if (rangeEnd > max) rangeEnd = max;
    if (rangeStart <= rangeEnd) bucketCount = firstWindow + (size - 1n) * perStep;
  }
  return { start, step, window, multiplier, size: Number(size), perStep, perWindow, firstWindow,
    remainder, bucketCount, rangeStart, rangeEnd };
}

export function timeSeriesGridBucket(grid: TimeSeriesGridGeometry, timestamp: bigint): bigint | undefined {
  if (grid.bucketCount === 0n || timestamp < grid.rangeStart || timestamp > grid.rangeEnd) return undefined;
  const time = timestamp * grid.multiplier;
  if (time > grid.start) {
    const offset = time - grid.start;
    const whole = offset / grid.step;
    const partial = offset % grid.step;
    const distance = partial === 0n ? 0n : grid.step - partial;
    if (distance >= grid.window) return undefined;
    const point = whole + (partial === 0n ? 0n : 1n);
    return grid.perStep === 1n ? point + grid.firstWindow - 1n :
      2n * point + grid.firstWindow - 1n - (distance >= grid.remainder ? 1n : 0n);
  }
  if (grid.step === 0n) return 0n;
  const offset = grid.start - time;
  const whole = offset / grid.step;
  return grid.perStep === 1n ? grid.firstWindow - 1n - whole :
    grid.firstWindow - 1n - 2n * whole - (offset % grid.step >= grid.remainder ? 1n : 0n);
}
