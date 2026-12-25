import { TypeText } from './scalar-text.js';
import type { ByteSink } from './sink.js';
import type { TextOutputSettings } from './text-settings.js';

/** Array, Tuple and Map: the plain text is also the TabSeparated text, and CSV wraps it as one string. */
abstract class CompositeText extends TypeText {
  override get nested(): boolean {
    return true;
  }

  override csv(sink: ByteSink, value: unknown): void {
    sink.doubled(sink.capture(() => this.text(sink, value)));
  }

  override quotedCell(sink: ByteSink, value: unknown): void {
    this.cell(sink, value);
  }

  protected newline(sink: ByteSink, indent: number): void {
    sink.byte(10);
    for (let index = 0; index < indent; index += 1) sink.ascii(this.settings.jsonIndent);
  }
}

export class ArrayText extends CompositeText {
  constructor(settings: TextOutputSettings, private readonly element: TypeText) {
    super(settings);
  }

  text(sink: ByteSink, value: unknown): void {
    const items = value as readonly unknown[];
    sink.byte(91);
    for (let index = 0; index < items.length; index += 1) {
      if (index !== 0) sink.byte(44);
      this.element.quoted(sink, items[index]);
    }
    sink.byte(93);
  }

  override cell(sink: ByteSink, value: unknown): void {
    const items = value as readonly unknown[];
    sink.byte(91);
    for (let index = 0; index < items.length; index += 1) {
      if (index !== 0) sink.byte(44);
      this.element.quotedCell(sink, items[index]);
    }
    sink.byte(93);
  }

  override json(sink: ByteSink, value: unknown): void {
    const items = value as readonly unknown[];
    sink.byte(91);
    for (let index = 0; index < items.length; index += 1) {
      if (index !== 0) sink.byte(44);
      this.element.json(sink, items[index]);
    }
    sink.byte(93);
  }

  override jsonPretty(sink: ByteSink, value: unknown, indent: number): void {
    const items = value as readonly unknown[];
    const lines = this.element.nested && items.length > 0;
    sink.byte(91);
    for (let index = 0; index < items.length; index += 1) {
      if (index !== 0) sink.byte(44);
      if (lines) this.newline(sink, indent + 1);
      this.element.jsonPretty(sink, items[index], indent + 1);
    }
    if (lines) this.newline(sink, indent);
    sink.byte(93);
  }

  override xml(sink: ByteSink, value: unknown): void {
    sink.ascii('<array>');
    for (const item of value as readonly unknown[]) {
      sink.ascii('<elem>');
      this.element.xml(sink, item);
      sink.ascii('</elem>');
    }
    sink.ascii('</array>');
  }

  override hive(sink: ByteSink, value: unknown, level: number): void {
    const items = value as readonly unknown[];
    for (let index = 0; index < items.length; index += 1) {
      if (index !== 0) sink.byte(hiveDelimiter(this.settings, level));
      this.element.hive(sink, items[index], level + 1);
    }
  }
}

function hiveDelimiter(settings: TextOutputSettings, level: number): number {
  return level === 1 ? settings.hiveItems : level === 2 ? settings.hiveKeys : level + 1;
}

export class TupleText extends CompositeText {
  constructor(
    settings: TextOutputSettings, private readonly elements: readonly TypeText[],
    private readonly names: readonly string[] | undefined,
  ) {
    super(settings);
  }

  text(sink: ByteSink, value: unknown): void {
    const items = value as readonly unknown[];
    sink.byte(40);
    for (let index = 0; index < this.elements.length; index += 1) {
      if (index !== 0) sink.byte(44);
      this.elements[index]!.quoted(sink, items[index]);
    }
    sink.byte(41);
  }

  override cell(sink: ByteSink, value: unknown): void {
    const items = value as readonly unknown[];
    if (this.names === undefined || !this.settings.cellTuplesAsJson) {
      sink.byte(40);
      for (let index = 0; index < this.elements.length; index += 1) {
        if (index !== 0) sink.byte(44);
        this.elements[index]!.quotedCell(sink, items[index]);
      }
      sink.byte(41);
      return;
    }
    sink.byte(123);
    for (let index = 0; index < this.elements.length; index += 1) {
      sink.ascii(index === 0 ? '\n  ' : ',\n  ');
      sink.jsonString(this.names[index]!, this.settings.escapeSlashes);
      sink.ascii(': ');
      this.elements[index]!.jsonPretty(sink, items[index], 2);
    }
    sink.ascii('\n}');
  }

  override csv(sink: ByteSink, value: unknown): void {
    if (!this.settings.csvSeparateTuples) {
      super.csv(sink, value);
      return;
    }
    const items = value as readonly unknown[];
    for (let index = 0; index < this.elements.length; index += 1) {
      if (index !== 0) sink.utf8(this.settings.csvDelimiter);
      this.elements[index]!.csv(sink, items[index]);
    }
  }

  override json(sink: ByteSink, value: unknown): void {
    this.writeJson(sink, value as readonly unknown[], undefined);
  }

  override jsonPretty(sink: ByteSink, value: unknown, indent: number): void {
    this.writeJson(sink, value as readonly unknown[], indent);
  }

  private writeJson(sink: ByteSink, items: readonly unknown[], indent: number | undefined): void {
    const { namedTuples, skipNullFields, escapeSlashes } = this.settings;
    const names = namedTuples ? this.names : undefined;
    let first = true;
    sink.byte(names === undefined ? 91 : 123);
    for (let index = 0; index < this.elements.length; index += 1) {
      const item = items[index];
      if (names !== undefined && skipNullFields && (item === null || item === undefined)) continue;
      if (!first) sink.byte(44);
      first = false;
      if (indent !== undefined) this.newline(sink, indent + 1);
      if (names !== undefined) {
        sink.jsonString(names[index]!, escapeSlashes);
        sink.byte(58);
        if (indent !== undefined) sink.byte(32);
      }
      if (indent === undefined) this.elements[index]!.json(sink, item);
      else this.elements[index]!.jsonPretty(sink, item, indent + 1);
    }
    if (indent !== undefined) {
      if (first) sink.byte(10);
      this.newline(sink, indent);
    }
    sink.byte(names === undefined ? 93 : 125);
  }

  override xml(sink: ByteSink, value: unknown): void {
    sink.ascii('<tuple>');
    (value as readonly unknown[]).forEach((item, index) => {
      sink.ascii('<elem>');
      this.elements[index]!.xml(sink, item);
      sink.ascii('</elem>');
    });
    sink.ascii('</tuple>');
  }

  override hive(sink: ByteSink, value: unknown, level: number): void {
    (value as readonly unknown[]).forEach((item, index) => {
      if (index !== 0) sink.byte(hiveDelimiter(this.settings, level));
      this.elements[index]!.hive(sink, item, level + 1);
    });
  }
}

export class MapText extends CompositeText {
  constructor(
    settings: TextOutputSettings, private readonly key: TypeText, private readonly value: TypeText,
    private readonly stringKeys: boolean,
  ) {
    super(settings);
  }

  text(sink: ByteSink, value: unknown): void {
    const entries = value as readonly (readonly [unknown, unknown])[];
    sink.byte(123);
    for (let index = 0; index < entries.length; index += 1) {
      if (index !== 0) sink.byte(44);
      this.key.quoted(sink, entries[index]![0]);
      sink.byte(58);
      this.value.quoted(sink, entries[index]![1]);
    }
    sink.byte(125);
  }

  override cell(sink: ByteSink, value: unknown): void {
    const entries = value as readonly (readonly [unknown, unknown])[];
    sink.byte(123);
    for (let index = 0; index < entries.length; index += 1) {
      if (index !== 0) sink.byte(44);
      this.key.quotedCell(sink, entries[index]![0]);
      sink.byte(58);
      this.value.quotedCell(sink, entries[index]![1]);
    }
    sink.byte(125);
  }

  private writeKey(sink: ByteSink, key: unknown): void {
    if (this.stringKeys) this.key.json(sink, key);
    else sink.jsonString(sink.capture(() => this.key.text(sink, key)), this.settings.escapeSlashes);
  }

  override json(sink: ByteSink, value: unknown): void {
    this.writeJson(sink, value as readonly (readonly [unknown, unknown])[], undefined);
  }

  override jsonPretty(sink: ByteSink, value: unknown, indent: number): void {
    this.writeJson(sink, value as readonly (readonly [unknown, unknown])[], indent);
  }

  private writeJson(sink: ByteSink, entries: readonly (readonly [unknown, unknown])[], indent: number | undefined): void {
    if (this.settings.mapAsTuples) {
      const tuples = new ArrayText(this.settings, new TupleText(this.settings, [this.key, this.value], ['keys', 'values']));
      if (indent === undefined) tuples.json(sink, entries);
      else tuples.jsonPretty(sink, entries, indent);
      return;
    }
    sink.byte(123);
    for (let index = 0; index < entries.length; index += 1) {
      if (index !== 0) sink.byte(44);
      if (indent !== undefined) this.newline(sink, indent + 1);
      this.writeKey(sink, entries[index]![0]);
      sink.byte(58);
      if (indent === undefined) this.value.json(sink, entries[index]![1]);
      else {
        sink.byte(32);
        this.value.jsonPretty(sink, entries[index]![1], indent + 1);
      }
    }
    if (indent !== undefined && entries.length > 0) this.newline(sink, indent);
    sink.byte(125);
  }

  override xml(sink: ByteSink, value: unknown): void {
    sink.ascii('<map>');
    for (const [key, item] of value as readonly (readonly [unknown, unknown])[]) {
      sink.ascii('<elem><key>');
      this.key.xml(sink, key);
      sink.ascii('</key><value>');
      this.value.xml(sink, item);
      sink.ascii('</value></elem>');
    }
    sink.ascii('</map>');
  }

  override hive(sink: ByteSink, value: unknown, level: number): void {
    (value as readonly (readonly [unknown, unknown])[]).forEach(([key, item], index) => {
      if (index !== 0) sink.byte(hiveDelimiter(this.settings, level));
      this.key.hive(sink, key, level + 2);
      sink.byte(hiveDelimiter(this.settings, level + 1));
      this.value.hive(sink, item, level + 2);
    });
  }
}
