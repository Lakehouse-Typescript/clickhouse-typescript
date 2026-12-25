import { ByteSink } from '../protocol/formats/sink.js';
import { FormatSettings } from '../protocol/formats/settings.js';
import { typeText } from '../protocol/formats/text-output.js';
import { textOutputSettings, type TextOutputSettings } from '../protocol/formats/text-settings.js';
import {
  baseDataType, type DataType, isArrayDataType, isDynamicValue, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  lowCardinalityElementDataType,
} from '../storage/types.js';

/** The settings that change the text of a value also outside of the output formats. */
const STYLE_SETTINGS = [
  'date_time_output_format', 'date_time_64_output_format_cut_trailing_zeros_align_to_groups_of_thousands', 'interval_output_format',
  'output_format_always_write_decimal_point_in_float_and_decimal', 'output_format_float_precision', 'bool_true_representation',
  'bool_false_representation',
];

type Settings = ReadonlyMap<string, unknown>;

interface TextStyle {
  /** For the values within arrays, tuples and maps, and for JSON. */
  readonly nested: TextOutputSettings;
  /** For a value of its own, where only a few of the settings count. */
  readonly plain: TextOutputSettings;
}

const styles = new WeakMap<Settings, TextStyle | null>();

function styleOf(settings: Settings | undefined): TextStyle | null {
  if (settings === undefined || settings.size === 0) return null;
  let style = styles.get(settings);
  if (style === undefined) {
    const source = new FormatSettings(settings);
    style = STYLE_SETTINGS.some((name) => settings.has(name)) ? {
      nested: textOutputSettings(source),
      plain: textOutputSettings(source, {
        dateTimeFormat: 'simple', alwaysDecimalPoint: false, floatPrecision: 0, kustoIntervals: false,
      }),
    } : null;
    styles.set(settings, style);
  }
  return style;
}

function innerType(type: DataType): DataType {
  if (isLowCardinalityDataType(type)) return innerType(lowCardinalityElementDataType(type));
  return isNullableDataType(type) ? innerType(type.slice('Nullable('.length, -1) as DataType) : type;
}

/** The text that a value has as a String, if a setting asks for another one than usual. */
export function styledText(value: unknown, type: DataType | undefined, settings: Settings | undefined): Buffer | undefined {
  const style = styleOf(settings);
  if (style === null || type === undefined || value === null || value === undefined) return undefined;
  if (isDynamicValue(value)) return styledText(value.value, value.type as DataType, settings);
  const inner = innerType(type);
  const isNested = isArrayDataType(inner) || isTupleDataType(inner) || isMapDataType(inner);
  if (!isNested && !['Bool', 'DateTime64'].includes(baseDataType(inner)) && !inner.startsWith('Time64(')) return undefined;
  const sink = new ByteSink();
  typeText(inner, isNested ? style.nested : style.plain).text(sink, value);
  return sink.finish();
}

/** The JSON text of a value for toJSONString, if a setting asks for another one than usual. */
export function styledJson(value: unknown, type: DataType | undefined, settings: Settings | undefined): Buffer | undefined {
  const style = styleOf(settings);
  if (style === null || type === undefined) return undefined;
  const sink = new ByteSink();
  typeText(type, style.nested).json(sink, value);
  return sink.finish();
}
