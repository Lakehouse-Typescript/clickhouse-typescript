import { ClickHouseError } from '../error-definitions.js';
import type { AccessControlStore, AccessGrantInfo } from '../storage/access-control.js';
import { quoteName } from '../storage/quote-name.js';
import type { ShowAccessStatement } from './show-statements.js';

/** The rows of SHOW GRANTS, SHOW CREATE USER and SHOW CREATE ROLE. */
export async function accessTexts(access: AccessControlStore, statement: ShowAccessStatement, currentUser: string): Promise<readonly string[]> {
  const users = new Map((await access.listUsers()).map((user) => [user.name, user]));
  const roles = new Set((await access.listRoles()).map((role) => role.name));
  const { what } = statement;
  const names = statement.names === undefined ? [currentUser] : statement.names.length > 0 ? statement.names :
    what === 'createUser' ? [...users.keys()].sort() : [...roles].sort();
  for (const name of names) {
    if (what === 'createUser' ? !users.has(name) : !roles.has(name) && (what === 'createRole' || !users.has(name))) {
      throw what === 'createUser'
        ? new ClickHouseError('UNKNOWN_USER', `There is no user \`${name}\` in \`user directories\`.`)
        : new ClickHouseError('UNKNOWN_ROLE', `There is no role \`${name}\` in \`user directories\`.`);
    }
  }
  if (what === 'createRole') return names.map((name) => 'CREATE ROLE ' + quoteName(name));
  if (what === 'createUser') {
    return names.map((name) => `CREATE USER ${quoteName(name)} IDENTIFIED WITH ` +
      (users.get(name)!.authenticationType === 'no_password' ? 'no_password' : 'sha256_password'));
  }
  const grants = await access.listGrants();
  return [...new Set(names)].flatMap((name) => users.get(name)?.isAdministrator === true
    ? [`GRANT ALL ON *.* TO ${quoteName(name)} WITH GRANT OPTION`]
    : grantTexts(grants.filter((grant) => grant.grantee === name), quoteName(name)));
}

function grantTexts(grants: readonly AccessGrantInfo[], grantee: string): readonly string[] {
  // Privileges on the same objects belong to one statement.
  const groups = new Map<string, string[]>();
  const roles: string[] = [];
  for (const grant of grants) {
    if (grant.accessType === 'ROLE') {
      roles.push(quoteName(grant.grantedRole!));
      continue;
    }
    const name = (value: string) => value === '*' ? '*' : quoteName(value);
    const scope = `${name(grant.database)}.${name(grant.table)}`;
    const key = grant.isPartialRevoke === true ? `REVOKE|ON ${scope} FROM ${grantee}`
      : `GRANT|ON ${scope} TO ${grantee}${grant.withGrantOption ? ' WITH GRANT OPTION' : ''}`;
    groups.set(key, [...groups.get(key) ?? [], grant.accessType]);
  }
  return [
    ...[...groups].map(([key, privileges]) => {
      const [verb, rest] = key.split('|');
      return `${verb} ${privileges.join(', ')} ${rest}`;
    }),
    ...(roles.length === 0 ? [] : [`GRANT ${roles.join(', ')} TO ${grantee}`]),
  ];
}
