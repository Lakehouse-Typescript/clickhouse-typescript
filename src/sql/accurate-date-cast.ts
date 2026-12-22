export function parseAccurateDate(bytes: Buffer, date32: boolean, fixed: boolean): number | undefined {
  const text = bytes.toString('latin1');
  const parts = /^(\d{4})(?:(\d{2})(\d{2})|([^0-9])(\d{1,2})([^0-9])(\d{1,2}))/.exec(text);
  if (parts === null) return undefined;

  let end = parts[0].length;
  if (fixed) while (text.charCodeAt(end) === 0) end++;
  if (end !== text.length) {
    const dateTime = text[end] === ' ' || text[end] === 'T';
    const seconds = text.length === 19;
    const fraction = text.length >= 21 && text[19] === '.' && /^\d+$/.test(text.slice(20));
    if (!dateTime || !seconds && !fraction) return undefined;
  }

  const year = Number(parts[1]);
  const month = Number(parts[2] ?? parts[5]);
  const day = Number(parts[3] ?? parts[7]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return date32 ? -25567 : 0;

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  const days = date.getTime() / 86_400_000;
  return date32 ? days : Math.max(0, Math.min(65_535, days));
}
