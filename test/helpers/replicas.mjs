import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ClickHouseEngine, MergeTreeStore, RemoteClusterRegistry, closeHttpServer, createHttpServer } from '../../dist/index.js';
import { KeeperServer } from './keeper-server.mjs';

export const PATH = '/tables/t';
/** Nothing listens here: the ports only tell the servers of a cluster apart. */
const NATIVE_PORT = 9_100;
export const CONTENT = 'SELECT count() AS rows, uniqExact(k) AS keys, sum(cityHash64(k, v)) AS hash FROM t';

export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => { server.close(resolve); });
  return port;
}

export async function waitFor(check, message, milliseconds = 30_000, pause = 20) {
  const deadline = Date.now() + milliseconds;
  while (!await check()) {
    if (Date.now() > deadline) assert.fail(`Timed out: ${message}`);
    await delay(pause);
  }
}

/** A server in this process that can be stopped and started again with the same data. */
class Replica {
  constructor(cluster, name) {
    this.cluster = cluster;
    this.name = name;
  }

  async start() {
    this.port ??= await freePort();
    const { hosts = [] } = this.cluster;
    this.store = new MergeTreeStore(join(this.cluster.root, this.name), { oldPartsLifetimeSeconds: 0 });
    await this.store.open();
    this.engine = new ClickHouseEngine(this.store, {
      configuration: {
        clusters: new RemoteClusterRegistry(hosts.length === 0 ? [] : [{ name: 'all', shards: [{ weight: 1, internalReplication: true,
          replicas: hosts.map((_, index) => ({ host: '127.0.0.1', port: NATIVE_PORT + index, user: 'default', password: '', secure: false, compression: false })) }] }]),
        keeperNodes: [this.cluster.keeper.endpoint],
        macros: { replica: this.name }, defaultReplicaPath: '/tables/{table}', defaultReplicaName: '{replica}',
      },
      replicationHost: '127.0.0.1', replicationPort: this.port,
      ...(hosts.includes(this.name) ? { localNativePort: NATIVE_PORT + hosts.indexOf(this.name) } : {}),
    });
    this.server = createHttpServer(this.engine);
    this.server.listen(this.port, '127.0.0.1');
    await once(this.server, 'listening');
    await this.engine.startReplication();
    return this;
  }

  async stop() {
    if (this.server === undefined) return;
    const { server } = this;
    this.server = undefined;
    await Promise.all([closeHttpServer(server), this.engine.closeReplication()]);
    await this.store.close();
  }

  async rows(sql) { return (await this.engine.execute(sql)).rows; }
  run(sql) { return this.engine.execute(sql); }
  create() { return this.run(`CREATE TABLE t (k UInt64, v UInt64) ENGINE = ReplicatedMergeTree('${PATH}', '${this.name}') ORDER BY k`); }
  async count() { return Number((await this.rows('SELECT count() AS n FROM t'))[0].n); }
  async insert(key, rows = 1) { await this.run(`INSERT INTO t SELECT ${key} * 1000 + number, 0 FROM numbers(${rows})`); }
}

/** A server in a process of its own, which can be killed. */
export function server(cluster, name, { http, tcp, configuration }) {
  const query = async (sql) => {
    const response = await fetch(`http://127.0.0.1:${http}/`, { method: 'POST', body: sql });
    const answer = await response.text();
    if (!response.ok) throw new Error(answer);
    return answer.trim();
  };
  const start = async () => {
    const child = spawn(process.execPath, [new URL('../../dist/main.js', import.meta.url).pathname], { stdio: 'ignore', env: {
      ...process.env, CLICKHOUSE_HTTP_PORT: String(http), CLICKHOUSE_TCP_PORT: String(tcp), CLICKHOUSE_CONFIG: configuration,
      CLICKHOUSE_DATA_DIR: join(cluster.root, name), CLICKHOUSE_REPLICATION_HOST: '127.0.0.1',
    } });
    await waitFor(() => query('SELECT 1').then(() => true, () => false), 'the server answers');
    return child;
  };
  return { query, start };
}

export /** `hosts` are the names of the servers in the cluster `all`. Statements reach them through Keeper. */
async function withCluster(run, { hosts, ...keeperOptions } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-recovery-'));
  const keeper = await new KeeperServer(keeperOptions).start();
  const replicas = [];
  const warnings = [];
  const onWarning = (warning) => { warnings.push(warning); };
  process.on('warning', onWarning);
  const cluster = {
    root, keeper, warnings, hosts,
    async add(name) {
      const replica = new Replica(cluster, name);
      replicas.push(replica);
      return replica.start();
    },
    /** Waits until all replicas answer a query in the same way, and returns the rows. */
    async waitForSame(sql, ...members) {
      let answers;
      await waitFor(async () => {
        // A replica that is behind can still have other columns.
        answers = await Promise.all(members.map((member) => member.rows(sql).then((rows) => rows.map((row) => Object.values(row)), () => member.name)));
        const texts = answers.map((answer) => JSON.stringify(answer, (_, value) => typeof value === 'bigint' ? `${value}n` : value));
        return new Set(texts).size === 1;
      }, `replicas answer ${sql} in the same way`);
      return answers[0];
    },
    async waitForEqual(first, second, timeout = 60_000) {
      const contents = async (member) => JSON.stringify(await member.rows(CONTENT),
        (_, value) => typeof value === 'bigint' ? String(value) : value);
      await waitFor(async () => {
        // Avoid scanning and hashing a thousand parts on each poll while a replica is catching up.
        const [a, b] = await Promise.all([first.count(), second.count()]);
        if (a !== b) return false;
        const [left, right] = await Promise.all([contents(first), contents(second)]);
        return left === right;
      }, 'replicas have the same rows', timeout, 200);
    },
  };
  try {
    await run(cluster);
  } finally {
    await Promise.all(replicas.map((replica) => replica.stop()));
    await keeper.stop();
    process.off('warning', onWarning);
    await rm(root, { recursive: true, force: true });
  }
}
