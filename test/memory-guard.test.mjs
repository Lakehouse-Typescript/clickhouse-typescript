import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

async function withSmallServer(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-memory-'));
  const port = await freePort();
  const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const child = spawn(process.execPath, ['--max-old-space-size=500', main], {
    env: { ...process.env, CLICKHOUSE_HTTP_PORT: String(port), CLICKHOUSE_TCP_PORT: String(await freePort()), CLICKHOUSE_DATA_DIR: join(root, 'data') },
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  const send = async (sql, settings = '') => {
    const response = await fetch(`http://127.0.0.1:${port}/?${settings}`, { method: 'POST', body: sql });
    return { code: response.headers.get('x-clickhouse-exception-code'), text: await response.text() };
  };
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await send('SELECT 1');
        break;
      } catch (error) {
        if (attempt > 400) throw error;
        await new Promise((resolve) => { setTimeout(resolve, 25); });
      }
    }
    await run(send, child);
  } finally {
    child.kill('SIGKILL');
    await exited;
    await rm(root, { recursive: true, force: true });
  }
}

test('a query that needs too much memory ends with an error, and the others go on', () => withSmallServer(async (send, child) => {
  const large = [
    'SELECT uniqExact(toString(number)) FROM numbers(50000000)',
    'SELECT toString(number) AS k, count() FROM numbers(50000000) GROUP BY k ORDER BY k LIMIT 1',
    'SELECT length(groupArray(toString(number))) FROM numbers(50000000)',
    'SELECT max(x) FROM (SELECT arrayJoin(range(1000000)) + number AS x FROM numbers(40) ORDER BY x)',
  ];
  for (const sql of large) {
    let isRunning = true;
    const answer = send(sql).finally(() => { isRunning = false; });
    while (isRunning) {
      assert.equal((await send('SELECT sum(number) FROM numbers(1000)')).text, '499500\n');
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    const { code, text } = await answer;
    assert.equal(code, '241', `${sql}: ${text.slice(0, 200)}`);
    assert.match(text, /memory limit exceeded: would use [\d.]+ [KMG]iB, maximum: [\d.]+ [KMG]iB/);
  }
  assert.equal(child.exitCode, null);
}));

test('max_memory_usage limits a single query', () => withSmallServer(async (send) => {
  const { code, text } = await send('SELECT uniqExact(toString(number)) FROM numbers(3000000)', 'max_memory_usage=20000000');
  assert.equal(code, '241', text);
  assert.match(text, /Query memory limit exceeded/);
  assert.equal((await send('SELECT uniqExact(number) FROM numbers(1000)', 'max_memory_usage=20000000')).text, '1000\n');
}));

test('a small ORDER BY LIMIT fits within a query memory cap across a million rows', () => withSmallServer(async (send) => {
  const { code, text } = await send('SELECT number FROM numbers(1000000) ORDER BY number DESC LIMIT 3 OFFSET 5',
    'max_memory_usage=33554432');
  assert.equal(code, null, text);
  assert.equal(text, '999994\n999993\n999992\n');
}));
