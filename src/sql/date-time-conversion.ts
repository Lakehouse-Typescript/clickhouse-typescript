import { parseDateTimeStringWithOperations, type DateTimeInputMode } from '../storage/date-time-conversion.js';
import { clickHouseDateTimeFromParts, effectiveTimeZone, timeZoneOffsetAt, type DateTime64Precision } from '../storage/types.js';

export type { DateTimeInputMode } from '../storage/date-time-conversion.js';

export function parseDateTimeString(
  input: string, precision: DateTime64Precision | undefined, mode: DateTimeInputMode,
  timeZone = effectiveTimeZone() ?? 'UTC', fixedString = false,
): number | bigint {
  return parseDateTimeStringWithOperations(input, precision, mode, timeZone, {
    fromParts: clickHouseDateTimeFromParts,
    offsetAt: timeZoneOffsetAt,
  }, fixedString);
}
