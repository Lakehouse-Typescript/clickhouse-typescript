import { inferJsonDynamicValue, jsonDynamicValueForType, jsonTypedDynamicValue } from '../../sql/json-functions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { jsonDisplayKey, type JsonObject, jsonObjectPathEntries, type JsonValue } from '../../storage/json-data.js';
import {
  arrayElementDataType, type DataType, dateTime64PrecisionOf, isAggregateFunctionDataType, isArrayDataType, isDataType,
  isDynamicValue, isJsonDataType, isLowCardinalityDataType, isMapDataType, isTupleDataType, isVariantDataType,
  jsonPathDataType, lowCardinalityElementDataType, mapKeyValueDataTypes, timeZoneOf, tupleFields,
} from '../../storage/types.js';
import { ArrayText, MapText, TupleText } from './composite-text.js';
import { storedType } from './format-types.js';
import {
  AddressText, BoolText, DateText, DateTime64Text, DateTimeText, DecimalText, EnumText, FloatText, KustoIntervalText, NullableText,
  NumberText, StringText, TimeText, TypeText, xmlText,
} from './scalar-text.js';
import { type ByteSink, sanitizeUtf8, TSV_ESCAPES } from './sink.js';
import type { TextOutputSettings } from './text-settings.js';

/** Dynamic and Variant values carry their own type. */
class DynamicText extends TypeText {
  private readonly missing: NullableText;

  constructor(settings: TextOutputSettings) {
    super(settings);
    this.missing = new NullableText(settings, new StringText(settings));
  }

  private delegate(value: unknown): readonly [TypeText, unknown] {
    if (value === null || value === undefined) return [this.missing, null];
    if (!isDynamicValue(value)) return [typeText(undefined, this.settings, value), value];
    if (value.value === null || value.type === 'Nothing') return [this.missing, null];
    return [typeText(value.type, this.settings), value.value];
  }

  text(sink: ByteSink, value: unknown): void {
    const [type, item] = this.delegate(value);
    type.text(sink, item);
  }

  override escaped(sink: ByteSink, value: unknown): void {
    const [type, item] = this.delegate(value);
    type.escaped(sink, item);
  }

  override quoted(sink: ByteSink, value: unknown): void {
    const [type, item] = this.delegate(value);
    type.quoted(sink, item);
  }

  override csv(sink: ByteSink, value: unknown): void {
    const [type, item] = this.delegate(value);
    type.csv(sink, item);
  }

  override json(sink: ByteSink, value: unknown): void {
    const [type, item] = this.delegate(value);
    type.json(sink, item);
  }

  override jsonPretty(sink: ByteSink, value: unknown, indent: number): void {
    const [type, item] = this.delegate(value);
    type.jsonPretty(sink, item, indent);
  }

  override raw(sink: ByteSink, value: unknown): void {
    const [type, item] = this.delegate(value);
    type.raw(sink, item);
  }

  override xml(sink: ByteSink, value: unknown): void {
    const [type, item] = this.delegate(value);
    type.xml(sink, item);
  }

  override markdown(sink: ByteSink, value: unknown): void {
    const [type, item] = this.delegate(value);
    type.markdown(sink, item);
  }

  override hive(sink: ByteSink, value: unknown, level: number): void {
    const [type, item] = this.delegate(value);
    type.hive(sink, item, level);
  }
}

/** The JSON data type: paths in sorted order, each value with its own type. */
class JsonText extends TypeText {
  private readonly inference;

  constructor(settings: TextOutputSettings, private readonly type: string) {
    super(settings);
    const { source } = settings;
    this.inference = {
      dates: source.flag('input_format_try_infer_dates', true),
      datetimes: source.flag('input_format_try_infer_datetimes', true),
      onlyDatetime64: source.flag('input_format_try_infer_datetimes_only_datetime64'),
      numbersFromStrings: source.flag('input_format_json_try_infer_numbers_from_strings'),
      variants: [],
    };
  }

  override get nested(): boolean {
    return true;
  }

  text(sink: ByteSink, value: unknown): void {
    this.write(sink, value, undefined, false);
  }

  override escaped(sink: ByteSink, value: unknown): void {
    sink.escaped(sink.capture(() => this.text(sink, value)), TSV_ESCAPES);
  }

  override quoted(sink: ByteSink, value: unknown): void {
    sink.quoted(sink.capture(() => this.text(sink, value)), this.settings.quoteWithQuote);
  }

  override csv(sink: ByteSink, value: unknown): void {
    sink.doubled(sink.capture(() => this.text(sink, value)));
  }

  override json(sink: ByteSink, value: unknown): void {
    this.write(sink, value, undefined, true);
  }

  override jsonPretty(sink: ByteSink, value: unknown, indent: number): void {
    this.write(sink, value, indent, true);
  }

  override pretty(sink: ByteSink, value: unknown, indent: number): void {
    this.write(sink, value, indent, false);
  }

  override xml(sink: ByteSink, value: unknown): void {
    xmlText(sink, sanitizeUtf8(sink.capture(() => this.text(sink, value))));
  }

  private write(sink: ByteSink, value: unknown, indent: number | undefined, _json: boolean): void {
    if (typeof value === 'string') sink.utf8(value);
    else this.object(sink, value as JsonObject, '', indent);
  }

  private newline(sink: ByteSink, indent: number): void {
    sink.byte(10);
    for (let index = 0; index < indent; index += 1) sink.ascii(this.settings.jsonIndent);
  }

  private object(sink: ByteSink, value: JsonObject, path: string, indent: number | undefined): void {
    const full = (child: string): string => path === '' ? child : path + '.' + child;
    const typed = (child: string): boolean => jsonPathDataType(this.type, full(child)) !== undefined;
    const { skipNullTypedPaths, escapeDots, escapeSlashes } = this.settings;
    const entries = jsonObjectPathEntries(value, typed)
      .filter((entry) => !(skipNullTypedPaths && entry.value === null && typed(entry.path)));
    const open: string[] = [];
    const counts = [0];
    const start = (key: string): void => {
      if (counts[open.length]! > 0) sink.byte(44);
      counts[open.length]! += 1;
      if (indent !== undefined) this.newline(sink, indent + open.length + 1);
      sink.jsonString(jsonDisplayKey(key, escapeDots), escapeSlashes);
      sink.byte(58);
      if (indent !== undefined) sink.byte(32);
    };
    const close = (): void => {
      open.pop();
      counts.pop();
      if (indent !== undefined) this.newline(sink, indent + open.length + 1);
      sink.byte(125);
    };
    sink.byte(123);
    for (const entry of entries) {
      const parents = entry.segments.slice(0, -1);
      let common = 0;
      while (common < open.length && common < parents.length && open[common] === parents[common]) common += 1;
      while (open.length > common) close();
      for (const parent of parents.slice(common)) {
        start(parent);
        sink.byte(123);
        open.push(parent);
        counts.push(0);
      }
      start(entry.segments.at(-1)!);
      const depth = indent === undefined ? undefined : indent + open.length + 1;
      const childPath = full(entry.path);
      const hint = jsonPathDataType(this.type, childPath);
      if (hint === undefined) this.value(sink, entry.value, childPath, entry.isFloat, entry.type, depth);
      else if (hint === 'Dynamic') this.nestedValue(sink, jsonTypedDynamicValue(entry.value, entry.isFloat, entry.type), hint, depth);
      else this.nestedValue(sink, entry.value, hint, depth);
    }
    while (open.length > 0) close();
    if (indent !== undefined) {
      if (counts[0] === 0) sink.byte(10);
      this.newline(sink, indent);
    }
    sink.byte(125);
  }

  private nestedValue(sink: ByteSink, value: unknown, type: string, indent: number | undefined): void {
    if (value === null || value === undefined) sink.ascii('null');
    else if (indent === undefined) typeText(type, this.settings).json(sink, value);
    else typeText(type, this.settings).jsonPretty(sink, value, indent);
  }

  private value(
    sink: ByteSink, value: JsonValue, path: string, isFloat: boolean, type: string | undefined, indent: number | undefined,
  ): void {
    if (value === null || value === undefined) {
      sink.ascii('null');
      return;
    }
    if (type === undefined && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array)) {
      this.object(sink, value as JsonObject, path, indent);
      return;
    }
    const { inference } = this;
    const dynamic = type !== undefined ? jsonDynamicValueForType(value, type, isFloat)
      : inferJsonDynamicValue(value, Array.isArray(value) ? false : isFloat, { ...inference,
        numbersFromStrings: inference.numbersFromStrings && (Array.isArray(value) || inference.dates || inference.datetimes) });
    if (isDynamicValue(dynamic)) this.nestedValue(sink, dynamic.value, dynamic.type, indent);
    else sink.ascii('null');
  }
}

/** Result columns without a declared type (SHOW and other commands): the JavaScript value decides. */
class UntypedText extends DynamicText {}

const compiled = new WeakMap<TextOutputSettings, Map<string, TypeText>>();

/** Returns the text writer of a type; writers are cached per settings object. */
export function typeText(type: string | undefined, settings: TextOutputSettings, sample?: unknown): TypeText {
  let cache = compiled.get(settings);
  if (cache === undefined) {
    cache = new Map();
    compiled.set(settings, cache);
  }
  const key = type ?? 'untyped ' + (Array.isArray(sample) ? 'array' : typeof sample);
  let result = cache.get(key);
  if (result === undefined) {
    result = type === undefined ? untypedText(settings, sample) : createTypeText(type, settings);
    cache.set(key, result);
  }
  return result;
}

function untypedText(settings: TextOutputSettings, sample: unknown): TypeText {
  if (sample === undefined) return new UntypedText(settings);
  if (typeof sample === 'number') return new NullableText(settings, new FloatText(settings, 64));
  if (typeof sample === 'bigint') return new NullableText(settings, new NumberText(settings, settings.quoteIntegers));
  if (typeof sample === 'boolean') return new NullableText(settings, new BoolText(settings));
  if (Array.isArray(sample)) return new NullableText(settings, new ArrayText(settings, new UntypedText(settings)));
  if (sample !== null && typeof sample === 'object' && !(sample instanceof Uint8Array)) return new JsonText(settings, 'JSON');
  return new NullableText(settings, new StringText(settings));
}

function createTypeText(type: string, settings: TextOutputSettings): TypeText {
  const stored = storedType(type);
  if (stored !== type) return typeText(stored, settings);
  if (type.startsWith('Nullable(') && type.endsWith(')')) {
    return new NullableText(settings, typeText(type.slice(9, -1), settings));
  }
  if (isArrayDataType(type)) return new ArrayText(settings, typeText(arrayElementDataType(type), settings));
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    return new TupleText(settings, fields.map((field) => typeText(field.type, settings)),
      fields[0]?.name === undefined ? undefined : fields.map((field) => field.name!));
  }
  if (isMapDataType(type)) {
    const [key, value] = mapKeyValueDataTypes(type);
    const plainKey = isLowCardinalityDataType(key) ? lowCardinalityElementDataType(key) : key;
    return new MapText(settings, typeText(key, settings), typeText(value, settings), plainKey === 'String');
  }
  if (type === 'Dynamic' || isVariantDataType(type) || type === 'Geometry') return new DynamicText(settings);
  if (isJsonDataType(type)) return new JsonText(settings, type);
  if (isAggregateFunctionDataType(type)) return new StringText(settings);
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return new DecimalText(settings, decimal.scale);
  if (/^U?Int\d+$/.test(type)) return new NumberText(settings, settings.quoteIntegers && Number(/\d+$/.exec(type)![0]) >= 64);
  if (type.startsWith('Interval')) {
    return settings.kustoIntervals ? new KustoIntervalText(settings, type.slice('Interval'.length)) : new NumberText(settings, settings.quoteIntegers);
  }
  if (type === 'Float64') return new FloatText(settings, 64);
  if (type === 'Float32' || type === 'BFloat16') return new FloatText(settings, 32);
  if (type === 'Bool') return new BoolText(settings);
  if (type === 'Nothing') return new NullableText(settings, new StringText(settings));
  if (type === 'Date' || type === 'Date32') return new DateText(settings);
  if (type === 'DateTime' || type.startsWith('DateTime(')) return new DateTimeText(settings, timeZoneOf(type as DataType));
  if (type.startsWith('DateTime64')) {
    return new DateTime64Text(settings, dateTime64PrecisionOf(type as DataType) ?? 3, timeZoneOf(type as DataType));
  }
  if (type === 'Time' || type.startsWith('Time64')) {
    return new TimeText(settings, type === 'Time' ? 0 : Number(/\((\d)\)/.exec(type)?.[1] ?? 3));
  }
  if (type === 'UUID' || type === 'IPv4' || type === 'IPv6') return new AddressText(settings, type);
  if (type.startsWith('Enum')) return new EnumText(settings, type);
  if (type.startsWith('FixedString(')) return new StringText(settings, settings.trimFixedString);
  if (type === 'String') return new StringText(settings);
  if (isDataType(type)) throw new Error(`No text output for type ${type}`);
  return new UntypedText(settings);
}
