import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { loadClickHouseConfiguration } from './distributed/clusters.js';
import { ClickHouseEngine } from './sql/engine.js';
import { lockDataDirectory } from './server/data-directory-lock.js';
import { closeHttpServer, createHttpServer, listenHttpServer } from './server/http.js';
import { closeNativeTcpServer, createNativeTcpServer, listenNativeTcpServer } from './server/native-tcp.js';
import { MergeTreeStore } from './storage/merge-tree.js';

/** The time that running queries get after a signal to stop, as `shutdown_wait_unfinished` of ClickHouse. */
const SHUTDOWN_WAIT_MS = 5_000;

const [option, extra] = process.argv.slice(2);
if (option === undefined) {
  await start();
} else if ((option === '--help' || option === '-h') && extra === undefined) {
  console.log(`Usage: npm start [-- <option>]

Start the ClickHouse HTTP and Native TCP servers.

  -h, --help  Show this help
  --version   Print the installed version

Environment:
  CLICKHOUSE_DATA_DIR                          Storage directory (./data)
  CLICKHOUSE_HTTP_HOST, CLICKHOUSE_HTTP_PORT  HTTP address (127.0.0.1:8123)
  CLICKHOUSE_TCP_HOST, CLICKHOUSE_TCP_PORT    Native address (127.0.0.1:9000)
  CLICKHOUSE_CONFIG                            Configuration file

Examples:
  npm start -- --version
  CLICKHOUSE_HTTP_PORT=8124 npm start`);
} else if (option === '--version' && extra === undefined) {
  console.log(createRequire(import.meta.url)('../package.json').version);
} else {
  const invalid = ['--help', '-h', '--version'].includes(option) ? extra : option;
  console.error(`clickhouse-typescript: Unexpected argument '${invalid}'. Run npm start -- --help for usage.`);
  process.exitCode = 1;
}

async function start() {
  const root = resolve(process.env.CLICKHOUSE_DATA_DIR ?? './data');
  const httpHost = process.env.CLICKHOUSE_HTTP_HOST ?? '127.0.0.1';
  const httpPort = parsePort(process.env.CLICKHOUSE_HTTP_PORT ?? '8123', 'HTTP');
  const tcpHost = process.env.CLICKHOUSE_TCP_HOST ?? '127.0.0.1';
  const tcpPort = parsePort(process.env.CLICKHOUSE_TCP_PORT ?? '9000', 'Native TCP');
  const oldPartsLifetimeSeconds = parseNonNegativeInteger(
    process.env.CLICKHOUSE_OLD_PARTS_LIFETIME_SECONDS ?? '480',
    'CLICKHOUSE_OLD_PARTS_LIFETIME_SECONDS',
  );

  const japaneseDictionaryPath = process.env.CLICKHOUSE_JAPANESE_DICTIONARY_PATH;
  const store = new MergeTreeStore(root, { oldPartsLifetimeSeconds,
    ...(japaneseDictionaryPath === undefined ? {} : { japaneseDictionaryPath }),
  });
  process.once('exit', lockDataDirectory(root));
  await store.open();
  const configuration = await loadClickHouseConfiguration(process.env.CLICKHOUSE_CONFIG);
  const userFilesPath = process.env.CLICKHOUSE_USER_FILES_PATH;
  const engine = new ClickHouseEngine(store, {
    configuration,
    ...(userFilesPath === undefined ? {} : { userFilesPath }),
    replicationHost: process.env.CLICKHOUSE_REPLICATION_HOST ?? hostname(),
    replicationPort: httpPort,
    localNativeHost: tcpHost,
    localNativePort: tcpPort,
  });
  const httpServer = createHttpServer(engine, { host: httpHost, port: httpPort });
  const tcpServer = createNativeTcpServer(engine);
  try {
    await listenHttpServer(httpServer, { host: httpHost, port: httpPort });
    await listenNativeTcpServer(tcpServer, { host: tcpHost, port: tcpPort });
    await engine.startReplication();
  } catch (error) {
    await Promise.all([closeHttpServer(httpServer), closeNativeTcpServer(tcpServer), engine.closeReplication()]);
    throw error;
  }
  process.stdout.write(`ClickHouse HTTP server listening on http://${httpHost}:${httpPort}\n`);
  process.stdout.write(`ClickHouse Native TCP server listening on ${tcpHost}:${tcpPort}\n`);

  const shutdown = async () => {
    const servers = Promise.all([closeHttpServer(httpServer), closeNativeTcpServer(tcpServer)]);
    // Running queries can still need the other replicas.
    await Promise.race([servers, delay(SHUTDOWN_WAIT_MS, undefined, { ref: false })]);
    await Promise.all([servers, engine.closeReplication()]);
    await store.close();
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

function parsePort(value: string, protocol: string): number {
  const portValue = Number(value);
  if (!Number.isSafeInteger(portValue) || portValue < 1 || portValue > 65_535) {
    throw new Error(`Invalid ${protocol} port ${value}`);
  }
  return portValue;
}

function parseNonNegativeInteger(value: string, setting: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${setting} value ${value}`);
  }
  return parsed;
}
