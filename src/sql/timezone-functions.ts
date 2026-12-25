import {
  baseDataType, clickHouseTimeZoneOffsetAt, dateTime64PrecisionOf, effectiveTimeZone, isAggregateFunctionDataType, isArrayDataType,
  isClickHouseTimeZone, isLowCardinalityDataType, isNullableValueType, systemTimeZone, timeZoneOf,
  type DataType,
} from '../storage/types.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';

export function isTimeZoneFunction(name: string): boolean {
  return ['timezone', 'servertimezone', 'timezoneof', 'timezoneoffset', 'totimezone'].includes(name);
}

export function timeZoneFunctionType(
  name: string, types: readonly (DataType | undefined)[], zone?: unknown,
): DataType | undefined {
  if (name === 'timezone' || name === 'servertimezone') return types.length === 0 ? 'String' : undefined;
  const input = types[0];
  if (name === 'totimezone' && types.length === 2 &&
      (input === 'Nullable(Nothing)' || types[1] === 'Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (name === 'timezoneoffset' && types.length === 1 && input === 'Nullable(Nothing)') return 'Nullable(Nothing)';
  if (input === undefined || isArrayDataType(input) || isAggregateFunctionDataType(input)) return undefined;
  const base = baseDataType(input);
  if (base !== 'DateTime' && base !== 'DateTime64') return undefined;
  const zoneType = name === 'totimezone' ? types[1] : undefined;
  const lowCardinality = isLowCardinalityDataType(input) || zoneType !== undefined && isLowCardinalityDataType(zoneType);
  const wrap = (result: string): DataType => {
    const nullable = isNullableValueType(input) || isNullableValueType(zoneType) ? 'Nullable(' + result + ')' : result;
    return (lowCardinality ? 'LowCardinality(' + nullable + ')' : nullable) as DataType;
  };
  if (name === 'timezoneof') return types.length === 1 && !lowCardinality ? 'String' : undefined;
  if (name === 'timezoneoffset') {
    const givenZone = types[1] === undefined ? undefined : isLowCardinalityDataType(types[1]) ? types[1].slice(15, -1) : types[1];
    const isZone = givenZone === undefined || givenZone === 'String' && typeof zone === 'string' && (zone === '' || isClickHouseTimeZone(zone));
    return types.length <= 2 && isZone ? wrap('Int32') : undefined;
  }
  if (name !== 'totimezone' || types.length !== 2 || zoneType === undefined || isArrayDataType(zoneType) ||
      isAggregateFunctionDataType(zoneType)) return undefined;
  const zoneBase = baseDataType(zoneType);
  if (zoneBase !== 'String' && !isFixedStringDataType(zoneBase)) return undefined;
  const zoneName = zone instanceof Uint8Array ? Buffer.from(zone).toString('utf8') : zone;
  if (zoneName !== null && (typeof zoneName !== 'string' || zoneName !== '' && !isClickHouseTimeZone(zoneName))) return undefined;
  const suffix = zoneName === null || zoneName === '' ? '' : "'" + zoneName + "'";
  const result = base === 'DateTime' ? suffix === '' ? 'DateTime' : "DateTime(" + suffix + ")"
    : 'DateTime64(' + (dateTime64PrecisionOf(input) ?? 3) + (suffix === '' ? '' : ', ' + suffix) + ')';
  return wrap(result);
}

export function evaluateTimeZoneFunction(
  name: string, values: readonly unknown[], types: readonly (DataType | undefined)[],
): unknown {
  if (name === 'timezone') return effectiveTimeZone() ?? 'UTC';
  if (name === 'servertimezone') return systemTimeZone() ?? 'UTC';
  if (name === 'totimezone') return values[0] === null || values[1] === null ? null : values[0];
  const input = types[0]!;
  if (name === 'timezoneof') return timeZoneOf(input) ?? effectiveTimeZone() ?? 'UTC';
  if (values[0] === null) return null;
  const precision = dateTime64PrecisionOf(input);
  let seconds: number;
  if (precision === undefined) seconds = Number(values[0]);
  else {
    const ticks = BigInt(values[0] as number | bigint);
    const scale = 10n ** BigInt(precision);
    seconds = Number(ticks / scale - (ticks < 0n && ticks % scale !== 0n ? 1n : 0n));
  }
  return clickHouseTimeZoneOffsetAt(seconds, (values[1] as string | undefined || undefined) ?? timeZoneOf(input) ?? effectiveTimeZone() ?? 'UTC');
}
