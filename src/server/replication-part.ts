import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ClickHouseEngine } from '../sql/engine.js';

const TEXT = 'text/plain; charset=UTF-8';

/** Sends the files of a data part to another replica. */
export async function handleReplicationPartRequest(
  engine: ClickHouseEngine,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  if (request.method !== 'GET') {
    response.writeHead(405, { Allow: 'GET', 'Content-Type': TEXT });
    response.end('Method not allowed\n');
    return;
  }
  const database = url.searchParams.get('database');
  const table = url.searchParams.get('table');
  const part = url.searchParams.get('part');
  const replicationPath = request.headers['x-clickhouse-replication-path']?.toString() ?? '';
  const replicaName = request.headers['x-clickhouse-replication-replica']?.toString() ?? '';
  const token = request.headers['x-clickhouse-replication-token']?.toString() ?? '';
  if (database === null || table === null || part === null || replicationPath === '' || replicaName === '' || token === '') {
    response.writeHead(400, { 'Content-Type': TEXT });
    response.end('Replication part request is incomplete\n');
    return;
  }
  try {
    if (!await engine.authorizeReplicationTransfer(database, table, replicationPath, replicaName, token)) {
      response.writeHead(403, { 'Content-Type': TEXT });
      response.end('Replica is not active in Keeper\n');
      return;
    }
    const file = url.searchParams.get('file');
    const detached = url.searchParams.get('detached') === '1';
    if (file === null) {
      const manifest = await engine.getReplicatedPartManifest(database, table, part, detached);
      response.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
      response.end(JSON.stringify(manifest));
      return;
    }
    const stream = await engine.openReplicatedPartFile(database, table, part, file, detached);
    response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    stream.on('error', (error: Error) => response.destroy(error));
    stream.pipe(response);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    response.writeHead(404, { 'Content-Type': TEXT });
    response.end(`${message}\n`);
  }
}
