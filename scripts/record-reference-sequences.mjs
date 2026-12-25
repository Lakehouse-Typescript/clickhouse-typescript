// Records what a real ClickHouse server answers to the statements in test/fixtures/sequences, for test/reference-sequences.test.mjs.
// usage: node scripts/record-reference-sequences.mjs <server URL> [name] [file with statements that end with a semicolon and a line break]
import { randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runSequence } from '../test/helpers/sequences.mjs';

const [server, sequence, statementFile] = process.argv.slice(2);
if (server === undefined) throw new Error('Pass the HTTP URL of a ClickHouse server');
const directory = fileURLToPath(new URL('../test/fixtures/sequences/', import.meta.url));

const names = sequence === undefined ? (await readdir(directory)).map((name) => name.slice(0, -5)) : [sequence];
for (const name of names) {
  const path = `${directory}${name}.json`;
  const statements = statementFile === undefined ? JSON.parse(await readFile(path, 'utf8')).map(([statement]) => statement)
    : (await readFile(statementFile, 'utf8')).split(/;\s*\n/).map((statement) => statement.trim()).filter((statement) => statement !== '');
  const database = `sequence_${randomUUID().replaceAll('-', '')}`;
  const answers = await runSequence(server, database, statements);
  await writeFile(path, JSON.stringify(answers, null, 1) + '\n');
  console.log(`${name}: ${answers.length} statements`);
}
