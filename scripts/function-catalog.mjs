import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const source = new URL('../src/sql/function-catalog.json', import.meta.url);
const nameSource = new URL('../src/sql/function-names.json', import.meta.url);
const traitSource = new URL('../src/sql/function-traits.json', import.meta.url);

if (process.argv[2] === 'copy') {
  copyFileSync(source, new URL('../dist/sql/function-catalog.json', import.meta.url));
  copyFileSync(nameSource, new URL('../dist/sql/function-names.json', import.meta.url));
  copyFileSync(traitSource, new URL('../dist/sql/function-traits.json', import.meta.url));
} else if (process.argv[2] === 'generate' && process.argv[3]) {
  const existing = existsSync(source) ? JSON.parse(readFileSync(source, 'utf8')) : [];
  const names = new Set([...existing.map((entry) => entry.name), ...process.argv.slice(4)]);
  const output = execFileSync(process.argv[3], [
    'local', '--max_threads', '2', '--query', 'SELECT * FROM system.functions ORDER BY name FORMAT JSONEachRow',
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const allEntries = output.trim().split('\n').map((line) => JSON.parse(line));
  const entries = allEntries.filter((entry) => names.has(entry.name));
  const found = new Set(entries.map((entry) => entry.name));
  const missing = [...names].filter((name) => !found.has(name));
  if (missing.length > 0) throw new Error('Functions missing from the reference catalog ' + missing.join(', '));
  writeFileSync(source, '[\n' + entries.map((entry) => '  ' + JSON.stringify(entry)).join(',\n') + '\n]\n');
  writeFileSync(nameSource, JSON.stringify({
    exact: allEntries.map((entry) => entry.name),
    insensitive: allEntries.filter((entry) => entry.case_insensitive === 1).map((entry) => entry.name.toLowerCase()),
  }) + '\n');
} else {
  throw new Error('Use copy or generate <clickhouse binary> [function names]');
}
