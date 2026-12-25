import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import type { FormatSettings } from './settings.js';
import { ByteSink } from './sink.js';
import type { FormatTable } from './table.js';
import { typeText } from './text-output.js';
import { textOutputSettings } from './text-settings.js';

interface MetricValue {
  readonly labels: Map<string, string>;
  readonly value: string;
  readonly timestamp: string;
}

interface Metric {
  readonly name: string;
  help: string;
  type: string;
  values: MetricValue[];
}

function isNumberType(type: string): boolean {
  return /^(?:U?Int\d+|Float\d+|BFloat16|Bool)$/.test(type) || decimalTypeInfo(type) !== undefined;
}

function bucketOrder(text: string): number {
  if (text === '+Inf' || text === 'inf') return Infinity;
  if (text.toLowerCase() === 'nan') return Number.MAX_VALUE;
  const value = Number(text);
  return text.trim() === '' || Number.isNaN(value) ? 0 : value;
}

/** Sorts the buckets, moves `sum` and `count` to the end and completes a histogram with its `+Inf` bucket or count. */
function arrangeValues(metric: Metric): void {
  const bucket = metric.type === 'histogram' ? 'le' : metric.type === 'summary' ? 'quantile' : undefined;
  if (bucket === undefined) return;
  const rank = ({ labels }: MetricValue): number => labels.has('count') ? 3 : labels.has('sum') ? 2 : labels.has(bucket) ? 0 : 1;
  const sorted = metric.values.map((item) => ({ item, rank: rank(item), order: bucketOrder(item.labels.get(bucket) ?? '') }));
  sorted.sort((left, right) => left.rank - right.rank || (left.rank === 0 ? left.order - right.order : 0));
  metric.values = sorted.map(({ item }) => item);
  if (bucket !== 'le') return;
  const infinite = metric.values.find(({ labels }) => labels.get('le') === '+Inf');
  const count = metric.values.findLast(({ labels }) => labels.has('count'));
  if (infinite === undefined && count !== undefined) metric.values.push({ ...count, labels: new Map([['le', '+Inf']]) });
  if (infinite !== undefined && count === undefined) metric.values.push({ ...infinite, labels: new Map([['count', '']]) });
}

function writeMetric(sink: ByteSink, metric: Metric): void {
  arrangeValues(metric);
  if (metric.help !== '') sink.utf8(`# HELP ${metric.name} ${metric.help.replaceAll('\n', ' ')}\n`);
  if (metric.type !== '') sink.utf8(`# TYPE ${metric.name} ${metric.type}\n`);
  const compound = metric.type === 'histogram' || metric.type === 'summary';
  for (const { labels, value, timestamp } of metric.values) {
    sink.utf8(metric.name);
    if (compound && labels.has('sum')) {
      sink.ascii('_sum');
      labels.delete('sum');
    } else if (compound && labels.has('count')) {
      sink.ascii('_count');
      labels.delete('count');
    } else if (metric.type === 'histogram' && labels.has('le')) sink.ascii('_bucket');
    if (labels.size > 0) {
      sink.byte(123);
      [...labels].sort(([left], [right]) => left < right ? -1 : 1).forEach(([name, text], index) => {
        if (index > 0) sink.byte(44);
        sink.utf8(`${name}="${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`);
      });
      sink.byte(125);
    }
    sink.ascii(` ${value}${timestamp === '' ? '' : ` ${timestamp}`}\n`);
  }
  sink.byte(10);
}

export function writePrometheus(sink: ByteSink, table: FormatTable, source: FormatSettings): void {
  const settings = textOutputSettings(source);
  const column = (name: string, required: boolean, accepts: (type: string) => boolean): number => {
    const index = table.columns.indexOf(name);
    if (index < 0) {
      if (required) throw new ClickHouseError('BAD_ARGUMENTS', `Column '${name}' is required for output format 'Prometheus'.`);
      return -1;
    }
    if (!accepts(table.types[index]!)) {
      throw new ClickHouseError('BAD_ARGUMENTS',
        `Illegal type '${table.types[index]}' of column '${name}' for output format 'Prometheus'.`);
    }
    return index;
  };
  const optional = (accepts: (type: string) => boolean) => (type: string): boolean =>
    accepts(type.startsWith('Nullable(') ? type.slice(9, -1) : type);
  const isString = (type: string): boolean => type === 'String' || type.startsWith('FixedString(');
  const name = column('name', true, isString);
  const value = column('value', true, isNumberType);
  const help = column('help', false, optional(isString));
  const type = column('type', false, optional(isString));
  const timestamp = column('timestamp', false, optional(isNumberType));
  const labels = column('labels', false, (labelType) => labelType === 'Map(String, String)');
  const text = (row: number, index: number): string => {
    if (index < 0) return '';
    const item = table.value(row, index);
    if (item === null) return '';
    const scratch = new ByteSink();
    typeText(table.types[index], settings).text(scratch, item);
    return scratch.finish().toString('utf8');
  };
  let metric: Metric | undefined;
  for (let row = 0; row < table.rowCount; row += 1) {
    const metricName = text(row, name);
    if (metric === undefined || metric.name !== metricName) {
      if (metric !== undefined) writeMetric(sink, metric);
      metric = { name: metricName, help: '', type: '', values: [] };
    }
    if (metric.help === '') metric.help = text(row, help);
    if (metric.type === '') metric.type = text(row, type);
    const number = text(row, value).replace(/^inf$/, '+Inf').replace(/^-inf$/, '-Inf').replace(/^nan$/, 'NaN');
    const entries = labels < 0 ? [] : table.value(row, labels) as readonly (readonly [unknown, unknown])[];
    metric.values.push({
      value: number, timestamp: text(row, timestamp),
      labels: new Map(entries.map(([key, item]) => [String(key),
        typeof item === 'string' ? item : Buffer.from(item as Uint8Array).toString()])),
    });
    sink.boundary();
  }
  if (metric !== undefined) writeMetric(sink, metric);
}
