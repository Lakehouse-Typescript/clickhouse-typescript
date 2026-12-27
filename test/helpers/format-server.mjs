import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClickHouseEngine, createHttpServer, MergeTreeStore } from '../../dist/index.js';

/** Starts a server on a free port; `request(sql, settings, data)` resolves to the raw response. */
export async function withFormatServer(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-formats-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const server = createHttpServer(engine);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const agent = new http.Agent({ keepAlive: true });
  const request = (sql, settings = {}, data = undefined, headers = {}) => new Promise((resolve, reject) => {
    const url = new URL(`http://127.0.0.1:${server.address().port}/`);
    for (const [name, value] of Object.entries(settings)) url.searchParams.set(name, value);
    if (data !== undefined) url.searchParams.set('query', sql);
    const outgoing = http.request(url, { method: 'POST', agent, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const body = Buffer.concat(chunks);
        const error = response.statusCode === 200 ? undefined : Number(/Code: (\d+)/.exec(body.toString('latin1'))?.[1]);
        resolve({ body, error, type: response.headers['content-type'], headers: response.headers });
      });
      response.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.end(data ?? sql);
  });
  try {
    await run(request);
  } finally {
    agent.destroy();
    await new Promise((resolve) => server.close(resolve));
    await engine.closeReplication();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}

export async function formatFixture(name) {
  return JSON.parse(await readFile(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));
}

/** Fixtures keep valid UTF-8 as text and other bytes as base64. */
export function fixtureBytes({ text, base64 }) {
  return text === undefined ? Buffer.from(base64, 'base64') : Buffer.from(text);
}

export function sqlBytes(bytes) {
  let literal = '';
  for (const byte of bytes) {
    if (byte === 39 || byte === 92) literal += '\\' + String.fromCharCode(byte);
    else literal += byte < 32 || byte > 126 ? '\\x' + byte.toString(16).padStart(2, '0') : String.fromCharCode(byte);
  }
  return `'${literal}'`;
}
