import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';

const source = new URL('../src/sql/public-suffixes.txt', import.meta.url);
if (process.argv[2] === 'copy') {
  copyFileSync(source, new URL('../dist/sql/public-suffixes.txt', import.meta.url));
} else if (process.argv[2] === 'generate' && process.argv[3]) {
  const section = readFileSync(process.argv[3], 'utf8').split(/^%%$/m)[1];
  if (!section?.trim()) throw new Error('Expected a ClickHouse suffix lookup file');
  writeFileSync(source, '// Mozilla Public Suffix List contributors, MPL-2.0\n' +
    '// Source ClickHouse v26.10.2.103-stable src/Functions/URL/tldLookup.gperf\n' +
    '// https://publicsuffix.org/list/public_suffix_list.dat\n' + section.trim() + '\n');
} else {
  throw new Error('Use copy or generate <ClickHouse suffix lookup file>');
}
