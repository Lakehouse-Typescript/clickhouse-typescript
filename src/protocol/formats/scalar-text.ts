import { ClickHouseError } from '../../error-definitions.js';
import { formatDecimalText, formatDecimalValue } from '../../storage/decimal.js';
import { formatFloatText } from '../../storage/float-text.js';
import { type AddressDataType, formatAddressValue } from '../../storage/address-types.js';
import { enumTypeInfo } from '../../storage/enums.js';
import { formatTimeValue } from '../../storage/time-value.js';
import { clickHouseTimeZoneOffsetAt, effectiveTimeZone } from '../../storage/types.js';
import { type ByteSink, sanitizeUtf8, TSV_ESCAPES } from './sink.js';
import type { TextOutputSettings } from './text-settings.js';

export const NULL_TEXT = 'ᴺᵁᴸᴸ';

/** One data type with its text representations; the methods match ClickHouse's ISerialization. */
export abstract class TypeText {
  constructor(protected readonly settings: TextOutputSettings) {}

  /** Plain text, as in TabSeparatedRaw and in the cells of the Pretty formats. */
  abstract text(sink: ByteSink, value: unknown): void;

  escaped(sink: ByteSink, value: unknown): void {
    this.text(sink, value);
  }

  /** A field of TabSeparatedRaw: plain text, but NULL has its own representation. */
  raw(sink: ByteSink, value: unknown): void {
    this.text(sink, value);
  }

  /** The representation inside arrays, tuples and maps, and in the Values format. */
  quoted(sink: ByteSink, value: unknown): void {
    this.text(sink, value);
  }

  csv(sink: ByteSink, value: unknown): void {
    this.text(sink, value);
  }

  json(sink: ByteSink, value: unknown): void {
    this.text(sink, value);
  }

  jsonPretty(sink: ByteSink, value: unknown, _indent: number): void {
    this.json(sink, value);
  }

  /** The value of a Vertical row, where JSON columns are indented. */
  pretty(sink: ByteSink, value: unknown, _indent: number): void {
    this.text(sink, value);
  }

  /** A cell of the Pretty tables, where named tuples are printed like JSON objects. */
  cell(sink: ByteSink, value: unknown): void {
    this.text(sink, value);
  }

  /** The part of a Pretty cell that is inside an array, an unnamed tuple or a map. */
  quotedCell(sink: ByteSink, value: unknown): void {
    this.quoted(sink, value);
  }

  xml(sink: ByteSink, value: unknown): void {
    this.text(sink, value);
  }

  markdown(sink: ByteSink, value: unknown): void {
    this.escaped(sink, value);
  }

  hive(sink: ByteSink, value: unknown, _level: number): void {
    this.text(sink, value);
  }

  /** Whether an array of this type is broken into lines in pretty JSON. */
  get nested(): boolean {
    return false;
  }
}

export function xmlText(sink: ByteSink, value: string | Uint8Array): void {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  sink.reserve(bytes.length * 5);
  for (const byte of bytes) {
    if (byte === 60) sink.ascii('&lt;');
    else if (byte === 38) sink.ascii('&amp;');
    else sink.byte(byte);
  }
}

export class NumberText extends TypeText {
  constructor(settings: TextOutputSettings, private readonly quoteJson: boolean) {
    super(settings);
  }

  text(sink: ByteSink, value: unknown): void {
    if (typeof value === 'number') sink.integer(value);
    else if (typeof value === 'bigint') {
      if (value <= 9_007_199_254_740_991n && value >= -9_007_199_254_740_991n) sink.integer(Number(value));
      else sink.ascii(value.toString());
    } else if (typeof value === 'boolean') sink.byte(value ? 49 : 48);
    else sink.utf8(String(value));
  }

  override json(sink: ByteSink, value: unknown): void {
    if (this.quoteJson) sink.byte(34);
    this.text(sink, value);
    if (this.quoteJson) sink.byte(34);
  }
}

/** The shortest decimal that reads back as the same Float32. */
export function float32Text(value: number): string {
  const text = String(value);
  // Every decimal of at most six digits is distinguishable in Float32, so a short Float64 text is already the answer.
  if (text.length <= 7) return text;
  // Denormal numbers have fewer significant digits.
  for (let precision = Math.abs(value) < 1.17549435e-38 ? 1 : 6; precision <= 9; precision += 1) {
    const candidate = Number(value.toPrecision(precision));
    if (Math.fround(candidate) !== value) continue;
    // toPrecision rounds a value in the middle up. ClickHouse takes the even digit.
    const exact = value.toPrecision(precision + 1);
    const [digits = '', exponent] = exact.split('e');
    if (digits.endsWith('5') && Number(exact) === value && /[02468]\.?$/.test(digits.slice(0, -1))) {
      const even = Number(digits.slice(0, -1) + (exponent === undefined ? '' : `e${exponent}`));
      if (Math.fround(even) === value) return String(even);
    }
    return String(candidate);
  }
  return formatFloatText(value, 32);
}

const float32View = new DataView(new ArrayBuffer(4));

export class FloatText extends TypeText {
  constructor(settings: TextOutputSettings, private readonly width: 32 | 64) {
    super(settings);
  }

  private format(value: number, decimalPoint = this.settings.alwaysDecimalPoint): string {
    if (Number.isNaN(value)) return 'nan';
    if (value === Infinity) return 'inf';
    if (value === -Infinity) return '-inf';
    if (Object.is(value, -0)) return decimalPoint ? '-0.' : '-0';
    let text = this.shortest(value);
    if (this.settings.floatPrecision > 0) text = this.rounded(value, text, this.settings.floatPrecision);
    return decimalPoint && /^-?\d+$/.test(text) ? text + '.' : text;
  }

  private shortest(value: number): string {
    let text: string;
    if (this.width === 64) text = String(value);
    else {
      value = Math.fround(value);
      float32View.setFloat32(0, value);
      // The rounding interval of a power of two is not symmetric; the exact search handles it.
      text = (float32View.getUint32(0) & 0x7fffff) === 0 && value !== 0 ? formatFloatText(value, 32) : float32Text(value);
    }
    return text.includes('e+') ? text.replace('e+', 'e') : text;
  }

  /** output_format_float_precision: at most that many decimals, but never a zero for a tiny value. */
  private rounded(value: number, shortest: string, precision: number): string {
    const magnitude = Math.abs(value);
    if (magnitude >= 1e60) return shortest;
    if (magnitude >= 1e21) return BigInt(value).toString();
    const tiny = shortest.includes('e');
    if (!tiny && shortest.length - (shortest.indexOf('.') + 1 || shortest.length) <= precision) return shortest;
    const text = value.toFixed(Math.min(100, precision)).replace(/\.?0+$/, '');
    return tiny && /^-?0?$/.test(text) ? shortest : text;
  }

  text(sink: ByteSink, value: unknown): void {
    sink.ascii(typeof value === 'number' ? this.format(value) : String(value));
  }

  override hive(sink: ByteSink, value: unknown): void {
    if (typeof value !== 'number') this.text(sink, value);
    else if (Number.isFinite(value)) sink.ascii(Object.is(value, -0) ? '-0' : this.shortest(value));
    else sink.ascii(Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity');
  }

  override json(sink: ByteSink, value: unknown): void {
    const { quoteFloats, quoteDenormals } = this.settings;
    const finite = typeof value !== 'number' || Number.isFinite(value);
    if (!finite && !quoteDenormals) {
      sink.ascii(quoteFloats && this.width === 64 ? '"null"' : 'null');
      return;
    }
    const quote = !finite || quoteFloats && this.width === 64;
    if (quote) sink.byte(34);
    if (typeof value === 'number') sink.ascii(this.format(value, false));
    else this.text(sink, value);
    if (quote) sink.byte(34);
  }
}

export class DecimalText extends TypeText {
  constructor(settings: TextOutputSettings, private readonly scale: number) {
    super(settings);
  }

  text(sink: ByteSink, value: unknown): void {
    this.write(sink, value, this.settings.alwaysDecimalPoint);
  }

  override json(sink: ByteSink, value: unknown): void {
    if (this.settings.quoteDecimals) sink.byte(34);
    this.write(sink, value, false);
    if (this.settings.quoteDecimals) sink.byte(34);
  }

  private write(sink: ByteSink, value: unknown, decimalPoint: boolean): void {
    if (typeof value !== 'bigint') {
      sink.utf8(String(value));
      return;
    }
    const text = this.settings.decimalTrailingZeros ? formatDecimalValue(value, this.scale) : formatDecimalText(value, this.scale);
    sink.ascii(text);
    if (decimalPoint && !text.includes('.')) sink.byte(46);
  }
}

export class BoolText extends TypeText {
  private readonly trueBytes: Buffer;
  private readonly falseBytes: Buffer;

  constructor(settings: TextOutputSettings) {
    super(settings);
    this.trueBytes = Buffer.from(settings.trueText);
    this.falseBytes = Buffer.from(settings.falseText);
  }

  text(sink: ByteSink, value: unknown): void {
    sink.bytes(value === false || value === 0 || value === 0n ? this.falseBytes : this.trueBytes);
  }

  private simple(sink: ByteSink, value: unknown): void {
    sink.ascii(value === false || value === 0 || value === 0n ? 'false' : 'true');
  }

  override quoted(sink: ByteSink, value: unknown): void {
    this.simple(sink, value);
  }

  override json(sink: ByteSink, value: unknown): void {
    this.simple(sink, value);
  }

  override xml(sink: ByteSink, value: unknown): void {
    this.simple(sink, value);
  }
}

/** String, FixedString and the binary states of AggregateFunction. */
export class StringText extends TypeText {
  constructor(settings: TextOutputSettings, private readonly trimZeros = false) {
    super(settings);
  }

  protected value(value: unknown): string | Uint8Array {
    if (this.trimZeros && value instanceof Uint8Array) {
      let end = value.length;
      while (end > 0 && value[end - 1] === 0) end -= 1;
      return value.subarray(0, end);
    }
    return typeof value === 'string' || value instanceof Uint8Array ? value : String(value);
  }

  text(sink: ByteSink, value: unknown): void {
    sink.raw(this.value(value));
  }

  override escaped(sink: ByteSink, value: unknown): void {
    sink.escaped(this.value(value), TSV_ESCAPES);
  }

  override quoted(sink: ByteSink, value: unknown): void {
    sink.quoted(this.value(value), this.settings.quoteWithQuote);
  }

  override csv(sink: ByteSink, value: unknown): void {
    sink.doubled(this.value(value));
  }

  override json(sink: ByteSink, value: unknown): void {
    let text = this.value(value);
    if (this.settings.validateUtf8 && typeof text !== 'string') text = sanitizeUtf8(text);
    sink.jsonString(text, this.settings.escapeSlashes);
  }

  override xml(sink: ByteSink, value: unknown): void {
    const text = this.value(value);
    xmlText(sink, typeof text === 'string' ? text : sanitizeUtf8(text));
  }

  override markdown(sink: ByteSink, value: unknown): void {
    if (!this.settings.markdownEscape) {
      this.escaped(sink, value);
      return;
    }
    const text = this.value(value);
    const bytes = typeof text === 'string' ? Buffer.from(text) : text;
    sink.reserve(bytes.length * 2);
    for (const byte of bytes) {
      if (MARKDOWN_SPECIAL.has(byte)) sink.byte(92);
      sink.byte(byte);
    }
  }
}

const MARKDOWN_SPECIAL = new Set(Buffer.from('!#$%&"\'()*+,-./:;<=>?@[\\]^_`{|}~'));

/** Dates, times, UUID, IP addresses and Enum labels: short texts that are quoted in the quoted formats. */
abstract class QuotedText extends TypeText {
  protected abstract format(value: unknown): string;

  text(sink: ByteSink, value: unknown): void {
    sink.utf8(typeof value === 'string' ? value : this.format(value));
  }

  override quoted(sink: ByteSink, value: unknown): void {
    sink.byte(39);
    this.text(sink, value);
    sink.byte(39);
  }

  override csv(sink: ByteSink, value: unknown): void {
    sink.byte(34);
    this.text(sink, value);
    sink.byte(34);
  }

  override json(sink: ByteSink, value: unknown): void {
    sink.byte(34);
    this.text(sink, value);
    sink.byte(34);
  }
}

/** The units of 100 nanoseconds in an interval. */
const KUSTO_TICKS: Readonly<Record<string, bigint>> = {
  Microsecond: 10n, Millisecond: 10_000n, Second: 10_000_000n, Minute: 600_000_000n, Hour: 36_000_000_000n, Day: 864_000_000_000n,
  Week: 6_048_000_000_000n,
};

/** Intervals as Kusto writes them: `days.hours:minutes:seconds.fraction`. */
export class KustoIntervalText extends QuotedText {
  constructor(settings: TextOutputSettings, private readonly unit: string) {
    super(settings);
  }

  private ticks(value: bigint): bigint {
    if (this.unit !== 'Nanosecond') {
      return value * (KUSTO_TICKS[this.unit] ??
        refuse('Cannot format a calendar interval in Kusto timespan format.'));
    }
    if (value % 100n !== 0n) refuse('Cannot format an IntervalNanosecond that is not a multiple of 100 in Kusto timespan format.');
    return value / 100n;
  }

  protected format(value: unknown): string {
    const ticks = this.ticks(BigInt(value as bigint | number));
    const absolute = ticks < 0n ? -ticks : ticks;
    const fraction = absolute % 10_000_000n;
    const seconds = Number(absolute / 10_000_000n % 86_400n);
    const days = absolute / 864_000_000_000n;
    return (ticks < 0n ? '-' : '') + (days === 0n ? '' : days + '.') +
      [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(pad2).join(':') +
      (fraction === 0n ? '' : '.' + fraction.toString().padStart(7, '0'));
  }
}

function refuse(message: string): never {
  throw new ClickHouseError('BAD_ARGUMENTS', message);
}

function pad2(value: number): string {
  return value < 10 ? '0' + value : String(value);
}

const DATE_CACHE = new Map<number, string>();

export function dayNumberText(day: number): string {
  let text = DATE_CACHE.get(day);
  if (text === undefined) {
    const date = new Date(day * 86_400_000);
    text = String(date.getUTCFullYear()).padStart(4, '0') + '-' + pad2(date.getUTCMonth() + 1) + '-' + pad2(date.getUTCDate());
    if (DATE_CACHE.size >= 100_000) DATE_CACHE.clear();
    DATE_CACHE.set(day, text);
  }
  return text;
}

export class DateText extends QuotedText {
  protected format(value: unknown): string {
    return dayNumberText(Number(value));
  }
}

/** 0000-01-01 00:00:00. */
const MIN_CALENDAR_SECONDS = -62_167_219_200;
const MAX_CALENDAR_SECONDS = Date.UTC(9999, 11, 31, 23, 59, 59) / 1000;

export class DateTimeFormatter {
  private quarter = Number.NaN;
  private offset = 0;

  constructor(private readonly zone: string | undefined) {}

  format(seconds: number, separator = ' '): string {
    const quarter = Math.floor(seconds / 900);
    if (quarter !== this.quarter) {
      const zone = this.zone ?? effectiveTimeZone();
      this.offset = zone === undefined ? 0 : clickHouseTimeZoneOffsetAt(seconds, zone);
      this.quarter = quarter;
    }
    const local = seconds + this.offset;
    if (local < MIN_CALENDAR_SECONDS) return `0000-01-01${separator}00:00:00`;
    if (local > MAX_CALENDAR_SECONDS) return `9999-12-31${separator}23:59:59`;
    const day = Math.floor(local / 86_400);
    const second = local - day * 86_400;
    const hour = Math.floor(second / 3600);
    const minute = Math.floor((second - hour * 3600) / 60);
    return dayNumberText(day) + separator + pad2(hour) + ':' + pad2(minute) + ':' + pad2(second - hour * 3600 - minute * 60);
  }
}

export class DateTimeText extends QuotedText {
  private readonly formatter: DateTimeFormatter;

  constructor(settings: TextOutputSettings, zone: string | undefined) {
    super(settings);
    this.formatter = new DateTimeFormatter(settings.dateTimeFormat === 'iso' ? 'UTC' : zone);
  }

  protected format(value: unknown): string {
    const seconds = Number(value);
    if (this.settings.dateTimeFormat === 'unix_timestamp') return String(seconds);
    return this.settings.dateTimeFormat === 'iso' ? this.formatter.format(seconds, 'T') + 'Z' : this.formatter.format(seconds);
  }
}

export class DateTime64Text extends QuotedText {
  private readonly formatter: DateTimeFormatter;
  private readonly scale: bigint;

  constructor(settings: TextOutputSettings, private readonly precision: number, zone: string | undefined) {
    super(settings);
    this.formatter = new DateTimeFormatter(settings.dateTimeFormat === 'iso' ? 'UTC' : zone);
    this.scale = 10n ** BigInt(precision);
  }

  protected format(value: unknown): string {
    const ticks = BigInt(value as bigint | number);
    const { dateTimeFormat, cutDateTime64 } = this.settings;
    if (dateTimeFormat === 'unix_timestamp') {
      const negative = ticks < 0n;
      const absolute = negative ? -ticks : ticks;
      const whole = absolute / this.scale;
      return (negative ? '-' : '') + whole + (this.precision === 0 ? '' :
        '.' + (absolute - whole * this.scale).toString().padStart(this.precision, '0'));
    }
    let seconds = ticks / this.scale;
    let rest = ticks - seconds * this.scale;
    if (rest < 0n) {
      seconds -= 1n;
      rest += this.scale;
    }
    let fraction = this.precision === 0 ? '' : rest.toString().padStart(this.precision, '0');
    if (cutDateTime64) {
      const digits = fraction.replace(/0+$/, '').length;
      fraction = fraction.padEnd(9, '0').slice(0, Math.ceil(digits / 3) * 3);
    }
    const text = this.formatter.format(Number(seconds), dateTimeFormat === 'iso' ? 'T' : ' ');
    return text + (fraction === '' ? '' : '.' + fraction) + (dateTimeFormat === 'iso' ? 'Z' : '');
  }
}

export class TimeText extends QuotedText {
  constructor(settings: TextOutputSettings, private readonly precision: number) {
    super(settings);
  }

  protected format(value: unknown): string {
    return formatTimeValue(value as number | bigint, this.precision);
  }
}

export class AddressText extends QuotedText {
  constructor(settings: TextOutputSettings, private readonly type: AddressDataType) {
    super(settings);
  }

  protected format(value: unknown): string {
    return formatAddressValue(this.type, value);
  }
}

export class EnumText extends TypeText {
  private readonly labels: ReadonlyMap<number, string>;

  constructor(settings: TextOutputSettings, type: string) {
    super(settings);
    this.labels = enumTypeInfo(type)?.byValue ?? new Map<number, string>();
  }

  private label(value: unknown): string {
    if (typeof value === 'string') return value;
    const label = this.labels.get(Number(value));
    if (label === undefined) throw new Error(`Unexpected value ${String(value)} in enum`);
    return label;
  }

  text(sink: ByteSink, value: unknown): void {
    sink.utf8(this.label(value));
  }

  override escaped(sink: ByteSink, value: unknown): void {
    sink.escaped(this.label(value), TSV_ESCAPES);
  }

  override quoted(sink: ByteSink, value: unknown): void {
    sink.quoted(this.label(value), this.settings.quoteWithQuote);
  }

  override csv(sink: ByteSink, value: unknown): void {
    sink.doubled(this.label(value));
  }

  override json(sink: ByteSink, value: unknown): void {
    sink.jsonString(this.label(value), this.settings.escapeSlashes);
  }

  override xml(sink: ByteSink, value: unknown): void {
    xmlText(sink, this.label(value));
  }
}

export class NullableText extends TypeText {
  constructor(settings: TextOutputSettings, private readonly inner: TypeText) {
    super(settings);
  }

  override get nested(): boolean {
    return this.inner.nested;
  }

  text(sink: ByteSink, value: unknown): void {
    if (value === null || value === undefined) sink.utf8(this.settings.unicodeNull ? NULL_TEXT : 'NULL');
    else this.inner.text(sink, value);
  }

  override raw(sink: ByteSink, value: unknown): void {
    if (value === null || value === undefined) sink.utf8(this.settings.tsvNull);
    else this.inner.raw(sink, value);
  }

  override pretty(sink: ByteSink, value: unknown, indent: number): void {
    if (value === null || value === undefined) this.text(sink, value);
    else this.inner.pretty(sink, value, indent);
  }

  override cell(sink: ByteSink, value: unknown): void {
    if (value === null || value === undefined) this.text(sink, value);
    else this.inner.cell(sink, value);
  }

  override quotedCell(sink: ByteSink, value: unknown): void {
    if (value === null || value === undefined) sink.ascii('NULL');
    else this.inner.quotedCell(sink, value);
  }

  override escaped(sink: ByteSink, value: unknown): void {
    if (value === null || value === undefined) sink.utf8(this.settings.tsvNull);
    else this.inner.escaped(sink, value);
  }

  override quoted(sink: ByteSink, value: unknown): void {
    if (value === null || value === undefined) sink.ascii('NULL');
    else this.inner.quoted(sink, value);
  }

  override csv(sink: ByteSink, value: unknown): void {
    if (value === null || value === undefined) sink.utf8(this.settings.csvNull);
    else this.inner.csv(sink, value);
  }

  override json(sink: ByteSink, value: unknown): void {
    if (value === null || value === undefined) sink.ascii('null');
    else this.inner.json(sink, value);
  }

  override jsonPretty(sink: ByteSink, value: unknown, indent: number): void {
    if (value === null || value === undefined) sink.ascii('null');
    else this.inner.jsonPretty(sink, value, indent);
  }

  override xml(sink: ByteSink, value: unknown): void {
    if (value === null || value === undefined) sink.ascii('\\N');
    else this.inner.xml(sink, value);
  }

  override markdown(sink: ByteSink, value: unknown): void {
    if (value === null || value === undefined) sink.utf8(this.settings.tsvNull);
    else this.inner.markdown(sink, value);
  }

  override hive(sink: ByteSink, value: unknown, level: number): void {
    if (value === null || value === undefined) sink.ascii('\\N');
    else this.inner.hive(sink, value, level);
  }
}
