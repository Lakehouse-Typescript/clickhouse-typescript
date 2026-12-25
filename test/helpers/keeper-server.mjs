import { once } from 'node:events';
import { createServer } from 'node:net';

const ERROR = { noNode: -101, badVersion: -103, ephemeralParent: -108, nodeExists: -110, notEmpty: -111, inconsistent: -2 };
const OPERATION = { create: 1, delete: 2, exists: 3, getData: 4, setData: 5, getChildren: 8, ping: 11, check: 13, multi: 14, auth: 100, close: -11 };
const NOTIFICATION = -1;
const NODE_DELETED = 2;
const CHILDREN_CHANGED = 4;

class KeeperFailure extends Error {
  constructor(code) {
    super(`Keeper error ${code}`);
    this.code = code;
  }
}

class Reader {
  position = 0;
  constructor(data) { this.data = data; }
  int() { this.position += 4; return this.data.readInt32BE(this.position - 4); }
  long() { this.position += 8; return this.data.readBigInt64BE(this.position - 8); }
  bool() { this.position += 1; return this.data[this.position - 1] !== 0; }
  buffer() {
    const length = Math.max(0, this.int());
    this.position += length;
    return Buffer.from(this.data.subarray(this.position - length, this.position));
  }
  string() { return this.buffer().toString('utf8'); }
}

const int = (value) => { const data = Buffer.alloc(4); data.writeInt32BE(value); return data; };
const long = (value) => { const data = Buffer.alloc(8); data.writeBigInt64BE(BigInt(value)); return data; };
const bool = (value) => Buffer.of(value ? 1 : 0);
const buffer = (value) => Buffer.concat([int(value.length), value]);
const string = (value) => buffer(Buffer.from(value, 'utf8'));
const frame = (...parts) => buffer(Buffer.concat(parts));
const parentOf = (path) => path.slice(0, path.lastIndexOf('/')) || '/';

/** Keeper in memory with the protocol of ZooKeeper, and with faults on request. */
export class KeeperServer {
  nodes = new Map();
  sessions = new Map();
  /** Every operation that was carried out: `{ type, path, version }`. */
  operations = [];
  transaction = 0n;
  nextSession = 1n;
  connections = new Set();
  isSilent = false;
  answersToLose = [];
  requestsToLose = [];
  /** ClickHouse Keeper gives a client that comes back a new session. The nodes of the old one stay until it times out. */
  continuesSessions = true;

  constructor({ sessionTimeoutMs = 30_000 } = {}) {
    this.sessionTimeoutMs = sessionTimeoutMs;
    this.nodes.set('/', this.newNode(Buffer.alloc(0), 0n));
  }

  async start(port = this.port ?? 0) {
    this.server = createServer((socket) => this.accept(socket));
    this.server.listen(port, '127.0.0.1');
    await once(this.server, 'listening');
    this.port = this.server.address().port;
    return this;
  }

  get endpoint() { return { host: '127.0.0.1', port: this.port }; }

  /** Ends the process: connections are lost, nodes and sessions stay as on a disk. */
  async stop() {
    const { server } = this;
    if (server === undefined) return;
    this.server = undefined;
    const closed = once(server, 'close');
    server.close();
    this.loseConnections();
    for (const session of this.sessions.values()) clearTimeout(session.timer);
    await closed;
  }

  loseConnections() { for (const socket of [...this.connections]) socket.destroy(); }

  expireSessions() {
    for (const id of [...this.sessions.keys()]) this.endSession(id);
    this.loseConnections();
  }

  /** Forgets all nodes, as after the loss of the disk. */
  forget() {
    for (const path of [...this.nodes.keys()]) if (path !== '/') this.nodes.delete(path);
    this.nodes.get('/').children = new Set();
  }

  /** Carries out the next operation of a type, and closes the connection in place of the answer. */
  loseAnswer(type, matches = () => true) { this.answersToLose.push({ type, matches }); }

  /** Closes the connection in place of carrying out the next operation of a type on such a path. */
  loseRequest(type, matches) { this.requestsToLose.push({ type, matches }); }

  children(path) { return [...this.nodes.get(path)?.children ?? []]; }

  newNode(data, owner) {
    const now = BigInt(Date.now());
    return { data, owner, createdTransaction: this.transaction, modifiedTransaction: this.transaction, createdAt: now, modifiedAt: now,
      version: 0, childrenVersion: 0, children: new Set(), nextNumber: 0, watchers: new Set() };
  }

  accept(socket) {
    this.connections.add(socket);
    socket.setNoDelay(true);
    socket.on('error', () => undefined);
    let data = Buffer.alloc(0);
    let session;
    socket.on('close', () => {
      this.connections.delete(socket);
      if (session === undefined || this.server === undefined || !this.sessions.has(session.id)) return;
      clearTimeout(session.timer);
      session.timer = setTimeout(() => this.endSession(session.id), this.sessionTimeoutMs);
      session.timer.unref();
    });
    socket.on('data', (chunk) => {
      data = Buffer.concat([data, chunk]);
      while (data.length >= 4 && data.length >= data.readInt32BE(0) + 4) {
        const reader = new Reader(data.subarray(4, data.readInt32BE(0) + 4));
        data = data.subarray(data.readInt32BE(0) + 4);
        if (this.isSilent) continue;
        if (session === undefined) {
          session = this.beginSession(reader);
          const { id, timeoutMs, password } = session ?? { id: 0n, timeoutMs: 0, password: Buffer.alloc(16) };
          socket.write(frame(int(0), int(timeoutMs), long(id), buffer(password)));
          if (session === undefined) socket.end();
        } else this.answer(socket, session, reader);
      }
    });
  }

  beginSession(reader) {
    reader.int();
    reader.long();
    const timeoutMs = Math.min(reader.int(), this.sessionTimeoutMs);
    const id = reader.long();
    if (id !== 0n) {
      if (!this.continuesSessions) return undefined;
      const session = this.sessions.get(id);
      clearTimeout(session?.timer);
      return session;
    }
    const session = { id: this.nextSession++, timeoutMs, password: Buffer.alloc(16, 7) };
    this.sessions.set(session.id, session);
    return session;
  }

  endSession(id) {
    clearTimeout(this.sessions.get(id)?.timer);
    this.sessions.delete(id);
    for (const [path, node] of [...this.nodes]) if (node.owner === id) this.remove(path);
  }

  answer(socket, session, reader) {
    const id = reader.int();
    const type = reader.int();
    if (type === OPERATION.close) {
      this.endSession(session.id);
      socket.end();
      return;
    }
    let body = [];
    let code = 0;
    let path = '';
    if (type !== OPERATION.ping && type !== OPERATION.auth) {
      const start = reader.position;
      const name = Object.keys(OPERATION).find((key) => OPERATION[key] === type);
      if (type !== OPERATION.multi) {
        path = reader.string();
        reader.position = start;
        const ignored = this.requestsToLose.findIndex((request) => request.type === name && request.matches(path));
        if (ignored !== -1) {
          this.requestsToLose.splice(ignored, 1);
          socket.destroy();
          return;
        }
      }
      try {
        if (type === OPERATION.multi) body = this.multi(session, reader);
        else body = this.apply(type, session, reader, socket);
      } catch (error) {
        if (!(error instanceof KeeperFailure)) throw error;
        code = error.code;
      }
      const lost = this.answersToLose.findIndex((answer) => answer.type === name && answer.matches(path));
      if (lost !== -1) {
        this.answersToLose.splice(lost, 1);
        socket.destroy();
        return;
      }
    }
    socket.write(frame(int(id), long(this.transaction), int(code), ...code === 0 ? body : []));
  }

  multi(session, reader) {
    const undo = [];
    this.changing = (path) => {
      const node = this.nodes.get(path);
      undo.push([path, node === undefined ? undefined : { ...node, children: new Set(node.children) }]);
    };
    const results = [];
    const requests = [];
    const originalNotify = this.notify;
    const notifications = [];
    this.notify = (...notification) => { notifications.push(notification); };
    let failed;
    try {
      while (true) {
        const type = reader.int();
        const isDone = reader.bool();
        reader.int();
        if (isDone) break;
        requests.push(type);
        if (failed !== undefined) {
          this.skip(type, reader);
          continue;
        }
        try {
          results.push([int(type), bool(false), int(0), ...this.apply(type, session, reader)]);
        } catch (error) {
          if (!(error instanceof KeeperFailure)) throw error;
          failed = { index: requests.length - 1, code: error.code };
        }
      }
    } finally {
      this.notify = originalNotify;
      this.changing = () => undefined;
    }
    const end = [int(-1), bool(true), int(-1)];
    if (failed === undefined) {
      for (const notification of notifications) this.notify(...notification);
      return [...results.flat(), ...end];
    }
    for (const [path, node] of undo.reverse()) {
      if (node === undefined) this.nodes.delete(path);
      else this.nodes.set(path, node);
    }
    return [...requests.flatMap((_, index) => {
      const code = index < failed.index ? 0 : index === failed.index ? failed.code : ERROR.inconsistent;
      return [int(-1), bool(false), int(code), int(code)];
    }), ...end];
  }

  skip(type, reader) {
    reader.string();
    if (type === OPERATION.create) {
      reader.buffer();
      this.skipPermissions(reader);
    } else if (type === OPERATION.setData) reader.buffer();
    reader.int();
  }

  skipPermissions(reader) {
    for (let count = reader.int(); count > 0; count -= 1) {
      reader.int();
      reader.string();
      reader.string();
    }
  }

  apply(type, session, reader, socket) {
    const path = reader.string();
    switch (type) {
      case OPERATION.create: {
        const data = reader.buffer();
        this.skipPermissions(reader);
        const flags = reader.int();
        const parent = this.nodes.get(parentOf(path));
        if (parent === undefined) throw new KeeperFailure(ERROR.noNode);
        if (parent.owner !== 0n) throw new KeeperFailure(ERROR.ephemeralParent);
        const name = (flags & 2) === 0 ? path : path + String(parent.nextNumber).padStart(10, '0');
        if (this.nodes.has(name)) throw new KeeperFailure(ERROR.nodeExists);
        this.changing(parentOf(path));
        this.changing(name);
        this.transaction += 1n;
        parent.nextNumber += 1;
        parent.childrenVersion += 1;
        parent.children.add(name.slice(name.lastIndexOf('/') + 1));
        this.nodes.set(name, this.newNode(data, (flags & 1) === 0 ? 0n : session.id));
        this.operations.push({ type: 'create', path: name });
        this.notify(parentOf(name), CHILDREN_CHANGED);
        return [string(name)];
      }
      case OPERATION.delete: {
        this.expect(path, reader.int());
        if (this.nodes.get(path).children.size > 0) throw new KeeperFailure(ERROR.notEmpty);
        this.remove(path);
        this.operations.push({ type: 'delete', path });
        return [];
      }
      case OPERATION.setData: {
        const data = reader.buffer();
        const node = this.expect(path, reader.int());
        this.changing(path);
        this.transaction += 1n;
        Object.assign(node, { data, version: node.version + 1, modifiedTransaction: this.transaction, modifiedAt: BigInt(Date.now()) });
        this.operations.push({ type: 'setData', path });
        return [this.stat(path, node)];
      }
      case OPERATION.check: this.expect(path, reader.int()); return [];
      case OPERATION.exists: return [this.stat(path, this.expect(path))];
      case OPERATION.getData: {
        const node = this.expect(path);
        return [buffer(node.data), this.stat(path, node)];
      }
      case OPERATION.getChildren: {
        const node = this.expect(path);
        if (reader.bool()) node.watchers.add(socket);
        const names = this.children(path);
        return [int(names.length), ...names.map(string)];
      }
      default: throw new Error(`Keeper operation ${type} is not known`);
    }
  }

  expect(path, version = -1) {
    const node = this.nodes.get(path);
    if (node === undefined) throw new KeeperFailure(ERROR.noNode);
    if (version !== -1 && node.version !== version) throw new KeeperFailure(ERROR.badVersion);
    return node;
  }

  /** Called before a change, for a transaction that may have to be undone. */
  changing = () => undefined;

  remove(path) {
    this.changing(path);
    this.changing(parentOf(path));
    this.transaction += 1n;
    this.notify(path, NODE_DELETED);
    this.nodes.delete(path);
    const parent = this.nodes.get(parentOf(path));
    if (parent !== undefined) {
      parent.childrenVersion += 1;
      parent.children.delete(path.slice(path.lastIndexOf('/') + 1));
    }
    this.notify(parentOf(path), CHILDREN_CHANGED);
  }

  notify(path, event) {
    const node = this.nodes.get(path);
    if (node === undefined) return;
    const watchers = [...node.watchers];
    node.watchers.clear();
    for (const socket of watchers) if (!socket.destroyed) socket.write(frame(int(NOTIFICATION), long(-1), int(0), int(event), int(3), string(path)));
  }

  stat(path, node) {
    return Buffer.concat([long(node.createdTransaction), long(node.modifiedTransaction), long(node.createdAt), long(node.modifiedAt),
      int(node.version), int(node.childrenVersion), int(0), long(node.owner), int(node.data.length), int(node.children.size),
      long(node.modifiedTransaction)]);
  }
}
