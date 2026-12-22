import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface KeeperNode {
  readonly host: string;
  readonly port: number;
}

export interface ClickHouseConfiguration {
  readonly clusters: RemoteClusterRegistry;
  readonly keeperNodes: readonly KeeperNode[];
  readonly macros: Readonly<Record<string, string>>;
  readonly defaultReplicaPath: string;
  readonly defaultReplicaName: string;
  readonly userFilesPath?: string;
  readonly topLevelDomainLists?: Readonly<Record<string, readonly string[]>>;
  readonly distributedDdl?: {
    readonly path: string;
    readonly replicasPath: string;
    readonly hostName?: string;
    readonly taskMaxLifetimeSeconds?: number;
    readonly maxTasksInQueue?: number;
    readonly cleanupDelaySeconds?: number;
  };
}

export interface RemoteReplica {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly secure: boolean;
  readonly compression: boolean;
}

export interface RemoteShard {
  readonly weight: number;
  readonly internalReplication: boolean;
  readonly replicas: readonly RemoteReplica[];
}

export interface RemoteCluster {
  readonly name: string;
  readonly shards: readonly RemoteShard[];
}

export interface RemoteClusterRow {
  readonly cluster: string;
  readonly shard_num: number;
  readonly shard_weight: number;
  readonly replica_num: number;
  readonly host_name: string;
  readonly host_address: string;
  readonly port: number;
  readonly is_local: number;
  readonly user: string;
}

export class RemoteClusterRegistry {
  private readonly clustersByName: ReadonlyMap<string, RemoteCluster>;

  constructor(clusters: readonly RemoteCluster[] = []) {
    const values = new Map<string, RemoteCluster>();
    for (const cluster of clusters) {
      validateCluster(cluster);
      if (values.has(cluster.name)) throw new Error(`Cluster ${cluster.name} is configured more than once`);
      values.set(cluster.name, cluster);
    }
    this.clustersByName = values;
  }

  get(name: string): RemoteCluster | undefined {
    return this.clustersByName.get(name);
  }

  list(): readonly RemoteCluster[] {
    return [...this.clustersByName.values()];
  }

  rows(): readonly RemoteClusterRow[] {
    const result: RemoteClusterRow[] = [];
    for (const cluster of this.clustersByName.values()) {
      cluster.shards.forEach((shard, shardIndex) => {
        shard.replicas.forEach((replica, replicaIndex) => {
          result.push({
            cluster: cluster.name,
            shard_num: shardIndex + 1,
            shard_weight: shard.weight,
            replica_num: replicaIndex + 1,
            host_name: replica.host,
            host_address: replica.host,
            port: replica.port,
            is_local: 0,
            user: replica.user,
          });
        });
      });
    }
    return result;
  }
}

export async function loadRemoteClusterRegistry(configPath: string | undefined): Promise<RemoteClusterRegistry> {
  return (await loadClickHouseConfiguration(configPath)).clusters;
}

export async function loadClickHouseConfiguration(
  configPath: string | undefined,
): Promise<ClickHouseConfiguration> {
  const documents = await readConfigurationDocuments(configPath);
  const clusters = documents.flatMap(parseRemoteServersXml);
  const keeperNodes = documents.flatMap(parseKeeperNodesXml);
  const macros: Record<string, string> = {};
  let defaultReplicaPath = '/clickhouse/tables/{shard}/{database}/{table}';
  let defaultReplicaName = '{replica}';
  let userFilesPath: string | undefined;
  let ddlPath = '/clickhouse/task_queue/ddl';
  let ddlReplicasPath = '/clickhouse/task_queue/replicas';
  let ddlTaskMaxLifetime = 7 * 24 * 60 * 60;
  let ddlMaxTasks = 1000;
  let ddlCleanupDelay = 60;
  let ddlHostName: string | undefined;
  let domainListPath = '/var/lib/clickhouse/top_level_domains';
  const domainListFiles = new Map<string, string>();
  for (const xml of documents) {
    const document = parseXmlDocument(xml);
    for (const section of descendantsNamed(document, 'macros')) {
      for (const macro of section.children) {
        if (macro.children.length === 0 && macro.text.trim() !== '') macros[macro.name] = macro.text.trim();
      }
    }
    const path = descendantsNamed(document, 'default_replica_path').at(-1)?.text.trim();
    const replica = descendantsNamed(document, 'default_replica_name').at(-1)?.text.trim();
    const files = descendantsNamed(document, 'user_files_path').at(-1)?.text.trim();
    const configuredDomainPath = descendantsNamed(document, 'top_level_domains_path').at(-1)?.text.trim();
    if (configuredDomainPath) domainListPath = configuredDomainPath;
    for (const section of descendantsNamed(document, 'top_level_domains_lists')) {
      for (const list of section.children) {
        if (list.name !== 'include' && list.text.trim() !== '') domainListFiles.set(list.name, list.text.trim());
      }
    }
    for (const section of descendantsNamed(document, 'distributed_ddl')) {
      ddlPath = childText(section, 'path', ddlPath);
      ddlReplicasPath = childText(section, 'replicas_path', ddlReplicasPath);
      ddlHostName = childText(section, 'host_name', ddlHostName ?? '') || undefined;
      const lifetime = childText(section, 'task_max_lifetime', String(ddlTaskMaxLifetime));
      if (!/^\d+$/.test(lifetime) || !Number.isSafeInteger(Number(lifetime))) throw new Error('task_max_lifetime must be a non-negative integer');
      ddlTaskMaxLifetime = Number(lifetime);
      ddlMaxTasks = parsePositiveInteger(childText(section, 'max_tasks_in_queue', String(ddlMaxTasks)), 'max_tasks_in_queue');
      ddlCleanupDelay = parsePositiveInteger(childText(section, 'cleanup_delay_period', String(ddlCleanupDelay)), 'cleanup_delay_period');
    }
    if (path !== undefined && path !== '') defaultReplicaPath = path;
    if (replica !== undefined && replica !== '') defaultReplicaName = replica;
    if (files !== undefined && files !== '') userFilesPath = files;
  }
  const domainLists = await Promise.all([...domainListFiles].map(async ([name, file]) =>
    [name, (await readFile(resolve(domainListPath, file), 'utf8')).split('\n')] as const));
  return {
    clusters: new RemoteClusterRegistry(clusters),
    keeperNodes,
    macros,
    defaultReplicaPath,
    defaultReplicaName,
    distributedDdl: { path: ddlPath, replicasPath: ddlReplicasPath, taskMaxLifetimeSeconds: ddlTaskMaxLifetime,
      maxTasksInQueue: ddlMaxTasks, cleanupDelaySeconds: ddlCleanupDelay,
      ...(ddlHostName === undefined ? {} : { hostName: ddlHostName }) },
    ...(userFilesPath === undefined ? {} : { userFilesPath }),
    ...(domainLists.length === 0 ? {} : { topLevelDomainLists: Object.fromEntries(domainLists) }),
  };
}

export function parseKeeperNodesXml(xml: string): readonly KeeperNode[] {
  const document = parseXmlDocument(xml);
  const nodes: KeeperNode[] = [];
  for (const section of descendantsNamed(document, 'zookeeper')) {
    for (const node of section.children.filter((child) => child.name === 'node')) {
      const host = childText(node, 'host', '');
      if (host === '') throw new Error('Every configured ZooKeeper node must specify a host');
      nodes.push({
        host,
        port: parsePositiveInteger(childText(node, 'port', '2181'), 'ZooKeeper port', 65_535),
      });
    }
  }
  return nodes;
}

async function readConfigurationDocuments(configPath: string | undefined): Promise<string[]> {
  if (configPath === undefined || configPath.trim() === '') return [];
  const configStatus = await stat(configPath);
  const paths = configStatus.isDirectory()
    ? (await readdir(configPath, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.xml'))
        .map((entry) => join(configPath, entry.name))
        .sort()
    : [configPath];
  return Promise.all(paths.map((path) => readFile(path, 'utf8')));
}

export function parseRemoteServersXml(xml: string): readonly RemoteCluster[] {
  const document = parseXmlDocument(xml);
  const sections = descendantsNamed(document, 'remote_servers');
  const clusters: RemoteCluster[] = [];
  for (const section of sections) {
    for (const clusterNode of section.children) {
      const name = clusterNode.name;
      if (name === 'include') continue;
      if (name.includes('.')) throw new Error(`Cluster name ${name} cannot contain a dot`);
      const shards = clusterNode.children
        .filter((child) => child.name === 'shard')
        .map(parseShard);
      if (shards.length === 0) throw new Error(`Cluster ${name} must contain at least one shard`);
      clusters.push({ name, shards });
    }
  }
  return clusters;
}

interface XmlNode {
  readonly name: string;
  readonly children: XmlNode[];
  text: string;
}

function parseXmlDocument(xml: string): XmlNode {
  const root: XmlNode = { name: '', children: [], text: '' };
  const stack: XmlNode[] = [root];
  let position = xml.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (position < xml.length) {
    if (xml[position] !== '<') {
      const end = xml.indexOf('<', position);
      const next = end < 0 ? xml.length : end;
      const parent = stack.at(-1);
      if (parent === undefined) throw new Error('Invalid XML configuration nesting');
      parent.text += decodeXmlText(xml.slice(position, next));
      position = next;
      continue;
    }
    if (xml.startsWith('<!--', position)) {
      const end = xml.indexOf('-->', position + 4);
      if (end < 0) throw new Error('Unterminated XML comment in ClickHouse configuration');
      position = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', position)) {
      const end = xml.indexOf(']]>', position + 9);
      if (end < 0) throw new Error('Unterminated XML CDATA in ClickHouse configuration');
      const parent = stack.at(-1);
      if (parent === undefined) throw new Error('Invalid XML configuration nesting');
      parent.text += xml.slice(position + 9, end);
      position = end + 3;
      continue;
    }
    if (xml.startsWith('<?', position)) {
      const end = xml.indexOf('?>', position + 2);
      if (end < 0) throw new Error('Unterminated XML processing instruction in ClickHouse configuration');
      position = end + 2;
      continue;
    }
    const end = findXmlTagEnd(xml, position + 1);
    const source = xml.slice(position + 1, end).trim();
    position = end + 1;
    if (source.startsWith('!')) continue;
    if (source.startsWith('/')) {
      const closingName = source.slice(1).trim();
      const node = stack.pop();
      if (node === undefined || node === root || node.name !== closingName) {
        throw new Error(`Mismatched closing tag </${closingName}> in ClickHouse configuration`);
      }
      continue;
    }
    const selfClosing = source.endsWith('/');
    const openTag = selfClosing ? source.slice(0, -1).trim() : source;
    const name = /^[A-Za-z_][A-Za-z0-9_.:-]*/.exec(openTag)?.[0];
    if (name === undefined) throw new Error('Invalid XML tag in ClickHouse configuration');
    const parent = stack.at(-1);
    if (parent === undefined) throw new Error('Invalid XML configuration nesting');
    const node: XmlNode = { name, children: [], text: '' };
    parent.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (stack.length !== 1) throw new Error(`Unclosed XML tag <${stack.at(-1)?.name ?? ''}>`);
  return root;
}

function findXmlTagEnd(xml: string, start: number): number {
  let quote = '';
  for (let index = start; index < xml.length; index += 1) {
    const character = xml[index]!;
    if (quote !== '') {
      if (character === quote) quote = '';
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return index;
    }
  }
  throw new Error('Unterminated XML tag in ClickHouse configuration');
}

function decodeXmlText(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_match, entity: string) => {
    switch (entity.toLowerCase()) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const codePoint = entity.toLowerCase().startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
          throw new Error(`Invalid XML character reference &${entity};`);
        }
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

function descendantsNamed(node: XmlNode, name: string): XmlNode[] {
  const matches: XmlNode[] = [];
  for (const child of node.children) {
    if (child.name === name) matches.push(child);
    matches.push(...descendantsNamed(child, name));
  }
  return matches;
}

function parseShard(node: XmlNode): RemoteShard {
  const replicas = node.children.filter((child) => child.name === 'replica').map(parseReplica);
  if (replicas.length === 0) throw new Error('Every configured shard must contain at least one replica');
  return {
    weight: parsePositiveInteger(childText(node, 'weight', '1'), 'shard weight'),
    internalReplication: parseBoolean(childText(node, 'internal_replication', 'false'), 'internal_replication'),
    replicas,
  };
}

function parseReplica(node: XmlNode): RemoteReplica {
  const host = childText(node, 'host', '');
  if (host === '') throw new Error('Every configured replica must specify a host');
  return {
    host,
    port: parsePositiveInteger(childText(node, 'port', '9000'), 'replica port', 65_535),
    user: childText(node, 'user', 'default'),
    password: childText(node, 'password', ''),
    secure: parseBoolean(childText(node, 'secure', 'false'), 'secure'),
    compression: parseBoolean(childText(node, 'compression', 'true'), 'compression'),
  };
}

function childText(node: XmlNode, name: string, fallback: string): string {
  const children = node.children.filter((child) => child.name === name);
  if (children.length > 1) throw new Error(`Configuration tag <${name}> can only appear once`);
  const value = children[0]?.text.trim();
  return value === undefined || value === '' ? fallback : value;
}

function parsePositiveInteger(value: string, label: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!/^[0-9]+$/.test(value)) throw new Error(`${label} must be a positive integer`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) {
    throw new Error(`${label} must be between 1 and ${maximum}`);
  }
  return result;
}

function parseBoolean(value: string, label: string): boolean {
  switch (value.trim().toLowerCase()) {
    case '1': case 'true': case 'yes': case 'on': return true;
    case '0': case 'false': case 'no': case 'off': return false;
    default: throw new Error(`${label} must be true or false`);
  }
}

function validateCluster(cluster: RemoteCluster): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cluster.name)) {
    throw new Error(`Invalid cluster name ${cluster.name}`);
  }
  if (cluster.shards.length === 0) throw new Error(`Cluster ${cluster.name} must contain at least one shard`);
  for (const shard of cluster.shards) {
    if (!Number.isSafeInteger(shard.weight) || shard.weight < 1 || shard.replicas.length === 0) {
      throw new Error(`Cluster ${cluster.name} contains an invalid shard`);
    }
    for (const replica of shard.replicas) {
      if (replica.host.trim() === '' || !Number.isInteger(replica.port) || replica.port < 1 || replica.port > 65_535) {
        throw new Error(`Cluster ${cluster.name} contains an invalid replica`);
      }
    }
  }
}
