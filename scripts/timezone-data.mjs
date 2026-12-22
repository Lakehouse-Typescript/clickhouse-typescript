import { execFileSync } from 'node:child_process';
import { copyFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';

const source = new URL('../src/storage/timezones.json.br', import.meta.url);
if (process.argv[2] === 'copy') {
  copyFileSync(source, new URL('../dist/storage/timezones.json.br', import.meta.url));
} else if (process.argv[2] === 'generate' && process.argv[3]) {
  const generator = fileURLToPath(new URL('./generate-timezone-data.py', import.meta.url));
  const data = execFileSync('python3', [generator, process.argv[3]], { maxBuffer: 64 * 1024 * 1024 });
  const compressed = brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
  writeFileSync(source, compressed);
} else {
  throw new Error('Use copy or generate <zoneinfo directory>');
}
