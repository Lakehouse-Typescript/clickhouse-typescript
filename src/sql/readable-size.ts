/** Writes a number of bytes the way ClickHouse does in its messages. */
export function readableSize(value: number): string {
  const units = [' B', ' KiB', ' MiB', ' GiB', ' TiB', ' PiB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return value.toFixed(2) + units[unit]!;
}
