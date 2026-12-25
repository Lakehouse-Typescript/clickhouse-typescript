import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { validateIdentifier } from './types.js';
import { BACKGROUND_ACTIONS, type BackgroundAction } from './background-actions.js';

export const DEFAULT_ACCESS_USERNAME = 'default';

export type AccessPrivilege =
  | 'SELECT'
  | 'INSERT'
  | 'CREATE'
  | 'DROP'
  | 'ALTER'
  | 'ALTER SETTINGS'
  | 'OPTIMIZE'
  | 'TRUNCATE'
  | 'SHOW TABLES'
  | 'SHOW COLUMNS'
  | 'CREATE DICTIONARY'
  | 'DROP DICTIONARY'
  | 'CREATE FUNCTION'
  | 'DROP FUNCTION'
  | 'DICTGET'
  | 'SYSTEM RELOAD DICTIONARY'
  | 'SYSTEM SYNC REPLICA'
  | 'SYSTEM DROP REPLICA'
  | 'SYSTEM RESTART REPLICA'
  | 'SYSTEM RESTORE REPLICA'
  | 'SYSTEM VIEWS'
  | 'SYSTEM'
  | `SYSTEM ${BackgroundAction}`
  | 'ACCESS MANAGEMENT'
  | 'CLUSTER'
  | 'REMOTE'
  | 'FILE'
  | 'ALL';

export interface AccessGrant {
  readonly privilege: AccessPrivilege;
  readonly database: string;
  readonly table: string;
  readonly withGrantOption: boolean;
  readonly isPartialRevoke?: boolean;
}

export interface AccessUserInfo {
  readonly name: string;
  readonly id: string;
  readonly isAdministrator: boolean;
  readonly authenticationType: 'no_password' | 'scrypt';
  readonly roles: readonly string[];
}

export interface AccessRoleInfo {
  readonly name: string;
  readonly id: string;
  readonly roles: readonly string[];
}

export interface AccessGrantInfo {
  readonly accessType: AccessPrivilege | 'ROLE';
  readonly database: string;
  readonly table: string;
  readonly withGrantOption: boolean;
  readonly isPartialRevoke?: boolean;
  readonly grantee: string;
  readonly granteeType: 'USER' | 'ROLE';
  readonly grantedRole?: string;
}

export interface AccessRoleGrantInfo {
  readonly userName?: string;
  readonly roleName?: string;
  readonly grantedRoleName: string;
  readonly grantedRoleId: string;
  readonly grantedRoleIsDefault: boolean;
  readonly withAdminOption: boolean;
}

interface StoredUser {
  readonly name: string;
  readonly id: string;
  readonly administrator: boolean;
  readonly passwordSalt?: string;
  readonly passwordHash?: string;
  readonly roles: readonly string[];
  readonly grants: readonly AccessGrant[];
}

interface StoredRole {
  readonly name: string;
  readonly id: string;
  readonly roles: readonly string[];
  readonly grants: readonly AccessGrant[];
}

interface AccessState {
  readonly formatVersion: 1;
  readonly users: readonly StoredUser[];
  readonly roles: readonly StoredRole[];
}

const PASSWORD_KEY_BYTES = 64;
const PASSWORD_SALT_BYTES = 16;
const CONCRETE_PRIVILEGES: readonly AccessPrivilege[] = [
  'SELECT', 'INSERT', 'CREATE', 'DROP', 'ALTER', 'ALTER SETTINGS', 'OPTIMIZE', 'TRUNCATE', 'SHOW TABLES', 'SHOW COLUMNS', 'CREATE DICTIONARY',
  'DROP DICTIONARY', 'CREATE FUNCTION', 'DROP FUNCTION', 'DICTGET', 'SYSTEM RELOAD DICTIONARY', 'SYSTEM SYNC REPLICA', 'SYSTEM VIEWS',
  'SYSTEM DROP REPLICA', 'SYSTEM RESTART REPLICA', 'SYSTEM RESTORE REPLICA',
  ...BACKGROUND_ACTIONS.map((action): AccessPrivilege => `SYSTEM ${action}`),
  'ACCESS MANAGEMENT', 'CLUSTER', 'REMOTE', 'FILE',
];
export class AccessControlStore {
  private readonly statePath: string;
  private state: AccessState = createInitialAccessState();
  private openPromise: Promise<void> | undefined;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(root: string) {
    this.statePath = join(root, '.access', 'access.json');
  }

  async authenticate(username: string, password: string): Promise<boolean> {
    await this.open();
    let name: string;
    try {
      name = username === '' ? DEFAULT_ACCESS_USERNAME : validateIdentifier(username);
    } catch {
      await derivePassword(password, 'clickhouse-typescript-auth-dummy-salt');
      return false;
    }
    const user = this.state.users.find((candidate) => candidate.name === name);
    if (user === undefined) {
      await derivePassword(password, 'clickhouse-typescript-auth-dummy-salt');
      return false;
    }
    if (user.passwordSalt === undefined || user.passwordHash === undefined) {
      return password === '';
    }
    const actual = await derivePassword(password, user.passwordSalt);
    const expected = Buffer.from(user.passwordHash, 'hex');
    return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual);
  }

  async createUser(name: string, password?: string, ifNotExists = false): Promise<void> {
    await this.mutate(async (state) => {
      const safeName = validateIdentifier(name);
      if (state.users.some((user) => user.name === safeName)) {
        if (ifNotExists) return state;
        throw new Error(`User ${safeName} already exists`);
      }
      if (state.roles.some((role) => role.name === safeName)) {
        throw new Error(`Access entity ${safeName} already exists as a role`);
      }
      let passwordCredentials: { readonly passwordSalt?: string; readonly passwordHash?: string } = {};
      if (password !== undefined) {
        const passwordSalt = randomBytes(PASSWORD_SALT_BYTES).toString('hex');
        const passwordHash = (await derivePassword(password, passwordSalt)).toString('hex');
        passwordCredentials = { passwordSalt, passwordHash };
      }
      const user: StoredUser = {
        name: safeName,
        id: randomUUID(),
        administrator: false,
        roles: [],
        grants: [],
        ...passwordCredentials,
      };
      return { ...state, users: [...state.users, user] };
    });
  }

  async alterUserPassword(name: string, password: string): Promise<void> {
    await this.mutate(async (state) => {
      const safeName = validateIdentifier(name);
      if (!state.users.some((user) => user.name === safeName)) throw new Error(`User ${safeName} does not exist`);
      const passwordSalt = randomBytes(PASSWORD_SALT_BYTES).toString('hex');
      const passwordHash = (await derivePassword(password, passwordSalt)).toString('hex');
      return {
        ...state,
        users: state.users.map((user) => user.name === safeName ? { ...user, passwordSalt, passwordHash } : user),
      };
    });
  }

  async dropUser(name: string, ifExists = false): Promise<void> {
    await this.mutate((state) => {
      const safeName = validateIdentifier(name);
      if (safeName === DEFAULT_ACCESS_USERNAME) throw new Error('The default user cannot be dropped');
      if (!state.users.some((user) => user.name === safeName)) {
        if (ifExists) return state;
        throw new Error(`User ${safeName} does not exist`);
      }
      return {
        ...state,
        users: state.users
          .filter((user) => user.name !== safeName)
          .map((user) => ({ ...user, roles: user.roles.filter((role) => role !== safeName) })),
        roles: state.roles.map((role) => ({
          ...role,
          roles: role.roles.filter((assigned) => assigned !== safeName),
        })),
      };
    });
  }

  async createRole(name: string, ifNotExists = false): Promise<void> {
    await this.mutate((state) => {
      const safeName = validateIdentifier(name);
      if (state.roles.some((role) => role.name === safeName)) {
        if (ifNotExists) return state;
        throw new Error(`Role ${safeName} already exists`);
      }
      if (state.users.some((user) => user.name === safeName)) {
        throw new Error(`Access entity ${safeName} already exists as a user`);
      }
      return { ...state, roles: [...state.roles, { name: safeName, id: randomUUID(), roles: [], grants: [] }] };
    });
  }

  async dropRole(name: string, ifExists = false): Promise<void> {
    await this.mutate((state) => {
      const safeName = validateIdentifier(name);
      if (!state.roles.some((role) => role.name === safeName)) {
        if (ifExists) return state;
        throw new Error(`Role ${safeName} does not exist`);
      }
      return {
        ...state,
        roles: state.roles
          .filter((role) => role.name !== safeName)
          .map((role) => ({ ...role, roles: role.roles.filter((assigned) => assigned !== safeName) })),
        users: state.users.map((user) => ({
          ...user,
          roles: user.roles.filter((assigned) => assigned !== safeName),
        })),
      };
    });
  }

  async grantPrivileges(
    privileges: readonly AccessPrivilege[],
    database: string,
    table: string,
    grantees: readonly string[],
    withGrantOption: boolean,
  ): Promise<void> {
    await this.mutate((state) => {
      const safeDatabase = database === '*' ? '*' : validateIdentifier(database);
      const safeTable = table === '*' ? '*' : validateIdentifier(table);
      const uniquePrivileges = [...new Set(privileges)];
      if (uniquePrivileges.length === 0) throw new Error('GRANT requires at least one privilege');
      if (uniquePrivileges.includes('REMOTE') && (safeDatabase !== '*' || safeTable !== '*')) {
        throw new Error('REMOTE requires ON *.*');
      }
      if (uniquePrivileges.includes('FILE') && (safeDatabase !== '*' || safeTable !== '*')) {
        throw new Error('FILE requires ON *.*');
      }
      const grants = uniquePrivileges.map((privilege): AccessGrant => ({
        privilege,
        database: safeDatabase,
        table: safeTable,
        withGrantOption,
      }));
      return updateGrantees(state, grantees, (current) => mergeGrants(current, grants));
    });
  }

  async revokePrivileges(
    privileges: readonly AccessPrivilege[],
    database: string,
    table: string,
    grantees: readonly string[],
  ): Promise<void> {
    await this.mutate((state) => {
      const safeDatabase = database === '*' ? '*' : validateIdentifier(database);
      const safeTable = table === '*' ? '*' : validateIdentifier(table);
      return updateGrantees(state, grantees, (current) => mergeGrants(current,
        [...new Set(privileges)].map((privilege): AccessGrant => ({
          privilege, database: safeDatabase, table: safeTable, withGrantOption: false, isPartialRevoke: true,
        })),
      ));
    });
  }

  async grantRoles(roles: readonly string[], grantees: readonly string[]): Promise<void> {
    await this.mutate((state) => {
      const safeRoles = [...new Set(roles.map(validateIdentifier))];
      let next = state;
      for (const grantee of grantees) {
        const safeGrantee = validateIdentifier(grantee);
        const granteeIsRole = next.roles.some((role) => role.name === safeGrantee);
        if (!granteeIsRole && !next.users.some((user) => user.name === safeGrantee)) {
          throw new Error(`User or role ${safeGrantee} does not exist`);
        }
        for (const role of safeRoles) {
          if (!next.roles.some((candidate) => candidate.name === role)) throw new Error(`Role ${role} does not exist`);
          if (role === safeGrantee || granteeIsRole && roleIncludes(next, role, safeGrantee)) {
            throw new Error(`Granting role ${role} to ${safeGrantee} would create a role cycle`);
          }
        }
        next = updateGranteeRoles(next, safeGrantee, (current) => [...new Set([...current, ...safeRoles])]);
      }
      return next;
    });
  }

  async revokeRoles(roles: readonly string[], grantees: readonly string[]): Promise<void> {
    await this.mutate((state) => {
      const safeRoles = new Set(roles.map(validateIdentifier));
      let next = state;
      for (const grantee of grantees) {
        const safeGrantee = validateIdentifier(grantee);
        if (!next.roles.some((role) => role.name === safeGrantee) &&
            !next.users.some((user) => user.name === safeGrantee)) {
          throw new Error(`User or role ${safeGrantee} does not exist`);
        }
        next = updateGranteeRoles(next, safeGrantee, (current) => current.filter((role) => !safeRoles.has(role)));
      }
      return next;
    });
  }

  async hasPrivilege(
    username: string,
    privilege: AccessPrivilege,
    database: string,
    table: string,
    requireGrantOption = false,
  ): Promise<boolean> {
    await this.open();
    const name = username === '' ? DEFAULT_ACCESS_USERNAME : username;
    const user = this.state.users.find((candidate) => candidate.name === name);
    if (user === undefined) return false;
    if (user.administrator) return true;
    const allGroups = collectGrantGroups(this.state, user);
    const requested = privilege === 'ALL' ? CONCRETE_PRIVILEGES : [privilege];
    return requested.every((permission) => {
      const groups = allGroups.map((group) => group.filter((rule) => privilegeMatches(rule.privilege, permission)));
      const rules = groups.flat();
      if (!rules.some((rule) => rule.isPartialRevoke === true)) {
        return rules.some((rule) => scopeMatches(rule, database, table) && (!requireGrantOption || rule.withGrantOption));
      }
      const databases = database === '*' ? new Set(['*', ...rules.map((rule) => rule.database)]) : [database];
      const tables = table === '*' ? new Set(['*', ...rules.map((rule) => rule.table)]) : [table];
      return [...databases].every((db) => [...tables].every((tbl) => groups.some((group) => {
        let allowed = false;
        let grantOption = false;
        for (const rule of group) {
          if (!scopeMatches(rule, db, tbl)) continue;
          if (rule.isPartialRevoke === true) {
            allowed = false;
            grantOption = false;
          } else {
            allowed = true;
            grantOption ||= rule.withGrantOption;
          }
        }
        return allowed && (!requireGrantOption || grantOption);
      })));
    });
  }

  async canManageAccess(username: string): Promise<boolean> {
    return this.hasPrivilege(username, 'ACCESS MANAGEMENT', '*', '*');
  }

  async canGrant(
    username: string,
    privileges: readonly AccessPrivilege[],
    database: string,
    table: string,
  ): Promise<boolean> {
    for (const privilege of privileges) {
      if (!await this.hasPrivilege(username, privilege, database, table, true) &&
          !await this.hasPrivilege(username, 'ALL', database, table, true)) return false;
    }
    return true;
  }

  async listUsers(): Promise<readonly AccessUserInfo[]> {
    await this.open();
    return this.state.users.map((user) => ({
      name: user.name,
      id: user.id,
      isAdministrator: user.administrator,
      authenticationType: user.passwordHash === undefined ? 'no_password' : 'scrypt',
      roles: [...user.roles],
    }));
  }

  async listRoles(): Promise<readonly AccessRoleInfo[]> {
    await this.open();
    return this.state.roles.map((role) => ({ name: role.name, id: role.id, roles: [...role.roles] }));
  }

  async listGrants(): Promise<readonly AccessGrantInfo[]> {
    await this.open();
    const rows: AccessGrantInfo[] = [];
    for (const user of this.state.users) {
      rows.push(...user.grants.map((grant) => ({
        accessType: grant.privilege,
        database: grant.database,
        table: grant.table,
        withGrantOption: grant.withGrantOption,
        ...(grant.isPartialRevoke === true ? { isPartialRevoke: true } : {}),
        grantee: user.name,
        granteeType: 'USER' as const,
      })));
      rows.push(...user.roles.map((role) => ({
        accessType: 'ROLE' as const,
        database: '',
        table: '',
        withGrantOption: false,
        grantee: user.name,
        granteeType: 'USER' as const,
        grantedRole: role,
      })));
    }
    for (const role of this.state.roles) {
      rows.push(...role.grants.map((grant) => ({
        accessType: grant.privilege,
        database: grant.database,
        table: grant.table,
        withGrantOption: grant.withGrantOption,
        ...(grant.isPartialRevoke === true ? { isPartialRevoke: true } : {}),
        grantee: role.name,
        granteeType: 'ROLE' as const,
      })));
      rows.push(...role.roles.map((assigned) => ({
        accessType: 'ROLE' as const,
        database: '',
        table: '',
        withGrantOption: false,
        grantee: role.name,
        granteeType: 'ROLE' as const,
        grantedRole: assigned,
      })));
    }
    return rows;
  }

  async listRoleGrants(): Promise<readonly AccessRoleGrantInfo[]> {
    await this.open();
    const roles = new Map(this.state.roles.map((role) => [role.name, role]));
    const rows: AccessRoleGrantInfo[] = [];
    for (const user of this.state.users) {
      for (const roleName of user.roles) {
        const grantedRole = roles.get(roleName);
        if (grantedRole !== undefined) rows.push({
          userName: user.name,
          grantedRoleName: roleName,
          grantedRoleId: grantedRole.id,
          grantedRoleIsDefault: true,
          withAdminOption: false,
        });
      }
    }
    for (const role of this.state.roles) {
      for (const roleName of role.roles) {
        const grantedRole = roles.get(roleName);
        if (grantedRole !== undefined) rows.push({
          roleName: role.name,
          grantedRoleName: roleName,
          grantedRoleId: grantedRole.id,
          grantedRoleIsDefault: false,
          withAdminOption: false,
        });
      }
    }
    return rows;
  }

  async isRole(name: string): Promise<boolean> {
    await this.open();
    return this.state.roles.some((role) => role.name === name);
  }

  async accessEntityExists(name: string): Promise<boolean> {
    await this.open();
    return this.state.users.some((user) => user.name === name) ||
      this.state.roles.some((role) => role.name === name);
  }

  async userExists(name: string): Promise<boolean> {
    await this.open();
    return this.state.users.some((user) => user.name === name);
  }

  private async open(): Promise<void> {
    if (this.openPromise === undefined) this.openPromise = this.openOnce();
    await this.openPromise;
  }

  private async openOnce(): Promise<void> {
    await mkdir(dirname(this.statePath), { recursive: true });
    try {
      const storedState = JSON.parse(await readFile(this.statePath, 'utf8')) as unknown;
      this.state = validateAccessState(storedState);
      if (JSON.stringify(storedState) !== JSON.stringify(this.state)) await this.writeState(this.state);
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
      this.state = createInitialAccessState();
      await this.writeState(this.state);
    }
    if (!this.state.users.some((user) => user.name === DEFAULT_ACCESS_USERNAME && user.administrator)) {
      throw new Error('Access catalog must contain the administrator default user');
    }
  }

  private async mutate(operation: (state: AccessState) => Promise<AccessState> | AccessState): Promise<void> {
    await this.open();
    const previous = this.writeQueue;
    let release: () => void = () => undefined;
    this.writeQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const next = await operation(this.state);
      if (next === this.state) return;
      await this.writeState(next);
      this.state = next;
    } finally {
      release();
    }
  }

  private async writeState(state: AccessState): Promise<void> {
    const temporaryPath = `${this.statePath}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(state), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(temporaryPath, this.statePath);
  }
}

async function derivePassword(password: string, salt: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, PASSWORD_KEY_BYTES, (error, key) => {
      if (error !== null) reject(error);
      else resolve(key as Buffer);
    });
  });
}

function updateGrantees(
  state: AccessState,
  grantees: readonly string[],
  update: (grants: readonly AccessGrant[]) => readonly AccessGrant[],
): AccessState {
  let next = state;
  for (const grantee of grantees) {
    const name = validateIdentifier(grantee);
    if (next.users.some((user) => user.name === name)) {
      next = {
        ...next,
        users: next.users.map((user) => user.name === name ? { ...user, grants: update(user.grants) } : user),
      };
    } else if (next.roles.some((role) => role.name === name)) {
      next = {
        ...next,
        roles: next.roles.map((role) => role.name === name ? { ...role, grants: update(role.grants) } : role),
      };
    } else {
      throw new Error(`User or role ${name} does not exist`);
    }
  }
  return next;
}

function updateGranteeRoles(
  state: AccessState,
  grantee: string,
  update: (roles: readonly string[]) => readonly string[],
): AccessState {
  if (state.users.some((user) => user.name === grantee)) {
    return {
      ...state,
      users: state.users.map((user) => user.name === grantee ? { ...user, roles: update(user.roles) } : user),
    };
  }
  return {
    ...state,
    roles: state.roles.map((role) => role.name === grantee ? { ...role, roles: update(role.roles) } : role),
  };
}

function mergeGrants(current: readonly AccessGrant[], incoming: readonly AccessGrant[]): readonly AccessGrant[] {
  let grants = [...current];
  for (const grant of incoming) {
    if (grant.isPartialRevoke === true) {
      grants = grants.filter((existing) => !(
        (grant.privilege === 'ALL' || grant.privilege === existing.privilege) &&
        (grant.database === '*' || grant.database === existing.database) &&
        (grant.table === '*' || grant.table === existing.table)
      ));
      if (!grants.some((existing) => existing.isPartialRevoke !== true &&
          (grant.privilege === 'ALL' || privilegeMatches(existing.privilege, grant.privilege)) &&
          (grant.database === '*' || existing.database === '*' || grant.database === existing.database) &&
          (grant.table === '*' || existing.table === '*' || grant.table === existing.table))) continue;
    }
    const last = grants.at(-1);
    if (last !== undefined && grantKey(last) === grantKey(grant) &&
        (last.isPartialRevoke === true) === (grant.isPartialRevoke === true)) {
      grants[grants.length - 1] = { ...grant, withGrantOption: last.withGrantOption || grant.withGrantOption };
    } else {
      grants.push(grant);
    }
  }
  return grants;
}

function grantKey(grant: AccessGrant): string {
  return `${grant.privilege}\u0000${grant.database}\u0000${grant.table}`;
}

function privilegeMatches(granted: AccessPrivilege, requested: AccessPrivilege): boolean {
  return granted === 'ALL' || granted === requested ||
    requested === 'SHOW TABLES' && (granted === 'SHOW COLUMNS' || TABLE_PRIVILEGES.has(granted)) ||
    requested === 'SHOW COLUMNS' && TABLE_PRIVILEGES.has(granted) ||
    granted === 'CREATE' && requested.startsWith('CREATE ') ||
    granted === 'DROP' && requested.startsWith('DROP ') ||
    granted === 'SYSTEM' && requested.startsWith('SYSTEM ') ||
    granted === 'ALTER' && requested.startsWith('ALTER ');
}

const TABLE_PRIVILEGES = new Set<AccessPrivilege>([
  'SELECT', 'INSERT', 'CREATE', 'DROP', 'ALTER', 'ALTER SETTINGS', 'OPTIMIZE', 'TRUNCATE',
  'CREATE DICTIONARY', 'DROP DICTIONARY', 'DICTGET',
  ...BACKGROUND_ACTIONS.map((action): AccessPrivilege => `SYSTEM ${action}`),
  'SYSTEM SYNC REPLICA', 'SYSTEM VIEWS',
  'SYSTEM DROP REPLICA', 'SYSTEM RESTART REPLICA', 'SYSTEM RESTORE REPLICA',
]);

function scopeMatches(grant: AccessGrant, database: string, table: string): boolean {
  return (grant.database === '*' || grant.database === database) &&
    (grant.table === '*' || grant.table === table);
}

function collectGrantGroups(state: AccessState, user: StoredUser): readonly (readonly AccessGrant[])[] {
  const groups = [user.grants];
  const queue = [...user.roles];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const name = queue.pop();
    if (name === undefined || seen.has(name)) continue;
    seen.add(name);
    const role = state.roles.find((candidate) => candidate.name === name);
    if (role === undefined) continue;
    groups.push(role.grants);
    queue.push(...role.roles);
  }
  return groups;
}

function roleIncludes(state: AccessState, roleName: string, targetName: string): boolean {
  const queue = [roleName];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const currentName = queue.pop();
    if (currentName === undefined || visited.has(currentName)) continue;
    if (currentName === targetName) return true;
    visited.add(currentName);
    const current = state.roles.find((role) => role.name === currentName);
    if (current !== undefined) queue.push(...current.roles);
  }
  return false;
}

function validateAccessState(value: unknown): AccessState {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid access catalog');
  const state = value as Partial<AccessState>;
  if (state.formatVersion !== 1 || !Array.isArray(state.users) || !Array.isArray(state.roles)) {
    throw new Error('Invalid access catalog');
  }
  const roles = state.roles.map((role) => {
    if (typeof role !== 'object' || role === null) throw new Error('Invalid access role');
    return validateStoredEntity(role as StoredRole, true) as StoredRole;
  });
  const users = state.users.map((user) => {
    if (typeof user !== 'object' || user === null || typeof user.administrator !== 'boolean') {
      throw new Error('Invalid access user');
    }
    const validated = validateStoredEntity(user as StoredUser, false) as StoredUser;
    if (
      (validated.passwordSalt === undefined) !== (validated.passwordHash === undefined) ||
      validated.passwordSalt !== undefined &&
        (!/^[0-9a-f]{32}$/i.test(validated.passwordSalt) || !/^[0-9a-f]{128}$/i.test(validated.passwordHash!))
    ) throw new Error(`Invalid password data for user ${validated.name}`);
    return validated;
  });
  if (new Set(users.map((user) => user.name)).size !== users.length ||
      new Set(roles.map((role) => role.name)).size !== roles.length ||
      users.some((user) => roles.some((role) => role.name === user.name))) {
    throw new Error('Duplicate access entity name');
  }
  const roleNames = new Set(roles.map((role) => role.name));
  for (const entity of [...users, ...roles]) {
    if (entity.roles.some((role) => !roleNames.has(role))) throw new Error(`Unknown assigned role on ${entity.name}`);
  }
  if (!users.some((user) => user.name === DEFAULT_ACCESS_USERNAME && user.administrator)) {
    throw new Error('Access catalog must contain the administrator default user');
  }
  return { formatVersion: 1, users, roles };
}

function validateStoredEntity<T extends StoredUser | StoredRole>(value: T, roleEntity: boolean): T {
  const entity = value as T & {
    readonly name?: unknown;
    readonly id?: unknown;
    readonly roles?: unknown;
    readonly grants?: unknown;
  };
  if (
    typeof entity.name !== 'string' || entity.id !== undefined && typeof entity.id !== 'string' ||
    typeof entity.roles === 'undefined' || !Array.isArray(entity.roles) ||
    !entity.roles.every((role) => typeof role === 'string') || !Array.isArray(entity.grants)
  ) throw new Error(`Invalid access ${roleEntity ? 'role' : 'user'}`);
  validateIdentifier(entity.name);
  const grants = entity.grants.map((grant) => {
    if (typeof grant !== 'object' || grant === null) throw new Error(`Invalid grant on ${entity.name}`);
    const access = grant as Partial<AccessGrant>;
    const validPrivileges: readonly AccessPrivilege[] = [...CONCRETE_PRIVILEGES, 'SYSTEM', 'ALL'];
    if (
      !validPrivileges.includes(access.privilege as AccessPrivilege) ||
      typeof access.database !== 'string' || typeof access.table !== 'string' ||
      typeof access.withGrantOption !== 'boolean' ||
      access.isPartialRevoke !== undefined && typeof access.isPartialRevoke !== 'boolean'
    ) throw new Error(`Invalid grant on ${entity.name}`);
    if (access.database !== '*') validateIdentifier(access.database);
    if (access.table !== '*') validateIdentifier(access.table);
    return access as AccessGrant;
  });
  return { ...value, id: typeof entity.id === 'string' ? entity.id : randomUUID(), roles: [...entity.roles], grants };
}

function createInitialAccessState(): AccessState {
  return {
    formatVersion: 1,
    users: [{
      name: DEFAULT_ACCESS_USERNAME,
      id: randomUUID(),
      administrator: true,
      roles: [],
      grants: [],
    }],
    roles: [],
  };
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
