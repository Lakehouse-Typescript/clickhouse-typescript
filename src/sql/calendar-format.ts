export type CalendarFormatPart = string | { readonly code: string };

export const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];

const calendarFormats = new Map<string, readonly CalendarFormatPart[]>();
const calendarFormatCodes = new Set('abcCdDefFgGhH iIjklmMnpQrRsStTuVwWyYz%'.replace(/ /g, ''));

export function calendarFormatParts(format: string): readonly CalendarFormatPart[] {
  const cached = calendarFormats.get(format);
  if (cached !== undefined) return cached;
  const parts: CalendarFormatPart[] = [];
  let start = 0;
  for (let index = 0; index < format.length; index++) {
    if (format[index] !== '%') continue;
    if (index > start) parts.push(format.slice(start, index));
    const code = format[++index];
    if (code === undefined) throw new Error('A format string cannot end with %');
    if (!calendarFormatCodes.has(code)) throw new Error('Unsupported date format %' + code);
    parts.push({ code });
    start = index + 1;
  }
  if (start < format.length) parts.push(format.slice(start));
  if (calendarFormats.size >= 256) calendarFormats.delete(calendarFormats.keys().next().value!);
  calendarFormats.set(format, parts);
  return parts;
}
