import { DEFAULT_INSERT_VALUE } from '../../../sql/ast.js';
import { type AddressDataType, parseIPv4Address, parseIPv6OrIPv4Address } from '../../../storage/address-types.js';
import { roundBFloat16 } from '../../../storage/bfloat16.js';
import { decimalTypeInfo } from '../../../storage/decimal.js';
import { enumTypeInfo } from '../../../storage/enums.js';
import { fixedStringLength, isFixedStringDataType } from '../../../storage/fixed-string.js';
import { blankValueForType } from '../../../storage/merge-tree.js';
import { parseTimeText, time64PrecisionOf } from '../../../storage/time-value.js';
import {
  type DataType, dateTime64PrecisionOf, DynamicValue, exactNumericLiteral, normalizeValue, timeZoneOf,
} from '../../../storage/types.js';
import { storedType, typeShape } from '../format-types.js';
import type { EscapingRule } from '../tabular-output.js';
import { ByteReader, fail, isDigit, quoteForError } from './byte-reader.js';
import { atCsvDelimiter, atCsvFieldEnd, readCsvField, takeCsvNull } from './csv-field.js';
import { DateTimeReader, readDate } from './dates.js';
import { inferJsonType, inferTextType } from './infer.js';
import type { InputSettings } from './input-settings.js';
import { readBigInteger, readDecimal, readFloat, readSmallInteger, scaledText } from './numbers.js';

const QUOTE = 39;
const JSON_QUOTE = 34;

/**
 * Reads values of one type. There is one method per escaping rule of ClickHouse:
 * `escaped` and `raw` for a TSV field, `csv` for a CSV field, `quoted` for an SQL-like literal, `json` for a JSON value and
 * `whole` for the complete remaining text.
 */
export abstract class TypeReader {
  /** Types that hold NULL themselves do not turn NULL into the default value. */
  readonly holdsNull: boolean = false;

  constructor(readonly type: string, protected readonly settings: InputSettings) {}

  abstract whole(reader: ByteReader): unknown;
  abstract quoted(reader: ByteReader): unknown;
  abstract json(reader: ByteReader): unknown;

  escaped(reader: ByteReader): unknown {
    reader.readEscaped(this.settings.tsvDelimiter, this.settings.tsvCrlf);
    return this.fromField(reader);
  }

  raw(reader: ByteReader): unknown {
    reader.readRaw(this.settings.tsvDelimiter, this.settings.tsvCrlf);
    return this.fromField(reader);
  }

  csv(reader: ByteReader): unknown {
    readCsvField(reader, this.settings);
    return this.fromField(reader);
  }

  /** Parses the last field of the reader; all of it must be used. */
  protected fromField(reader: ByteReader): unknown {
    const field = reader.fieldReader();
    const value = this.whole(field);
    if (!field.eof) field.unexpected('end of field');
    return value;
  }
}

/** Numbers and dates: they end where their text ends, and the caller checks the delimiter. */
class StreamReader extends TypeReader {
  constructor(
    type: string, settings: InputSettings, private readonly read: (reader: ByteReader) => unknown,
    private readonly quotes: boolean, private readonly readJson: (reader: ByteReader) => unknown = read,
    /** Whether a value that needs no quotes can still have them in a literal. */
    private readonly optionalQuotes = true,
  ) {
    super(type, settings);
  }

  whole(reader: ByteReader): unknown {
    return this.read(reader);
  }

  override escaped(reader: ByteReader): unknown {
    return this.read(reader);
  }

  override raw(reader: ByteReader): unknown {
    return this.read(reader);
  }

  override csv(reader: ByteReader): unknown {
    const quote = reader.requireByte();
    if (quote !== QUOTE && quote !== JSON_QUOTE) return this.read(reader);
    reader.position += 1;
    if (!this.quotes && reader.take(quote)) return 0;
    const value = this.read(reader);
    reader.expect(String.fromCharCode(quote));
    return value;
  }

  quoted(reader: ByteReader): unknown {
    if (!this.quotes && (!this.optionalQuotes || reader.peek() !== QUOTE)) return this.read(reader);
    reader.expect('\'');
    const value = this.read(reader);
    reader.expect('\'');
    return value;
  }

  json(reader: ByteReader): unknown {
    if (reader.requireByte() !== JSON_QUOTE) return this.readJson(reader);
    reader.position += 1;
    if (!this.quotes && reader.take(JSON_QUOTE)) return 0;
    const value = this.read(reader);
    reader.expect('"');
    return value;
  }
}

/** Types whose text is a complete field, such as String, DateTime and UUID. */
class FieldReader extends TypeReader {
  constructor(
    type: string, settings: InputSettings, private readonly parse: (reader: ByteReader) => unknown,
    private readonly jsonOther?: (reader: ByteReader) => unknown, private readonly quotedOther?: (reader: ByteReader) => unknown,
    private readonly anyQuote = true, private readonly trimsLast = false,
  ) {
    super(type, settings);
  }

  protected override fromField(reader: ByteReader): unknown {
    return this.parse(reader);
  }

  whole(reader: ByteReader): unknown {
    reader.setField(reader.position, reader.end);
    reader.position = reader.end;
    return this.parse(reader);
  }

  override csv(reader: ByteReader): unknown {
    readCsvField(reader, this.settings, this.anyQuote, this.trimsLast);
    return this.parse(reader);
  }

  quoted(reader: ByteReader): unknown {
    if (this.quotedOther !== undefined && reader.peek() !== QUOTE) return this.quotedOther(reader);
    reader.readQuoted();
    return this.parse(reader);
  }

  json(reader: ByteReader): unknown {
    if (reader.requireByte() !== JSON_QUOTE) {
      if (this.jsonOther !== undefined) return this.jsonOther(reader);
      reader.unexpected('"');
    }
    reader.readJsonString(this.settings.jsonThrowOnBadEscape);
    return this.parse(reader);
  }
}

const TRUE_WORDS = new Set(['true', 't', 'y', 'yes', 'on', 'enable', 'enabled', '1']);
const FALSE_WORDS = new Set(['false', 'f', 'n', 'no', 'off', 'disable', 'disabled', '0']);

/** An Enum; settings can say that the fields of TSV and CSV are numbers and not names. */
class EnumReader extends FieldReader {
  constructor(
    type: string, settings: InputSettings, code: (reader: ByteReader) => number, private readonly number: (reader: ByteReader) => number,
    jsonOther: (reader: ByteReader) => number,
  ) {
    super(type, settings, code, jsonOther);
  }

  override escaped(reader: ByteReader): unknown {
    if (!this.settings.tsvEnumAsNumber) return super.escaped(reader);
    reader.readEscaped(this.settings.tsvDelimiter, this.settings.tsvCrlf);
    return this.number(reader);
  }

  override raw(reader: ByteReader): unknown {
    if (!this.settings.tsvEnumAsNumber) return super.raw(reader);
    reader.readRaw(this.settings.tsvDelimiter, this.settings.tsvCrlf);
    return this.number(reader);
  }

  override csv(reader: ByteReader): unknown {
    if (!this.settings.csvEnumAsNumber) return super.csv(reader);
    readCsvField(reader, this.settings, true);
    return this.number(reader);
  }
}

function badBool(text: string): never {
  return fail('CANNOT_PARSE_BOOL', `Cannot parse boolean value here: ${quoteForError(text)}, should be 'true' or 'false' ` +
    'controlled by setting bool_true_representation and bool_false_representation or one of ' +
    'True/False/T/F/Y/N/Yes/No/On/Off/Enable/Disable/Enabled/Disabled/1/0');
}

class BoolReader extends TypeReader {
  protected override fromField(reader: ByteReader): boolean {
    const length = reader.stop - reader.start;
    const { trueText, falseText } = this.settings;
    if (length === trueText.length && trueText.compare(reader.field, reader.start, reader.stop) === 0) return true;
    if (length === falseText.length && falseText.compare(reader.field, reader.start, reader.stop) === 0) return false;
    const text = reader.text();
    const word = text.toLowerCase();
    return TRUE_WORDS.has(word) || (!FALSE_WORDS.has(word) && badBool(text));
  }

  whole(reader: ByteReader): boolean {
    reader.setField(reader.position, reader.end);
    reader.position = reader.end;
    return this.fromField(reader);
  }

  override csv(reader: ByteReader): boolean {
    reader.setField(reader.position, reader.position);
    while (!atCsvFieldEnd(reader, this.settings)) reader.position += 1;
    reader.setField(reader.start, reader.position);
    return this.fromField(reader);
  }

  quoted(reader: ByteReader): boolean {
    if (reader.takeText('true', true) || reader.take(49)) return true;
    if (reader.takeText('false', true) || reader.take(48)) return false;
    return fail('CANNOT_PARSE_BOOL', 'Invalid boolean value, should be true/false, TRUE/FALSE, 1/0.');
  }

  json(reader: ByteReader): boolean {
    const digits = !this.settings.exactIntegers;
    if (reader.takeText('true') || (digits && reader.take(49))) return true;
    if (reader.takeText('false') || (digits && reader.take(48))) return false;
    const first = reader.data.toString('latin1', reader.position, Math.min(reader.end, reader.position + 1));
    return fail('CANNOT_PARSE_BOOL',
      `Invalid boolean value, should be true/false, 1/0, but it starts with the '${first}' character`);
  }
}

/** `[1, 2]` and other raw JSON text that a String column takes over as it is. */
function readJsonTextValue(reader: ByteReader, settings: InputSettings): string | Uint8Array {
  const byte = reader.requireByte();
  const allowed = byte === 123 ? settings.jsonObjectsAsStrings : byte === 91 ? settings.jsonArraysAsStrings :
    byte === 45 || isDigit(byte) ? settings.jsonNumbersAsStrings :
      settings.jsonBoolsAsStrings && (reader.startsWith('true') || reader.startsWith('false'));
  if (!allowed) {
    if (byte !== 123 && byte !== 91 && byte !== 116 && byte !== 102) reader.readJsonString();
    reader.skipJson();
    fail('INCORRECT_DATA', `Cannot parse JSON String value here: ${reader.text()}`);
  }
  reader.skipJson();
  return reader.stringValue();
}

/** `ᴺᵁᴸᴸ`, the form of NULL in Pretty formats. */
const SMALL_NULL = Buffer.from('ᴺᵁᴸᴸ');

class NullableReader extends TypeReader {
  override readonly holdsNull = true;

  constructor(type: string, settings: InputSettings, private readonly inner: TypeReader) {
    super(type, settings);
  }

  whole(reader: ByteReader): unknown {
    const from = reader.position;
    if ((reader.takeText('null', true) || reader.takeBytes(SMALL_NULL)) && reader.eof) return null;
    reader.position = from;
    return this.inner.whole(reader);
  }

  override escaped(reader: ByteReader): unknown {
    return takeTsvNull(reader, this.settings) ? null : this.inner.escaped(reader);
  }

  override raw(reader: ByteReader): unknown {
    return takeTsvNull(reader, this.settings) ? null : this.inner.raw(reader);
  }

  override csv(reader: ByteReader): unknown {
    return takeCsvNull(reader, this.settings) ? null : this.inner.csv(reader);
  }

  quoted(reader: ByteReader): unknown {
    return reader.takeText('null', true) ? null : this.inner.quoted(reader);
  }

  json(reader: ByteReader): unknown {
    return takeJsonNull(reader) ? null : this.inner.json(reader);
  }
}

export function takeTsvNull(reader: ByteReader, settings: InputSettings): boolean {
  const from = reader.position;
  if (settings.tsvNull.length === 0 || !reader.takeBytes(settings.tsvNull)) return false;
  const next = reader.peek();
  if (next === -1 || next === settings.tsvDelimiter || next === 10 || (next === 13 && settings.tsvCrlf)) return true;
  reader.position = from;
  return false;
}

/** A value that starts with `n` must be `null`. */
export function takeJsonNull(reader: ByteReader): boolean {
  if (reader.peek() !== 110) return false;
  reader.expect('null');
  return true;
}

/** An element of a composite value; NULL becomes the default value of a type without NULL. */
function readElement(item: TypeReader, reader: ByteReader, settings: InputSettings, json: boolean): unknown {
  if (settings.nullAsDefault && !item.holdsNull && (json ? takeJsonNull(reader) : reader.takeText('null', true))) {
    return blankValueForType(item.type as DataType);
  }
  return json ? item.json(reader) : item.quoted(reader);
}

abstract class CompositeReader extends TypeReader {
  whole(reader: ByteReader): unknown {
    return this.quoted(reader);
  }

  override escaped(reader: ByteReader): unknown {
    return this.quoted(reader);
  }
}

class ArrayReader extends CompositeReader {
  constructor(type: string, settings: InputSettings, private readonly element: TypeReader) {
    super(type, settings);
  }

  private read(reader: ByteReader, readItem: () => unknown): unknown[] {
    if (!reader.take(91)) fail('CANNOT_READ_ARRAY_FROM_TEXT', 'Array does not start with \'[\' character');
    const result: unknown[] = [];
    reader.skipSpaces();
    while (!reader.eof && reader.peek() !== 93) {
      if (result.length > 0) {
        if (!reader.take(44)) {
          fail('CANNOT_READ_ARRAY_FROM_TEXT',
            `Cannot read array from text, expected comma or end of array, found '${String.fromCharCode(reader.peek())}'`);
        }
        reader.skipSpaces();
        if (reader.peek() === 93) break;
      }
      result.push(readItem());
      reader.skipSpaces();
    }
    reader.expect(']');
    return result;
  }

  quoted(reader: ByteReader): unknown[] {
    return this.read(reader, () => readElement(this.element, reader, this.settings, false));
  }

  json(reader: ByteReader): unknown[] {
    return this.read(reader, () => readElement(this.element, reader, this.settings, true));
  }

  override csv(reader: ByteReader): unknown {
    if (!this.settings.csvArraysAsNestedCsv) return super.csv(reader);
    readCsvField(reader, this.settings);
    const field = reader.fieldReader();
    return this.read(field, () => this.element.csv(field));
  }
}

class TupleReader extends CompositeReader {
  private readonly positions: ReadonlyMap<string, number> | undefined;

  constructor(type: string, settings: InputSettings, private readonly items: readonly TypeReader[], names: readonly (string | undefined)[]) {
    super(type, settings);
    if (names.length > 0 && names.every((name) => name !== undefined)) {
      this.positions = new Map(names.map((name, index) => [name!, index]));
    }
  }

  quoted(reader: ByteReader): unknown[] {
    reader.expect('(');
    const result = this.items.map((item, index) => {
      reader.skipSpaces();
      if (index > 0) {
        reader.expect(',');
        reader.skipSpaces();
      }
      return readElement(item, reader, this.settings, false);
    });
    reader.skipSpaces();
    if (this.items.length === 1 && reader.take(44)) reader.skipSpaces();
    reader.expect(')');
    return result;
  }

  json(reader: ByteReader): unknown[] {
    if (this.positions !== undefined && this.settings.jsonNamedTuplesAsObjects) return this.jsonObject(reader, this.positions);
    reader.expect('[');
    const result = this.items.map((item, index) => {
      reader.skipSpaces();
      if (index > 0) {
        reader.expect(',');
        reader.skipSpaces();
      }
      return readElement(item, reader, this.settings, true);
    });
    reader.skipSpaces();
    reader.expect(']');
    return result;
  }

  private jsonObject(reader: ByteReader, positions: ReadonlyMap<string, number>): unknown[] {
    reader.expect('{');
    reader.skipSpaces();
    const result: unknown[] = this.items.map(() => undefined);
    for (let count = 0; !reader.take(125); count += 1) {
      if (count > 0) {
        reader.expect(',');
        reader.skipSpaces();
      }
      reader.readJsonString();
      const name = reader.text();
      reader.skipSpaces();
      reader.expect(':');
      reader.skipSpaces();
      const position = positions.get(name);
      if (position !== undefined) result[position] = readElement(this.items[position]!, reader, this.settings, true);
      else if (this.settings.jsonIgnoreUnknownTupleKeys) reader.skipJson();
      else {
        fail('NOT_FOUND_COLUMN_IN_BLOCK', `Tuple doesn't have element with name '${name}', enable setting ` +
          'input_format_json_ignore_unknown_keys_in_named_tuple');
      }
      reader.skipSpaces();
    }
    return result.map((value, index) => {
      if (value !== undefined) return value;
      if (!this.settings.jsonDefaultsForMissingTupleElements) {
        fail('INCORRECT_DATA', 'JSON object doesn\'t contain tuple element. If you want to insert defaults in case of missing ' +
          'elements, enable setting input_format_json_defaults_for_missing_elements_in_named_tuple');
      }
      return blankValueForType(this.items[index]!.type as DataType);
    });
  }

  override csv(reader: ByteReader): unknown {
    if (!this.settings.csvTupleFromColumns || this.items.length === 0) return super.csv(reader);
    return this.items.map((item, index) => {
      if (index > 0) {
        reader.skipBlanks();
        if (!atCsvDelimiter(reader, this.settings)) reader.unexpected(this.settings.csvDelimiter.toString());
        reader.position += this.settings.csvDelimiter.length;
        reader.skipBlanks();
      }
      if (this.settings.nullAsDefault && !item.holdsNull && takeCsvNull(reader, this.settings)) {
        return blankValueForType(item.type as DataType);
      }
      return item.csv(reader);
    });
  }
}

class MapReader extends CompositeReader {
  constructor(type: string, settings: InputSettings, private readonly key: TypeReader, private readonly value: TypeReader) {
    super(type, settings);
  }

  private read(reader: ByteReader, json: boolean): unknown[] {
    reader.expect('{');
    const result: unknown[] = [];
    reader.skipSpaces();
    while (!reader.eof && reader.peek() !== 125) {
      if (result.length > 0) {
        reader.expect(',');
        reader.skipSpaces();
        if (reader.peek() === 125) break;
      }
      const key = json ? this.key.json(reader) : this.key.quoted(reader);
      reader.skipSpaces();
      reader.expect(':');
      reader.skipSpaces();
      result.push([key, readElement(this.value, reader, this.settings, json)]);
      reader.skipSpaces();
    }
    reader.expect('}');
    return result;
  }

  quoted(reader: ByteReader): unknown[] {
    return this.read(reader, false);
  }

  json(reader: ByteReader): unknown[] {
    if (!this.settings.jsonMapAsArrayOfTuples) return this.read(reader, true);
    return new ArrayReader(this.type, this.settings,
      new TupleReader(`Tuple(${this.key.type}, ${this.value.type})`, this.settings, [this.key, this.value], ['keys', 'values'])).json(reader);
  }
}

/** Moves over one SQL-like literal and leaves its raw text as the field. */
function skipLiteral(reader: ByteReader): void {
  const from = reader.position;
  let depth = 0;
  while (!reader.eof) {
    const byte = reader.peek();
    if (byte === QUOTE) {
      reader.readQuoted();
      if (depth === 0) break;
      continue;
    }
    if (byte === 91 || byte === 40 || byte === 123) depth += 1;
    else if (byte === 93 || byte === 41 || byte === 125) {
      if (depth === 0) break;
      depth -= 1;
      if (depth === 0) {
        reader.position += 1;
        break;
      }
    } else if (depth === 0 && (byte === 44 || byte === 58 || byte === 32 || (byte >= 9 && byte <= 13))) break;
    reader.position += 1;
  }
  reader.setField(from, reader.position);
}

type Rule = 'whole' | 'quoted' | 'json';
type TextSource = 'field' | 'csv' | 'csvQuoted';

/** Variant and Dynamic: the text of the value decides the type. */
abstract class AnyTypeReader extends TypeReader {
  override readonly holdsNull = true;

  protected abstract parse(field: ByteReader, rule: Rule, source?: TextSource): unknown;

  whole(reader: ByteReader): unknown {
    const from = reader.position;
    if (reader.takeBytes(this.settings.tsvNull) && reader.eof) return null;
    reader.position = from;
    reader.setField(from, reader.end);
    reader.position = reader.end;
    return this.parse(reader.fieldReader(), 'whole');
  }

  override escaped(reader: ByteReader): unknown {
    return takeTsvNull(reader, this.settings) ? null : super.escaped(reader);
  }

  override raw(reader: ByteReader): unknown {
    return takeTsvNull(reader, this.settings) ? null : super.raw(reader);
  }

  override csv(reader: ByteReader): unknown {
    if (takeCsvNull(reader, this.settings)) return null;
    const quoted = reader.peek() === JSON_QUOTE;
    readCsvField(reader, this.settings);
    return this.parse(reader.fieldReader(), 'whole', quoted ? 'csvQuoted' : 'csv');
  }

  protected override fromField(reader: ByteReader): unknown {
    return this.parse(reader.fieldReader(), 'whole');
  }

  quoted(reader: ByteReader): unknown {
    if (reader.takeText('null', true)) return null;
    skipLiteral(reader);
    return this.parse(reader.fieldReader(), 'quoted');
  }

  json(reader: ByteReader): unknown {
    if (reader.takeText('null')) return null;
    reader.skipJson();
    return this.parse(reader.fieldReader(), 'json');
  }
}

/** Types in the order in which ClickHouse tries them for a Variant. */
const SCALAR_ORDER = [
  'Enum8', 'Enum16', 'UUID', 'IPv4', 'IPv6', 'Bool', 'Int8', 'UInt8', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Int64', 'UInt64',
  'Int128', 'UInt128', 'Int256', 'UInt256', 'Int512', 'UInt512', 'Decimal32', 'Decimal64', 'Decimal128', 'Decimal256',
  'Decimal512', 'Float32', 'Float64', 'Date', 'Date32', 'DateTime', 'DateTime64', 'FixedString', 'String',
];

function variantOrder(type: string): readonly [number, number] {
  const shape = typeShape(type);
  if (shape.kind === 'nullable') return variantOrder(shape.inner);
  if (shape.kind === 'array' || shape.kind === 'tuple' || shape.kind === 'map') {
    const children = shape.kind === 'array' ? [shape.element] : shape.kind === 'map' ? [shape.key, shape.value] :
      shape.fields.map((field) => field.type);
    const orders = children.map(variantOrder);
    const rank = shape.kind === 'array' ? 40 : shape.kind === 'tuple' ? 39 : 38;
    return [1 + Math.max(0, ...orders.map(([depth]) => depth)), rank + orders.reduce((sum, [, order]) => sum + order, 0)];
  }
  const base = decimalTypeInfo(type)?.typeName ?? /^\w+/.exec(shape.kind === 'scalar' ? shape.type : type)?.[0] ?? type;
  const rank = SCALAR_ORDER.indexOf(base);
  return [0, rank < 0 ? 0 : SCALAR_ORDER.length - rank];
}

class VariantReader extends AnyTypeReader {
  private readonly members: readonly TypeReader[];

  constructor(type: string, settings: InputSettings, types: readonly string[]) {
    super(type, settings);
    const ordered = [...types].sort((left, right) => {
      const [leftDepth, leftRank] = variantOrder(left);
      const [rightDepth, rightRank] = variantOrder(right);
      return rightDepth - leftDepth || rightRank - leftRank;
    });
    this.members = ordered.map((member) => createTypeReader(member, { ...settings, exactIntegers: true }, true));
  }

  protected parse(field: ByteReader, rule: Rule): unknown {
    const from = field.position;
    for (const member of this.members) {
      field.position = from;
      try {
        const value = member[rule](field);
        if (field.eof) return new DynamicValue(member.type as DataType, value);
      } catch {
        // The next type is tried.
      }
    }
    return fail('INCORRECT_DATA', `Cannot parse ${rule === 'json' ? 'JSON' : 'text'} value of type ${this.type} here: ` +
      field.data.toString('utf8', from, field.end));
  }
}

class DynamicReader extends AnyTypeReader {
  private readonly readers = new Map<string, TypeReader>();

  protected parse(field: ByteReader, rule: Rule, source: TextSource = 'field'): unknown {
    const from = field.position;
    const text = field.data.toString('utf8', from, field.end);
    const type = (rule === 'json' ? inferJsonType(text, this.settings.source) :
      inferTextType(text, this.settings.source, rule === 'quoted' ? rule : source)) ?? 'String';
    let reader = this.readers.get(type);
    if (reader === undefined) {
      reader = createTypeReader(type, this.settings, true);
      if (this.readers.size < 1000) this.readers.set(type, reader);
    }
    const value = reader[rule](field);
    return value === null ? null : new DynamicValue(type as DataType, value);
  }
}

class JsonDocumentReader extends TypeReader {
  constructor(type: string, settings: InputSettings, private readonly native: boolean) {
    super(type, settings);
  }

  private document(reader: ByteReader): unknown {
    const text = reader.text();
    return this.native ? normalizeValue(this.type as DataType, text) : text;
  }

  json(reader: ByteReader): unknown {
    if (reader.requireByte() !== 123) {
      fail('INCORRECT_DATA', `Cannot parse JSON object here: ${reader.data.toString('utf8', reader.position, reader.end)}`);
    }
    reader.skipJson();
    return this.document(reader);
  }

  whole(reader: ByteReader): unknown {
    reader.skipSpaces();
    const from = reader.position;
    if (reader.peek() !== 123) {
      fail('INCORRECT_DATA', `Cannot parse JSON object here: ${reader.data.toString('utf8', from, reader.end)}`);
    }
    reader.skipJson();
    const value = this.document(reader);
    reader.skipSpaces();
    return value;
  }

  quoted(reader: ByteReader): unknown {
    reader.readQuoted();
    return this.fromField(reader);
  }
}

function addressParser(type: AddressDataType): (reader: ByteReader) => bigint {
  if (type === 'IPv4') {
    return (reader) => {
      const text = reader.text();
      return parseIPv4Address(text) ??
        (text === '' ? 0xffff_0000_0000n : fail('CANNOT_PARSE_IPV4', `Cannot parse IPv4 ${text}`));
    };
  }
  if (type === 'IPv6') {
    return (reader) => {
      const text = reader.text();
      return parseIPv6OrIPv4Address(text) ??
        (text === '' ? 0n : fail('CANNOT_PARSE_IPV6', `Cannot parse IPv6 ${text}`));
    };
  }
  return (reader) => {
    const text = reader.text();
    const digits = text.length === 36 && text[8] === '-' && text[13] === '-' && text[18] === '-' && text[23] === '-'
      ? text.slice(0, 8) + text.slice(9, 13) + text.slice(14, 18) + text.slice(19, 23) + text.slice(24) : text;
    if (!/^[0-9a-f]{32}$/i.test(digits)) fail('CANNOT_PARSE_UUID', `Cannot parse uuid ${text}`);
    // The stored number has the second half of the UUID first.
    return BigInt(`0x${digits.slice(16)}${digits.slice(0, 16)}`);
  };
}

function scalarReader(type: string, settings: InputSettings, native: boolean): TypeReader {
  const base = /^\w+/.exec(type)?.[0] ?? type;
  const integer = /^(U?)Int(8|16|32|64|128|256|512)$/.exec(base);
  if (integer !== null || base.startsWith('Interval')) {
    const signed = integer === null || integer[1] === '';
    const bits = integer === null ? 64 : Number(integer[2]);
    const wrapped = bits <= 32 ? (reader: ByteReader) => readSmallInteger(reader, bits as 8 | 16 | 32, signed) :
      (reader: ByteReader) => readBigInteger(reader, bits, signed);
    const read = !settings.exactIntegers ? wrapped : (reader: ByteReader): number | bigint => {
      const from = reader.position;
      const value = wrapped(reader);
      const text = reader.data.toString('latin1', from, reader.position).replace(/^\+/, '');
      if (text === '' || text === '-' || BigInt(text) !== BigInt(value))
        fail('CANNOT_PARSE_NUMBER', `Cannot parse ${type} here: ${text}`);
      return value;
    };
    return new StreamReader(type, settings, read, false, (reader) => {
      if (reader.takeText('true')) return bits <= 32 ? 1 : 1n;
      if (reader.takeText('false')) return bits <= 32 ? 0 : 0n;
      if (!isDigit(reader.requireByte()) && !isDigit(reader.peek(1))) {
        fail('CANNOT_PARSE_NUMBER', 'Cannot parse number without any digits');
      }
      const value = read(reader);
      if (reader.peek() === 45) fail('CANNOT_PARSE_NUMBER', 'Unsigned type must not contain \'-\' symbol');
      return value;
    }, !native);
  }
  if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') {
    const round = base === 'Float64' ? undefined : base === 'Float32' ? Math.fround : roundBFloat16;
    const read = (reader: ByteReader): number => round === undefined ? readFloat(reader) : round(readFloat(reader));
    return new StreamReader(type, settings, read, false, (reader) => {
      if (reader.takeText('true')) return 1;
      if (reader.takeText('false')) return 0;
      return read(reader);
    }, !native);
  }
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) {
    return new StreamReader(type, settings, (reader) => {
      const value = readDecimal(reader, decimal.precision, decimal.scale);
      return native ? value : exactNumericLiteral(scaledText(value, decimal.scale));
    }, false, undefined, !native);
  }
  if (isFixedStringDataType(type)) {
    const length = fixedStringLength(type);
    return new FieldReader(type, settings, (reader) => {
      if (reader.stop - reader.start > length) fail('TOO_LARGE_STRING_SIZE', `Too large value for FixedString(${length})`);
      const value = Buffer.alloc(length);
      reader.field.copy(value, 0, reader.start, reader.stop);
      return value;
    }, undefined, undefined, false);
  }
  const enumType = enumTypeInfo(type);
  if (enumType !== undefined) {
    const code = (reader: ByteReader): number => {
      const text = reader.text();
      const named = enumType.byName.get(text);
      if (named !== undefined) return named;
      if (/^-?\d+$/.test(text) && enumType.byValue.has(Number(text))) return Number(text);
      return fail('UNKNOWN_ELEMENT_OF_ENUM', `Unknown element ${quoteForError(text)} for enum`);
    };
    const number = (reader: ByteReader): number => {
      const text = reader.text();
      const value = /^[+-]?\d+$/.test(text) ? Number(text) : 0;
      return enumType.byValue.has(value) ? value : fail('UNKNOWN_ELEMENT_OF_ENUM', `Unexpected value ${value} in enum`);
    };
    return new EnumReader(type, settings, code, number, (reader) => {
      reader.skipJson();
      return code(reader);
    });
  }
  switch (base) {
    case 'String':
      return new FieldReader(type, settings, (reader) => reader.stringValue(), (reader) => readJsonTextValue(reader, settings), undefined, false);
    case 'Bool': return new BoolReader(type, settings);
    case 'Date':
    case 'Date32':
      return new StreamReader(type, settings, (reader) => readDate(reader, base === 'Date32'), true,
        (reader) => readSmallInteger(reader, base === 'Date32' ? 32 : 16, base === 'Date32'));
    case 'DateTime':
    case 'DateTime64': {
      const precision = base === 'DateTime64' ? dateTime64PrecisionOf(type as DataType) ?? 3 : undefined;
      const dates = new DateTimeReader(timeZoneOf(type as DataType) ?? settings.timeZone, settings.dateTimeMode, precision);
      const store = (value: number | bigint): unknown =>
        precision === undefined || native ? value : exactNumericLiteral(scaledText(BigInt(value), precision));
      const isNegativeNumber = (reader: ByteReader): boolean => {
        const isNegative = reader.requireByte() === 45;
        if (!isDigit(reader.peek(isNegative ? 1 : 0))) fail('CANNOT_PARSE_DATETIME', `Cannot parse a number for ${base} timestamp`);
        return isNegative;
      };
      const number = (reader: ByteReader): unknown => precision === undefined ? readSmallInteger(reader, 32, false) :
        store(readDecimal(reader, 19, precision));
      const jsonNumber = (reader: ByteReader): unknown => {
        isNegativeNumber(reader);
        return precision === undefined ? Math.min(Math.max(0, Number(readDecimal(reader, 19, 0))), 0xffff_ffff) : number(reader);
      };
      return new FieldReader(type, settings, (reader) => store(dates.parse(reader)), jsonNumber, (reader) => {
        const isNegative = isNegativeNumber(reader);
        const value = isNegative && precision === undefined ? Math.max(0, readSmallInteger(reader, 32, true)) : number(reader);
        // A number of seconds can have a fraction; DateTime ignores it.
        if (precision === undefined && reader.take(46)) {
          while (!reader.eof && isDigit(reader.peek())) reader.position += 1;
        }
        return value;
      });
    }
    case 'Time':
    case 'Time64': {
      const precision = base === 'Time64' ? time64PrecisionOf(type as DataType) ?? 3 : undefined;
      // A number without quotes is the stored value: Time64(3) counts milliseconds.
      const ticksOf = (reader: ByteReader): number | bigint => {
        if (!isDigit(reader.peek(reader.requireByte() === 45 ? 1 : 0))) fail('CANNOT_PARSE_NUMBER', `Cannot parse a number for ${base}`);
        return precision === undefined ? readSmallInteger(reader, 32, true) : readBigInteger(reader, 64, true);
      };
      return new FieldReader(type, settings, (reader) => {
        const text = reader.text();
        // Hours, or hours and minutes, may be missing.
        const parts = /^(-?)(?:(?:(\d{1,3}):)?(\d\d):(\d\d)|(?:(\d):)?(\d{1,2}))(\.\d*)?$/.exec(text);
        const [, sign, hours, minutes, seconds, minute, second, fraction] = parts ?? [];
        if (parts === null || minute !== undefined && second!.length === 1 || precision === undefined && fraction !== undefined) {
          if (!/^-?\d/.test(text)) fail('CANNOT_PARSE_DATETIME', `Cannot parse ${base}: the value does not begin with a digit`);
          fail('CANNOT_PARSE_INPUT_ASSERTION_FAILED', `Cannot parse ${base} value here: ${quoteForError(text)}`);
        }
        const ticks = parseTimeText(`${sign}${hours ?? '0'}:${minutes ?? `0${minute ?? 0}`}:${(seconds ?? second!).padStart(2, '0')}${fraction ?? ''}`,
          precision);
        return precision === undefined ? Number(ticks) : ticks;
      }, ticksOf, ticksOf);
    }
    case 'UUID': return new FieldReader(type, settings, addressParser(base), undefined, undefined, true, true);
    case 'IPv4':
    case 'IPv6': return new FieldReader(type, settings, addressParser(base), undefined, (reader) => reader.unexpected("'"), true, true);
    case 'Dynamic': return new DynamicReader(type, settings);
    case 'JSON': return new JsonDocumentReader(type, settings, native);
    case 'AggregateFunction':
      return new FieldReader(type, settings, (reader) => Buffer.from(reader.field.subarray(reader.start, reader.stop)));
    case 'Nothing': return new FieldReader(type, settings, () => null);
    default: return fail('NOT_IMPLEMENTED', `Reading values of type ${type} from text is not supported by this server`);
  }
}

/** `native` values keep the form of a stored column; other values are ready for an INSERT row. */
export function createTypeReader(type: string, settings: InputSettings, native = false): TypeReader {
  const shape = typeShape(type);
  switch (shape.kind) {
    case 'nullable': return new NullableReader(type, settings, createTypeReader(shape.inner, settings, native));
    case 'array': return new ArrayReader(type, settings, createTypeReader(shape.element, settings, native));
    case 'tuple':
      return new TupleReader(type, settings, shape.fields.map((field) => createTypeReader(field.type, settings, native)),
        shape.fields.map((field) => field.name));
    case 'map':
      return new MapReader(type, settings, createTypeReader(shape.key, settings, native), createTypeReader(shape.value, settings, native));
    case 'variant': return new VariantReader(type, settings, shape.types);
    case 'scalar': return scalarReader(storedType(type), settings, native);
  }
}



/** Reads one field of a row by an escaping rule; NULL and empty fields can become the default of the column. */
export function readFieldByRule(reader: ByteReader, type: TypeReader, rule: EscapingRule, settings: InputSettings): unknown {
  const nullToDefault = settings.nullAsDefault && !type.holdsNull;
  switch (rule) {
    case 'Escaped': return nullToDefault && takeTsvNull(reader, settings) ? DEFAULT_INSERT_VALUE : type.escaped(reader);
    case 'Raw': return nullToDefault && takeTsvNull(reader, settings) ? DEFAULT_INSERT_VALUE : type.raw(reader);
    case 'CSV': return nullToDefault && takeCsvNull(reader, settings) ? DEFAULT_INSERT_VALUE : type.csv(reader);
    case 'Quoted': return nullToDefault && reader.takeText('null', true) ? DEFAULT_INSERT_VALUE : type.quoted(reader);
    case 'JSON':
      if (!type.holdsNull && takeJsonNull(reader)) {
        if (nullToDefault) return DEFAULT_INSERT_VALUE;
        fail('CANNOT_INSERT_NULL_IN_ORDINARY_COLUMN', `Cannot insert NULL value into a column of type '${type.type}'`);
      }
      if (settings.jsonEmptyAsDefault && reader.startsWith('""')) {
        reader.position += 2;
        return DEFAULT_INSERT_VALUE;
      }
      return type.json(reader);
    default: return fail('BAD_ARGUMENTS', `Escaping rule ${rule} is not suitable for deserialization`);
  }
}
