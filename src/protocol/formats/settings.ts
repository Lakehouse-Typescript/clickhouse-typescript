export type SettingsMap = ReadonlyMap<string, unknown>;

/** Reads format settings by their ClickHouse names; a missing or empty map gives the server defaults. */
export class FormatSettings {
  constructor(readonly values: SettingsMap = new Map()) {}

  flag(name: string, fallback = false): boolean {
    const value = this.values.get(name);
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number' || typeof value === 'bigint') return Number(value) !== 0;
    if (typeof value === 'string') return value === '1' || value.toLowerCase() === 'true';
    return fallback;
  }

  number(name: string, fallback: number): number {
    const value = this.values.get(name);
    if (typeof value === 'number' || typeof value === 'bigint') return Number(value);
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return fallback;
  }

  text(name: string, fallback: string): string {
    const value = this.values.get(name);
    return value === undefined || value === null ? fallback : String(value);
  }

  with(overrides: Readonly<Record<string, unknown>>): FormatSettings {
    return new FormatSettings(new Map([...this.values, ...Object.entries(overrides)]));
  }
}
