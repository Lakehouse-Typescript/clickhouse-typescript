import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const source = new URL('../src/sql/system-catalog.json', import.meta.url);

// settings-catalog.mjs copies the result into dist.
if (process.argv[2] === 'generate' && process.argv[3]) {
  const read = (query) => execFileSync(process.argv[3], ['local', '--max_threads', '2', '--query', `${query} FORMAT JSONEachRow`],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim().split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
  // Tables whose content never depends on the server's data.
  const constant = ['aggregate_function_combinators', 'codecs', 'collations', 'data_skipping_index_types', 'data_type_families',
    'database_engines', 'dictionary_layouts', 'dictionary_sources', 'keywords', 'privileges', 'table_engines', 'table_functions'];
  const rows = Object.fromEntries(constant.map((table) =>
    [table, read(`SELECT * FROM system.${table}${table === 'keywords' || table === 'privileges' ? '' : ' ORDER BY name'}`)]));
  const columnsOf = (database) => read(`SELECT table, name, type, default_kind AS kind, default_expression AS expression, comment
    FROM system.columns WHERE database = '${database}' ORDER BY table, position`);
  const columns = columnsOf('system');
  const viewColumns = columnsOf('information_schema');
  const tables = read(`SELECT name, engine, comment FROM system.tables WHERE database = 'system' ORDER BY name`)
    .map((table) => ({ ...table, columns: columns.filter((column) => column.table === table.name)
      .map(({ name, type, kind, expression, comment }) => [name, type, comment, ...(kind === '' ? [] : [kind, expression])]) }));
  const views = read(`SELECT name, as_select AS query FROM system.tables WHERE database = 'information_schema' ORDER BY name`)
    .map((view) => ({ ...view, columns: viewColumns.filter((column) => column.table === view.name).map(({ name, type }) => [name, type]) }));
  const lines = (entries) => `[\n${entries.map((entry) => JSON.stringify(entry)).join(',\n')}\n]`;
  writeFileSync(source, `{\n"tables": ${lines(tables)},\n"informationSchema": ${lines(views)},\n"rows": {\n` +
    Object.entries(rows).map(([name, entries]) => `${JSON.stringify(name)}: ${lines(entries)}`).join(',\n') + '\n}\n}\n');
} else {
  throw new Error('Use generate <clickhouse binary>');
}
