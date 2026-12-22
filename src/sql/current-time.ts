const nanosecondsPerMillisecond = 1_000_000n;
const origin = performance.timeOrigin;
const originNanoseconds = BigInt(Math.trunc(origin)) * nanosecondsPerMillisecond +
  BigInt(Math.round((origin % 1) * 1_000_000));

export function captureCurrentTime(): bigint {
  const time = originNanoseconds + BigInt(Math.floor(performance.now() * 1_000_000));
  const wall = BigInt(Date.now()) * nanosecondsPerMillisecond;
  return time - wall > 100_000_000n || wall - time > 100_000_000n ? wall : time;
}

export function isCurrentTimeFunction(name: string, originalName?: string): boolean {
  if (name === 'nowinblock') return originalName === 'nowInBlock';
  if (name === 'nowinblock64') return originalName === 'nowInBlock64';
  if (name === 'yesterday') return originalName === undefined;
  return ['now', 'now64', 'today', 'current_timestamp', 'localtimestamp', 'current_date', 'curdate',
    'utctimestamp', 'localtime'].includes(name);
}

export function currentTimeWithoutParentheses(name: string): boolean {
  return ['now', 'today', 'current_timestamp', 'localtimestamp', 'current_date', 'curdate', 'localtime']
    .includes(name.toLowerCase());
}

export function currentTimeTicks(nanoseconds: bigint, precision: number): bigint {
  return nanoseconds / 10n ** BigInt(9 - precision);
}
