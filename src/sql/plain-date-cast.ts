import {
  baseDataType,
  clickHouseTimeZoneOffsetAt,
  dateTime64PrecisionOf,
  effectiveTimeZone,
  isClickHouseTimeZone,
  timeZoneOffsetAt,
  timeZoneOf,
  type DataType,
} from '../storage/types.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { time64PrecisionOf } from '../storage/time-value.js';
import { parseAccurateDate } from './accurate-date-cast.js';

function localDay(seconds: number, zone: string | undefined): number {
  const timeZone = zone ?? effectiveTimeZone();
  if (timeZone !== undefined && !isClickHouseTimeZone(timeZone)) throw new Error('Unknown time zone ' + timeZone);
  const offset = timeZone === undefined ? timeZoneOffsetAt(seconds) : clickHouseTimeZoneOffsetAt(seconds, timeZone);
  return Math.max(-719_528, Math.min(2_932_896, Math.floor((seconds + offset) / 86_400)));
}

function floorTicks(ticks: bigint, scale: bigint): bigint {
  return ticks >= 0n ? ticks / scale : -((-ticks + scale - 1n) / scale);
}

export function convertPlainDate(
  value: unknown, source: DataType, date32: boolean, zone?: string,
): number {
  const base = baseDataType(source);
  if (base === 'String' || base.startsWith('FixedString(')) {
    const parsed = parseAccurateDate(Buffer.from(value as string | Uint8Array), date32, base !== 'String');
    if (parsed === undefined) throw new Error('Cannot parse ' + (date32 ? 'Date32' : 'Date') + ' from ' + base);
    return parsed;
  }
  if (base === 'Date' || base === 'Date32') {
    if (typeof value !== 'number') throw new Error('Invalid date value');
    if (base === 'Date32' && !date32 && zone !== undefined && !isClickHouseTimeZone(zone)) {
      throw new Error('Unknown time zone ' + zone);
    }
    return date32 ? value : Number(BigInt.asUintN(16, BigInt(value)));
  }
  if (base === 'DateTime' || base === 'DateTime64') {
    const seconds = base === 'DateTime' ? Number(value) :
      Number(floorTicks(value as bigint, 10n ** BigInt(dateTime64PrecisionOf(source) ?? 3)));
    const day = localDay(seconds, zone ?? timeZoneOf(source));
    return date32 ? day : Number(BigInt.asUintN(16, BigInt(day)));
  }
  if (base === 'Time' || base === 'Time64') {
    if (zone !== undefined && !isClickHouseTimeZone(zone)) throw new Error('Unknown time zone ' + zone);
    const scale = 10n ** BigInt(base === 'Time64' ? time64PrecisionOf(source) ?? 3 : 0);
    const day = floorTicks(BigInt(value as number | bigint), 86_400n * scale);
    return Number(date32 ? day : BigInt.asUintN(16, day));
  }
  if (decimalTypeInfo(source) !== undefined) throw new Error('Cannot convert ' + source + ' to a date');
  if (!/^(?:U?Int(?:8|16|32|64|128|256)|Float32|Float64|BFloat16|Bool|Enum8|Enum16)$/.test(base)) {
    throw new Error('Cannot convert ' + source + ' to a date');
  }
  const number = typeof value === 'boolean' ? Number(value) : value;
  if (typeof number !== 'number' && typeof number !== 'bigint') throw new Error('Invalid numeric date value');
  if (typeof number === 'number' && !Number.isFinite(number)) {
    if (!date32) throw new Error('Cannot convert an infinite or NaN value to Date');
    if (Number.isNaN(number) || number < 0) return -719_528;
  }
  const min = date32 ? -719_528 : 0;
  const maxDay = date32 ? 2_932_896 : 65_535;
  const maxTime = date32 ? 253_402_300_799 : 4_294_967_295;
  if (number < min) return min;
  if (number <= maxDay) return Math.trunc(Number(number));
  const seconds = number > maxTime ? maxTime : Math.trunc(Number(number));
  const day = localDay(seconds, zone);
  return date32 ? day : Number(BigInt.asUintN(16, BigInt(day)));
}
