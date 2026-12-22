import { parseBestEffortDateTime as parseDateTime } from '../storage/best-effort-date-time.js';
import { clickHouseDateTimeFromParts, timeZoneOffsetAt, type DateTime64Precision } from '../storage/types.js';

export function isBestEffortDateTime(name: string): boolean {
  return /^(?:parsedatetime(?:32)?besteffort(?:us)?|parsedatetime64besteffort(?:us)?)(?:ornull|orzero)?$/.test(name) &&
    !name.startsWith('parsedatetime32besteffortus');
}

export function parseBestEffortDateTime(
  input: string, precision: DateTime64Precision | undefined, us: boolean, timeZone: string, fixedString = false,
): number | bigint {
  return parseDateTime(input, precision, us, timeZone, {
    fromParts: clickHouseDateTimeFromParts,
    offsetAt: timeZoneOffsetAt,
  }, fixedString);
}
