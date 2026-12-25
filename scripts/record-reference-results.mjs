// Records what a real ClickHouse server answers to the queries in test/fixtures/reference, for test/reference-results.test.mjs.
// usage: node scripts/record-reference-results.mjs <server URL> [group] [file with one more query per line]
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const [server, group, queryFile] = process.argv.slice(2);
if (server === undefined) throw new Error('Pass the HTTP URL of a ClickHouse server');
const directory = fileURLToPath(new URL('../test/fixtures/reference/', import.meta.url));
const FORMAT = 'TabSeparatedWithNamesAndTypes';

async function answer(query) {
  const url = new URL(server);
  url.searchParams.set('default_format', FORMAT);
  url.searchParams.set('session_timezone', 'UTC');
  const response = await fetch(url, { method: 'POST', body: query });
  const text = await response.text();
  return response.ok ? text : Number(/^Code: (\d+)/.exec(text)?.[1]);
}

const groups = group === undefined
  ? (await readdir(directory)).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)) : [group];
for (const name of groups) {
  const path = `${directory}${name}.json`;
  const known = await readFile(path, 'utf8').then(JSON.parse, () => ({}));
  const added = queryFile === undefined ? [] : (await readFile(queryFile, 'utf8')).split('\n').filter((line) => line.trim() !== '');
  const results = {};
  for (const query of new Set([...Object.keys(known), ...added])) results[query] = await answer(query);
  await writeFile(path, JSON.stringify(results, null, 1) + '\n');
  console.log(`${name}: ${Object.keys(results).length} queries`);
}
