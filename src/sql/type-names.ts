/** Type names that ClickHouse accepts in any case, and the type that each one stands for. */
const ALIASES: Readonly<Record<string, readonly string[]>> = {
  Bool: ['BOOL', 'BOOLEAN'],
  DateTime: ['TIMESTAMP'],
  Decimal: ['DEC', 'FIXED', 'NUMERIC'],
  Enum: ['ENUM'],
  FixedString: ['BINARY'],
  Float32: ['FLOAT', 'REAL', 'SINGLE'],
  Float64: ['DOUBLE', 'DOUBLE PRECISION'],
  IPv4: ['INET4'],
  IPv6: ['INET6'],
  Int16: ['SMALLINT', 'SMALLINT SIGNED'],
  Int32: ['INT', 'INT SIGNED', 'INTEGER', 'INTEGER SIGNED', 'MEDIUMINT', 'MEDIUMINT SIGNED'],
  Int64: ['BIGINT', 'BIGINT SIGNED', 'SIGNED'],
  Int8: ['BYTE', 'INT1', 'INT1 SIGNED', 'TINYINT', 'TINYINT SIGNED'],
  String: ['BINARY LARGE OBJECT', 'BINARY VARYING', 'BLOB', 'BYTEA', 'CHAR', 'CHAR LARGE OBJECT', 'CHAR VARYING',
    'CHARACTER', 'CHARACTER LARGE OBJECT', 'CHARACTER VARYING', 'CLOB', 'LONGBLOB', 'LONGTEXT', 'MEDIUMBLOB',
    'MEDIUMTEXT', 'NATIONAL CHAR', 'NATIONAL CHAR VARYING', 'NATIONAL CHARACTER', 'NATIONAL CHARACTER LARGE OBJECT',
    'NATIONAL CHARACTER VARYING', 'NCHAR', 'NCHAR LARGE OBJECT', 'NCHAR VARYING', 'NVARCHAR', 'TEXT', 'TINYBLOB',
    'TINYTEXT', 'VARBINARY', 'VARCHAR', 'VARCHAR2'],
  UInt16: ['SMALLINT UNSIGNED', 'YEAR'],
  UInt32: ['INT UNSIGNED', 'INTEGER UNSIGNED', 'MEDIUMINT UNSIGNED'],
  UInt64: ['BIGINT UNSIGNED', 'BIT', 'SET', 'UNSIGNED'],
  UInt8: ['INT1 UNSIGNED', 'TINYINT UNSIGNED'],
};

const ANY_CASE = ['Array', 'Bool', 'Date', 'Date32', 'DateTime', 'DateTime32', 'DateTime64', 'Decimal', 'Decimal32', 'Decimal64',
  'Decimal128', 'Decimal256', 'Enum', 'Enum8', 'Enum16', 'JSON', 'Map', 'Time', 'Time64'];

const FAMILIES: ReadonlyMap<string, string> = new Map([
  ...ANY_CASE.map((name) => [name.toUpperCase(), name] as const),
  ...Object.entries(ALIASES).flatMap(([family, names]) => names.map((name) => [name, family] as const)),
]);

const LONGEST_NAME = Math.max(...[...FAMILIES.keys()].map((name) => name.split(' ').length));

/** Reads a type name of one or more words. A name that is not known keeps its spelling. */
export function typeFamily(words: readonly string[]): { readonly family: string; readonly length: number } {
  for (let length = Math.min(words.length, LONGEST_NAME); length > 0; length -= 1) {
    const family = FAMILIES.get(words.slice(0, length).join(' ').toUpperCase());
    if (family !== undefined) return { family, length };
  }
  return { family: words[0] ?? '', length: 1 };
}

export const LONGEST_TYPE_NAME = LONGEST_NAME;

/** The unsigned type for a signed one, for names such as INT(11) UNSIGNED. */
export function unsignedFamily(family: string): string | undefined {
  return /^Int(?:8|16|32|64)$/.test(family) ? `U${family}` : undefined;
}

/** Types whose SQL names take a display width or a length that has no effect. */
export function ignoresLength(family: string): boolean {
  return /^(?:U?Int(?:8|16|32|64)|Float32|Float64|String)$/.test(family);
}
