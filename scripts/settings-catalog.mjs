import { execFileSync } from 'node:child_process';
import { copyFileSync, writeFileSync } from 'node:fs';

const source = new URL('../src/sql/settings-catalog.json', import.meta.url);
const history = new URL('../src/sql/settings-history.json', import.meta.url);

if (process.argv[2] === 'copy') {
  for (const name of ['settings-catalog.json', 'settings-history.json', 'system-catalog.json']) {
    copyFileSync(new URL('../src/sql/' + name, import.meta.url), new URL('../dist/sql/' + name, import.meta.url));
  }
} else if (process.argv[2] === 'generate' && process.argv[3]) {
  const lines = (query) => execFileSync(process.argv[3], ['local', '--max_threads', '2', '--query', query],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim().split('\n');
  const read = (columns, table) => lines(`SELECT ${columns} FROM system.${table} ORDER BY name FORMAT JSONEachRow`).map((line) => JSON.parse(line));
  const catalog = {
    query: read('name, type, default, description, min, max, disallowed_values, alias_for, is_obsolete, tier', 'settings'),
    server: read('name, type, default, description, changeable_without_restart, is_obsolete', 'server_settings'),
    mergeTree: read('name, type, default, description, min, max, disallowed_values, readonly, is_obsolete, tier', 'merge_tree_settings'),
  };
  // The number of threads depends on the machine that runs the generator.
  for (const entry of Object.values(catalog).flat()) if (/^auto\(\d+\)$/.test(entry.default)) entry.default = 'auto';
  writeFileSync(source, '{\n' + Object.entries(catalog).map(([kind, entries]) =>
    `${JSON.stringify(kind)}: [\n${entries.map((entry) => JSON.stringify(entry)).join(',\n')}\n]`).join(',\n') + '\n}\n');
  writeFileSync(history, '[\n' + lines('SELECT type, version, changes FROM system.settings_changes FORMAT JSONCompactEachRow ' +
    'SETTINGS output_format_json_named_tuples_as_objects = 0').join(',\n') + '\n]\n');
} else {
  throw new Error('Use copy or generate <clickhouse binary>');
}
