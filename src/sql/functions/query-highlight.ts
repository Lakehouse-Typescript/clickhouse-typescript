import { ClickHouseError } from '../../error-definitions.js';
import { checkTies, childNode, isQueryNode, queryParser, sourceText, type QueryNode } from '../query-source.js';
import type { QueryToken } from '../query-tokens.js';

export const HIGHLIGHT_TYPES = [
  'none', 'keyword', 'identifier', 'function', 'alias', 'substitution', 'number', 'string', 'string_escape',
  'string_metacharacter',
] as const;
export type HighlightType = typeof HIGHLIGHT_TYPES[number];

/** A part of the query text. The positions count UTF-16 units. */
export interface Highlight {
  readonly begin: number;
  readonly end: number;
  readonly type: HighlightType;
}

// The keywords of system.keywords. The server marks a phrase of this list as one keyword.
const WORDS = (
  'ABI|ADD|AFTER|AGGREGATE|ALGORITHM|ALIAS|ALL|ALTER|ANALYZE|AND|ANTI|ANY|APPEND|APPLY|ARGUMENTS|AS|ASC|' +
  'ASCENDING|ASOF|ASSUME|AST|ASYNC|AT|ATTACH|AUTO_INCREMENT|AZURE|BACKUP|BCRYPT_HASH|BCRYPT_PASSWORD|BETWEEN|' +
  'BIDIRECTIONAL|BOTH|BOUNDED|BY|CASCADE|CASE|CAST|CENTURY|CHANGE|CHANGEABLE_IN_READONLY|CHANGED|CHAR|' +
  'CHARACTER|CHECK|CLEANUP|CLONE|CLUSTER|CLUSTERS|CN|CODEC|COLLATE|COLUMN|COLUMNS|COMMENT|COMMIT|' +
  'COMPRESSION|CONNECTIONS|CONST|CONSTRAINT|COPY|CREATE|CROSS|CUBE|CURRENT|CURRENTUSER|CURRENT_USER|CURSOR|D|' +
  'DATA|DATABASE|DATABASES|DATE|DAY|DAYS|DD|DEALLOCATE|DECADE|DEDUPLICATE|DEFAULT|DEFINER|DELETE|DESC|' +
  'DESCENDING|DESCRIBE|DETACH|DETERMINISTIC|DICTIONARIES|DICTIONARY|DISK|DISTINCT|DIV|DOUBLE_SHA1_HASH|' +
  'DOUBLE_SHA1_PASSWORD|DOW|DOY|DROP|ELSE|EMPTY|END|ENFORCED|ENGINE|EPHEMERAL|EPOCH|ESCAPE|ESTIMATE|EVENT|' +
  'EVERY|EXCEPT|EXECUTE|EXISTS|EXPLAIN|EXPRESSION|EXTEND|EXTENDED|FALSE|FETCH|FIELDS|FILE|FILTER|FINAL|' +
  'FIRST|FOLLOWING|FOR|FORCE|FOREIGN|FORMAT|FREEZE|FROM|FULL|FULLTEXT|FUNCTION|Files|GLOBAL|GRANT|GRANTEES|' +
  'GRANTS|GRANULARITY|GROUPS|H|HANDLER|HASH|HAVING|HDFS|HH|HIERARCHICAL|HOST|HOUR|HOURS|HTTP|HYPOTHETICAL|' +
  'ID|IDENTIFIED|ILIKE|IN|INCREMENTAL|INDEX|INDEXES|INDICES|INHERIT|INJECTIVE|INNER|INTERPOLATE|INTERSECT|' +
  'INTERVAL|INVISIBLE|INVOKER|IP|IPV4_PREFIX_BITS|IPV6_PREFIX_BITS|ISODOW|ISOYEAR|IS_OBJECT_ID|JOIN|JWT|' +
  'KERBEROS|KEY|KEYS|KILL|KIND|LANGUAGE|LAST|LATERAL|LAYOUT|LDAP|LEADING|LEFT|LEVEL|LIFETIME|LIGHTWEIGHT|' +
  'LIKE|LIMIT|LINEAR|LIST|LIVE|LOCAL|M|MANIFEST|MATCH|MATERIALIZE|MATERIALIZED|MAX|MCS|MEMORY|MERGES|' +
  'METHODS|METRICS|MI|MICROSECOND|MICROSECONDS|MILLENNIUM|MILLISECOND|MILLISECONDS|MIN|MINUTE|MINUTES|MM|MOD|' +
  'MODIFY|MONTH|MONTHS|MOVE|MS|MUTATION|N|NAME|NANOSECOND|NANOSECONDS|NATURAL|NEXT|NONE|NOT|' +
  'NO_AUTHENTICATION|NO_PASSWORD|NS|NULL|NULLS|OFFSET|ON|ONLY|OR|OUTER|OVER|OVERRIDABLE|PART|PARTIAL|' +
  'PARTITION|PARTITIONS|PARTS|PART_MOVE_TO_SHARD|PASTE|PATH|PAUSE|PERMANENTLY|PERMISSIVE|PERSISTENT|PIPELINE|' +
  'PLACING|PLAINTEXT_PASSWORD|PLAN|POPULATE|PRECEDING|PRECISION|PREFIX|PREPARE|PREWHERE|PRIMARY|PRIORITY|' +
  'PROFILE|PROFILES|PROJECTION|PROJECTIONS|PROTOCOL|PULL|Protobuf|Q|QQ|QUALIFY|QUARTER|QUARTERS|QUERY|QUOTA|' +
  'RANDOMIZED|RANGE|READ|READONLY|REALM|RECOMPRESS|RECURSIVE|REFERENCES|REFRESH|REGEXP|REMOVE|RENAME|REPLACE|' +
  'REPLICATED|RESOURCE|RESTORE|RESTRICT|RESTRICTIVE|RESUME|RETURNS|REVOKE|RIGHT|ROLE|ROLLBACK|ROLLUP|ROW|' +
  'ROWS|S|S3|SALT|SAMPLE|SAMPLES|SAN|SCHEME|SCRAM_SHA256_HASH|SCRAM_SHA256_PASSWORD|SECOND|SECONDS|SELECT|' +
  'SEMI|SEQUENTIAL|SERVER|SET|SETTING|SETTINGS|SHA256_HASH|SHA256_PASSWORD|SHOW|SIGNED|SIMPLE|SKIP|SNAPSHOT|' +
  'SOME|SOURCE|SPATIAL|SQL_TSI_DAY|SQL_TSI_HOUR|SQL_TSI_MICROSECOND|SQL_TSI_MILLISECOND|SQL_TSI_MINUTE|' +
  'SQL_TSI_MONTH|SQL_TSI_NANOSECOND|SQL_TSI_QUARTER|SQL_TSI_SECOND|SQL_TSI_WEEK|SQL_TSI_YEAR|SS|SSH_KEY|' +
  'SSL_CERTIFICATE|STALENESS|STATISTICS|STEP|STORAGE|STREAM|STRICT|SUBPARTITION|SUBPARTITIONS|SUSPEND|SYNC|' +
  'SYNTAX|SYSTEM|TABLE|TABLES|TAG|TAGS|TEMPORARY|TEST|THEN|TIMESTAMP|TIMEZONE_HOUR|TIMEZONE_MINUTE|TO|TOP|' +
  'TOTALS|TRAILING|TRANSACTION|TRIGGER|TRUE|TRUNCATE|TTL|TYPE|TYPEOF|UNBOUNDED|UNDROP|UNFREEZE|UNION|UNIQUE|' +
  'UNORDERED|UNSIGNED|UNTIL|UPDATE|URL|USE|USING|UUID|VALUES|VARYING|VIEW|VISIBLE|WATERMARK|WEEK|WEEKS|' +
  'WHATIF|WHEN|WHERE|WINDOW|WITH|WITH_ITEMINDEX|WK|WORKLOAD|WRITABLE|WRITE|WW|YEAR|YEARS|YY|YYYY|ZKPATH|' +
  'bagexpansion|base_backup|cluster_host_ids'
).split('|');

const PHRASES = (
  'ADD COLUMN|ADD CONSTRAINT|ADD ENUM VALUES|ADD INDEX|ADD PROJECTION|ADD STATISTICS|ADMIN OPTION FOR|' +
  'ALL PROFILES|ALL SETTINGS|ALTER COLUMN|ALTER DATABASE|ALTER MASKING POLICY|ALTER POLICY|ALTER PROFILE|' +
  'ALTER PROFILES|ALTER QUOTA|ALTER ROLE|ALTER ROW POLICY|ALTER SETTINGS PROFILE|ALTER TABLE|ALTER TEMPORARY TABLE|' +
  'ALTER USER|AND STDOUT|APPLY DELETED MASK|APPLY PATCHES|ARRAY JOIN|AT TIME ZONE|ATTACH MASKING POLICY|' +
  'ATTACH PART|ATTACH PARTITION|ATTACH POLICY|ATTACH PROFILE|ATTACH QUOTA|ATTACH ROLE|ATTACH ROW POLICY|' +
  'ATTACH SETTINGS PROFILE|ATTACH USER|BEGIN TRANSACTION|CHAR VARYING|CHARACTER LARGE OBJECT|CHARACTER VARYING|' +
  'CHECK ALL TABLES|CHECK DATABASE|CHECK GRANT|CHECK TABLE|CLEAR COLUMN|CLEAR INDEX|CLEAR PROJECTION|' +
  'CLEAR STATISTICS|CLONE AS|COMMENT COLUMN|CREATE MASKING POLICY|CREATE POLICY|CREATE PROFILE|CREATE QUOTA|' +
  'CREATE ROLE|CREATE ROW POLICY|CREATE SETTINGS PROFILE|CREATE TABLE|CREATE TEMPORARY TABLE|CREATE TOKEN|' +
  'CREATE USER|CURRENT GRANTS|CURRENT QUOTA|CURRENT ROLES|CURRENT ROW|CURRENT TRANSACTION|DEFAULT DATABASE|' +
  'DEFAULT ROLE|DEPENDS ON|DETACH PART|DETACH PARTITION|DISTINCT ON|DROP COLUMN|DROP CONSTRAINT|DROP DEFAULT|' +
  'DROP DETACHED PART|DROP DETACHED PARTITION|DROP INDEX|DROP PART|DROP PARTITION|DROP PROJECTION|DROP STATISTICS|' +
  'DROP TABLE|DROP TEMPORARY TABLE|DRY RUN|EMPTY AS|ENABLED ROLES|EXCEPT DATA FROM TABLE|EXCEPT DATA FROM TABLES|' +
  'EXCEPT DATABASE|EXCEPT DATABASES|EXCEPT TABLE|EXCEPT TABLES|EXCHANGE DICTIONARIES|EXCHANGE TABLES|EXECUTE AS|' +
  'EXTERNAL DDL FROM|FETCH PART|FETCH PARTITION|FILESYSTEM CACHE|FILESYSTEM CACHES|FOREIGN KEY|FORGET PARTITION|' +
  'FROM INFILE|FROM SHARD|FROM SNAPSHOT|GLOBAL IN|GLOBAL NOT IN|GRANT OPTION FOR|GROUP BY|GROUPING SETS|' +
  'IDLE TIMEOUT|IF EMPTY|IF EXISTS|IF NOT EXISTS|IGNORE NULLS|IN PARTITION|INNER COLUMNS|INNER UUID|INSERT INTO|' +
  'INTO OUTFILE|IS DISTINCT FROM|IS FALSE|IS NOT DISTINCT FROM|IS NOT FALSE|IS NOT NULL|IS NOT TRUE|' +
  'IS NOT UNKNOWN|IS NULL|IS TRUE|IS UNKNOWN|KEY BY|KEYED BY|LARGE OBJECT|LEFT ARRAY JOIN|LESS THAN|' +
  'MASTER THREAD|MATERIALIZE COLUMN|MATERIALIZE INDEX|MATERIALIZE PROJECTION|MATERIALIZE STATISTICS|MATERIALIZE TTL|' +
  'MEMORY RESERVATION|METRIC FAMILIES|MODIFY COLUMN|MODIFY COMMENT|MODIFY CONSTRAINT|MODIFY DATABASE COMMENT|' +
  'MODIFY DEFINER|MODIFY ORDER BY|MODIFY PROJECTION|MODIFY QUERY|MODIFY REFRESH|MODIFY SAMPLE BY|MODIFY SETTING|' +
  'MODIFY SQL SECURITY|MODIFY STATISTICS|MODIFY TTL|MOVE PART|MOVE PARTITION|NAMED COLLECTION|NO ACTION|NO DELAY|' +
  'NO LIMITS|NOT BETWEEN|NOT IDENTIFIED|NOT ILIKE|NOT IN|NOT KEYED|NOT LIKE|NOT OVERRIDABLE|NOT SIMILAR TO|' +
  'ON DELETE|ON UPDATE|ON VOLUME|OPTIMIZE TABLE|OR REPLACE|ORDER BY|PARALLEL WITH|PARTITION BY|PERIODIC REFRESH|' +
  'PRIMARY KEY|QUERY TREE|RANDOMIZE FOR|RECENT SAMPLES|REMOVE SAMPLE BY|REMOVE TTL|RENAME COLUMN|RENAME DATABASE|' +
  'RENAME DICTIONARY|RENAME TABLE|RENAME TO|REPLACE PARTITION|RESET AUTHENTICATION METHODS TO NEW|RESET SETTING|' +
  'RESPECT NULLS|REWRITE PARTS|SAMPLE BY|SET DEFAULT|SET DEFAULT ROLE|SET FAKE TIME|SET NULL|SET ROLE|' +
  'SET ROLE DEFAULT|SET TRANSACTION SNAPSHOT|SHOW ACCESS|SHOW CREATE|SHOW ENGINES|SHOW FUNCTIONS|SHOW GRANTS|' +
  'SHOW PRIVILEGES|SHOW PROCESSLIST|SHOW SETTING|SIMILAR TO|SQL SECURITY|START TRANSACTION|SUBPARTITION BY|' +
  'TABLE OVERRIDE|TEMPORARY TABLE|TIME RANGES|TIME ZONE|TO DISK|TO INNER UUID|TO SHARD|TO TABLE|TO VOLUME|' +
  'TRACKING ONLY|UNIQUE KEY|UNLOCK SNAPSHOT|UNSET FAKE TIME|VALID FOR|VALID UNTIL|WITH ADMIN OPTION|WITH CHECK|' +
  'WITH FILL|WITH GRANT OPTION|WITH IMPLICIT|WITH NAME|WITH REPLACE OPTION|WITH SETTINGS|WITH TABLES|WITH TIES|' +
  'WORKER THREAD'
).split('|');

/** The parser reads these phrases word by word. */
const SPLIT_PHRASES = /^(?:(?:CREATE|DROP) (?:TEMPORARY )?TABLE|TEMPORARY TABLE|SHOW CREATE|ALL SETTINGS)$/;
const KEYWORDS = new Set([...WORDS, ...PHRASES.filter((phrase) => !SPLIT_PHRASES.test(phrase))]);
const FIRST_WORDS = new Set([...WORDS, ...PHRASES.map((phrase) => phrase.split(' ', 1)[0]!)]);
const LONGEST_PHRASE = Math.max(...PHRASES.map((phrase) => phrase.split(' ').length));

const LIKE_FUNCTIONS = new Set(['like', 'ilike', 'notLike', 'notILike']);
const REGEXP_FUNCTIONS = new Set([
  'match', 'notMatch', 'extract', 'extractAll', 'extractGroups', 'extractAllGroups', 'countMatches', 'replaceRegexpOne',
  'replaceRegexpAll',
  'REGEXP_REPLACE', 'regexp_replace',
]);
const LIKE_METACHARACTERS = '%_';
const SIMILAR_METACHARACTERS = '%_|()[]?*+{:-}';
const REGEXP_METACHARACTERS = '|()^$.[]?*+{:-';
/** Words before a bracket that start an expression but are not the name of a function. */
const OPERATOR_WORDS = /^(?:not|interval|case|columns)$/i;
const NAMED_NODES = new Set(['WithElement', 'ColumnDeclaration', 'Index', 'Constraint', 'Projection']);

function unsupported(text: string): ClickHouseError {
  return new ClickHouseError('NOT_IMPLEMENTED', `Function highlightQuery does not support ${text}`);
}

class Highlighter {
  private readonly tokens: readonly QueryToken[];
  private readonly partner: ReadonlyMap<number, number>;
  private readonly types = new Map<number, HighlightType>();
  /** Last token of a part with several tokens, by its first token. */
  private readonly lasts = new Map<number, number>();
  private readonly metacharacters = new Map<number, string>();

  constructor(private readonly sql: string) {
    const source = sourceText(sql);
    this.tokens = source.tokens;
    this.partner = source.partner;
  }

  private word(index: number): string {
    const token = this.tokens[index];
    return token === undefined ? '' : this.sql.slice(token.begin, token.end);
  }

  private isBare(index: number, pattern?: RegExp): boolean {
    return this.tokens[index]?.type === 'BareWord' && (pattern === undefined || pattern.test(this.word(index)));
  }

  private isName(index: number): boolean {
    return this.isBare(index) || this.tokens[index]?.type === 'QuotedIdentifier';
  }

  private name(index: number): string {
    const word = this.word(index);
    return this.tokens[index]?.type === 'QuotedIdentifier' ? word.slice(1, -1) : word;
  }

  private range(node: QueryNode): readonly [number, number] | undefined {
    const location = childNode(node.location);
    const begin = Number(childNode(location?.start)?.offset);
    const end = Number(childNode(location?.end)?.offset);
    const first = this.tokens.findIndex((token) => token.begin >= begin);
    const last = this.tokens.findLastIndex((token) => token.end <= end);
    return first < 0 || last < first ? undefined : [first, last];
  }

  private set(index: number, type: HighlightType): void {
    if (!this.types.has(index)) this.types.set(index, type);
  }

  private setSpan(first: number, last: number, type: HighlightType): void {
    this.set(first, type);
    if (last > first) this.lasts.set(first, last);
  }

  /** BY ALL means all columns only if nothing else follows in the list. */
  private isLastItem(index: number): boolean {
    let next = index;
    while (this.isBare(next, /^(?:asc|desc|nulls|first|last)$/i)) next += 1;
    return this.tokens[next]?.type !== 'Comma' && this.tokens[next]?.type !== 'Dot';
  }

  /** Marks all parts of a name. Some nodes start before their name. */
  private markName(node: QueryNode, parts: readonly string[]): void {
    const range = this.range(node);
    if (range === undefined || parts.length === 0) return;
    for (let index = range[0]; index <= range[1]; index += 1) {
      if (!this.isName(index) || this.name(index) !== parts[0] || this.tokens[index - 1]?.type === 'Dot') continue;
      if (this.isBare(index, /^all$/i) && this.isBare(index - 1, /^by$/i) && this.isLastItem(index + 1)) return;
      this.set(index, 'identifier');
      for (let next = index + 1; this.tokens[next]?.type === 'Dot' && this.isName(next + 1); next += 2) {
        this.set(next + 1, 'identifier');
      }
      return;
    }
  }

  private markAlias(node: QueryNode): void {
    const range = this.range(node);
    if (typeof node.alias !== 'string' || range === undefined) return;
    const [first, last] = range;
    if (node.type !== 'TableIdentifier' && last > first && this.isName(last) && this.name(last) === node.alias) {
      this.set(last, 'alias');
      return;
    }
    let index = last + 1;
    while (this.tokens[index]?.type === 'ClosingRoundBracket') index += 1;
    if (this.isBare(index, /^final$/i) && node.type === 'TableIdentifier') index += 1;
    if (this.isBare(index, /^as$/i)) index += 1;
    if (this.isName(index) && this.name(index) === node.alias) this.set(index, 'alias');
  }

  /** Marks the words of a data type. The type of a CAST has no node with a position. */
  private markType(first: number, last: number): void {
    for (let index = first; index <= last; index += 1) {
      if (this.isBare(index, /^aggregatefunction$/i) && this.tokens[index + 3]?.type === 'OpeningRoundBracket') {
        this.set(index + 2, 'function');
      }
      if (this.isBare(index, /^aggregatefunction$/i) && this.tokens[index + 2]?.type === 'Number') this.set(index + 2, 'none');
      if (this.isName(index)) this.set(index, 'identifier');
      const end = this.isBare(index, /^enum(?:8|16)?$/i) ? this.partner.get(index + 1) : undefined;
      while (end !== undefined && index < end) this.set(index += 1, 'none');
    }
  }

  /** Tells if the token is the end of a value, so that a bracket or a minus behind it belongs to that value. */
  private isOperand(index: number): boolean {
    const type = this.tokens[index]?.type ?? '';
    return type === 'BareWord' ? !KEYWORDS.has(this.word(index).toUpperCase()) : /^(?:Closing|Number|String|Quoted)/.test(type);
  }

  /** The parser reads a literal before `::` as plain text. */
  private hideCastLiteral(last: number): void {
    const { type } = this.tokens[last]!;
    if (type === 'Number') {
      // The parser first reads the start of a tuple as an expression in parentheses.
      if (/^Opening(?:Round|Square)Bracket$/.test(this.tokens[last - 1]?.type ?? '') && !this.isOperand(last - 2)) return;
      this.set(last, 'none');
      if (this.tokens[last - 1]?.type === 'Minus' && !this.isOperand(last - 2)) this.set(last - 1, 'none');
      return;
    }
    let first = last;
    let depth = 0;
    let hasComma = type === 'ClosingSquareBracket';
    for (; first >= 0; first -= 1) {
      const item = this.tokens[first]!;
      if (!/^(?:Number|Minus|StringLiteral|Comma|(?:Opening|Closing)(?:Round|Square)Bracket)$/.test(item.type)) return;
      if (item.type === 'Comma') hasComma = true;
      if (item.type.startsWith('Closing')) depth += 1;
      if (item.type.startsWith('Opening')) depth -= 1;
      if (depth === 0) break;
    }
    if (type === 'StringLiteral' || !hasComma || first < 0 || this.isOperand(first - 1)) return;
    for (let index = first; index <= last; index += 1) this.set(index, 'none');
  }

  private markCasts(): void {
    this.tokens.forEach(({ type }, index) => {
      if (type === 'DoubleColon' && index > 0) {
        this.hideCastLiteral(index - 1);
        const bracket = this.tokens[index + 2]?.type === 'OpeningRoundBracket' ? this.partner.get(index + 2) : undefined;
        this.markType(index + 1, bracket ?? index + 1);
      }
      if (!this.isBare(index, /^cast$/i) || this.tokens[index + 1]?.type !== 'OpeningRoundBracket') return;
      const end = this.partner.get(index + 1);
      if (end === undefined) return;
      let as: number | undefined;
      for (let item = index + 2; item < end; item += 1) {
        const bracket = this.tokens[item]!.type === 'OpeningRoundBracket' ? this.partner.get(item) : undefined;
        if (this.isBare(item, /^as$/i)) as = item;
        item = bracket ?? item;
      }
      if (as !== undefined) this.markType(as + 1, end - 1);
    });
  }

  private markFunction(node: QueryNode): void {
    const range = this.range(node);
    if (range === undefined) return;
    const [first] = range;
    const name = String(node.name);
    const isCall = this.tokens[first + 1]?.type === 'OpeningRoundBracket';
    const isQuantifier = this.isBare(first, /^(?:any|all)$/i) && this.isBare(first + 2, /^(?:select|with)$/i);
    if (isCall && !isQuantifier && this.isBare(first) && !OPERATOR_WORDS.test(this.word(first))) this.set(first, 'function');
    if (!isCall && range[1] === first && this.isName(first) && this.name(first) === name) this.set(first, 'identifier');
    const metacharacters = LIKE_FUNCTIONS.has(name) ? LIKE_METACHARACTERS : REGEXP_FUNCTIONS.has(name) ? REGEXP_METACHARACTERS
      : /^(?:s|notS)imilarTo$/.test(name) ? SIMILAR_METACHARACTERS : undefined;
    const pattern = Array.isArray(node.arguments) ? node.arguments[1] as unknown : undefined;
    if (metacharacters === undefined || !isQueryNode(pattern) || pattern.type !== 'Literal') return;
    const literal = this.range(pattern);
    const index = literal === undefined ? -1 : this.tokens.findIndex(({ type }, item) => item >= literal[0] &&
      item <= literal[1] &&
      (type === 'StringLiteral' || type === 'HereDoc'));
    if (index >= 0) this.metacharacters.set(index, metacharacters);
  }

  private markLiteral(node: QueryNode): void {
    const range = this.range(node);
    if (range === undefined) return;
    for (let index = range[0]; index <= range[1]; index += 1) {
      const isNumber = (item: number): boolean => this.tokens[item]?.type === 'Number' ||
        this.isBare(item, /^(?:inf|nan|infinity)$/i);
      if (this.tokens[index]!.type === 'Minus' && isNumber(index + 1)) {
        this.setSpan(index, index + 1, 'number');
        index += 1;
      } else if (this.tokens[index]!.type !== 'Number' && isNumber(index)) {
        this.set(index, 'number');
      }
    }
  }

  private visit(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) this.visit(item);
      return;
    }
    if (!isQueryNode(value)) return;
    this.markAlias(value);
    if (NAMED_NODES.has(value.type ?? '')) this.markName(value, [String(value.name)]);
    switch (value.type) {
      case 'Identifier':
        this.markName(value, Array.isArray(value.name_parts) ? value.name_parts.map(String) : [String(value.name)]);
        break;
      case 'TableIdentifier':
        this.markName(value, [value.database, value.name].filter((part) => typeof part === 'string'));
        break;
      case 'Function':
        this.markFunction(value);
        break;
      case 'Literal':
        this.markLiteral(value);
        break;
      case 'QueryParameter': {
        const range = this.range(value);
        const first = range === undefined ? -1 : this.tokens.findIndex(({ type }, index) => index >= range[0] &&
          type === 'OpeningCurlyBrace');
        const last = this.tokens.findIndex(({ type }, index) => index > first && type === 'ClosingCurlyBrace');
        if (first >= 0 && last > first) {
          this.setSpan(first, last, this.isBare(last - 1, /^identifier$/i) ? 'identifier' : 'substitution');
        }
        break;
      }
      case 'ColumnsReplaceTransformer::Replacement': {
        const range = this.range(value);
        if (range !== undefined && this.isBare(range[1] + 1, /^as$/i)) this.set(range[1] + 2, 'identifier');
        break;
      }
      case 'Assignment':
      case 'DictionaryAttributeDeclaration': {
        // The position starts behind the name.
        const first = (this.range(value)?.[0] ?? 0) - (value.type === 'Assignment' ? 2 : 1);
        if (this.isName(first)) this.set(first, 'identifier');
        break;
      }
      case 'TupleDataType':
      case 'DataType': {
        const range = this.range(value);
        if (range !== undefined) this.markType(...range);
        break;
      }
      default:
        break;
    }
    for (const [key, item] of Object.entries(value)) {
      if (key !== 'location' && item !== null && typeof item === 'object') this.visit(item);
    }
  }

  private markSettings(first: number): void {
    let index = first;
    while (this.isName(index) && this.tokens[index + 1]?.type === 'Equals') {
      this.set(index, 'identifier');
      let depth = 0;
      if (this.tokens[index + 2]?.type === 'Minus' && this.tokens[index + 3]?.type === 'Number') {
        this.setSpan(index + 2, index + 3, 'number');
      }
      for (index += 2; index < this.tokens.length; index += 1) {
        const { type } = this.tokens[index]!;
        if (type.startsWith('Opening')) depth += 1;
        if (type.startsWith('Closing')) depth -= 1;
        if (type === 'Comma' && depth === 0) break;
      }
      index += 1;
    }
  }

  /** A name that can have arguments, like the name of an engine or a codec. */
  private markDefinition(index: number): void {
    if (this.isName(index)) this.set(index, this.tokens[index + 1]?.type === 'OpeningRoundBracket' ? 'function' : 'identifier');
  }

  private markPath(index: number): void {
    if (!this.isName(index)) return;
    this.set(index, 'identifier');
    if (this.tokens[index + 1]?.type === 'Dot') this.set(index + 2, 'identifier');
  }

  /** A ratio like 1/10. Returns the token behind it. */
  private hideRatio(index: number): number {
    if (this.tokens[index]?.type !== 'Number') return index;
    this.set(index, 'none');
    return this.tokens[index + 1]?.type === 'Slash' ? this.hideRatio(index + 2) : index + 1;
  }

  /** Names that the tree does not give a position. */
  private markOtherNames(): void {
    this.tokens.forEach((_token, index) => {
      if (this.types.has(index) || this.tokens[index - 1]?.type === 'Dot') return;
      const next = index + 1;
      if (this.isBare(index, /^settings?$/i) || index === 0 && this.isBare(index, /^set$/i)) this.markSettings(next);
      if (this.isBare(0, /^explain$/i) && this.tokens[next]?.type === 'Equals' && this.isBare(index)) this.markSettings(index);
      if (this.isBare(index, /^granularity$/i) && this.tokens[next]?.type === 'Number') this.set(next, 'none');
      if (this.isBare(index, /^sample$/i)) {
        this.hideRatio(this.isBare(this.hideRatio(next), /^offset$/i) ? this.hideRatio(next) + 1 : -1);
      }
      if (this.isBare(index, /^engine$/i)) this.markDefinition(this.tokens[next]?.type === 'Equals' ? next + 1 : next);
      const codecs = this.isBare(index, /^codec$/i) ? this.partner.get(next) : undefined;
      for (let item = next + 1; codecs !== undefined && item < codecs; item += 1) this.markDefinition(item);
      if (this.isBare(0, /^rename$/i) && (index === 1 || this.isBare(index, /^to$/i) || this.tokens[index]!.type === 'Comma')) {
        this.markPath(next);
      }
      if (!this.isName(next)) return;
      if (this.isBare(0, /^(?:create|alter)$/i) && this.isBare(index, /^type$/i)) this.markDefinition(next);
      if (this.isBare(0, /^create$/i) && this.isBare(index, /^to$/i)) this.markPath(next);
      if (this.isBare(index, /^(?:window|over|format)$/i)) this.set(next, 'identifier');
      if (this.isBare(index, /^cluster$/i) && this.isBare(index - 1, /^on$/i)) this.set(next, 'identifier');
    });
  }

  private *stringParts(index: number): Generator<Highlight> {
    const { begin, end } = this.tokens[index]!;
    const metacharacters = this.metacharacters.get(index);
    let start = begin;
    let type: HighlightType = 'string';
    let backslashes = 0;
    for (let position = begin; position <= end; position += 1) {
      const character = this.sql[position]!;
      let next: HighlightType = 'string';
      if (character === '\\' && position < end) {
        next = 'string_escape';
        backslashes += 1;
      } else {
        // The string literal and the pattern have their own escapes, so one or two backslashes escape the next character.
        const isEscaped = Math.ceil(backslashes / 2) % 2 === 1;
        if (!isEscaped && metacharacters?.includes(character) === true) next = 'string_metacharacter';
        backslashes = 0;
      }
      if (position < end && next === type) continue;
      if (position > start) yield { begin: start, end: position, type };
      start = position;
      type = next;
    }
  }

  private *keyword(index: number): Generator<Highlight, number> {
    for (let length = LONGEST_PHRASE; length > 0; length -= 1) {
      const last = index + length - 1;
      let phrase = '';
      for (let item = index; item <= last; item += 1) {
        if (!this.isBare(item) || this.types.has(item)) phrase += '\0';
        phrase += `${item === index ? '' : ' '}${this.word(item)}`;
      }
      if (!KEYWORDS.has(phrase.toUpperCase())) continue;
      yield { begin: this.tokens[index]!.begin, end: this.tokens[last]!.end, type: 'keyword' };
      return last;
    }
    throw unsupported(`"${this.word(index)}" in this query`);
  }

  /** Data behind VALUES or a format name is not part of the query. */
  private insertHead(): number {
    if (!this.isBare(0, /^insert$/i)) return this.tokens.length;
    let depth = 0;
    for (let index = 3; index < this.tokens.length; index += 1) {
      const { type } = this.tokens[index]!;
      if (type === 'OpeningRoundBracket') depth += 1;
      else if (type === 'ClosingRoundBracket') depth -= 1;
      if (depth > 0) continue;
      if (this.isBare(index, /^(?:select|with)$/i)) break;
      if (this.isBare(index, /^values$/i)) return index + 1;
      if (this.isBare(index, /^format$/i) && this.tokens[index + 1]?.type !== 'OpeningRoundBracket') return index + 2;
    }
    return this.tokens.length;
  }

  /** The server reads only a part of these queries, or it reads them in another way than the parser package. */
  private checkSyntax(): void {
    this.tokens.forEach(({ type }, index) => {
      if (type === 'OpeningCurlyBrace' && !this.types.has(index)) throw unsupported('map literals');
      if (this.types.has(index) && !this.isBare(index, /^infinity$/i)) return;
      if (this.isBare(index, /^infinity$/i) && this.tokens[index - 1]?.type === 'Minus' || this.isBare(index, /^fetch$/i) ||
          this.isBare(0, /^create$/i) && this.isBare(index, /^uuid$/i) || this.isBare(0, /^show$/i) &&
            this.isBare(index, /^i?like$/i) ||
          this.isBare(index, /^(?:rollup|cube)$/i) && this.tokens[(this.partner.get(index + 1) ?? index) + 1]?.type === 'Comma') {
        throw unsupported(`"${this.word(index)}" in this query`);
      }
    });
  }

  *highlight(): Generator<Highlight> {
    if (this.tokens.length === 0 || this.isBare(0) && !FIRST_WORDS.has(this.word(0).toUpperCase())) return;
    const count = Math.min(this.insertHead(), this.tokens.length);
    const isInsert = (index: number): boolean => this.isBare(index, /^insert$/i);
    if (this.tokens.some(({ type }, index) => type === 'Semicolon' && isInsert(index + 1))) {
      throw unsupported('INSERT behind another query');
    }
    let statements: readonly QueryNode[];
    try {
      statements = queryParser().parse(
        count < this.tokens.length ? this.sql.slice(0, this.tokens[count - 1]!.end) : this.sql,
      ) as unknown as readonly QueryNode[];
    } catch {
      throw unsupported('a query that is not complete, or its syntax');
    }
    checkTies(statements);
    if (isInsert(0) && count === this.tokens.length && statements[0]?.select === undefined &&
        statements[0]?.infile === undefined &&
        !this.isBare(count - 1, /^values$/i)) throw unsupported('a query that is not complete');
    this.markCasts();
    this.visit(statements);
    this.markOtherNames();
    this.checkSyntax();
    for (let index = 0; index < count; index += 1) {
      const token = this.tokens[index]!;
      const type = this.types.get(index);
      if (type === 'none') continue;
      if (type !== undefined) {
        const last = this.lasts.get(index) ?? index;
        yield { begin: token.begin, end: this.tokens[last]!.end, type };
        index = last;
      } else if (token.type === 'Number') {
        yield { begin: token.begin, end: token.end, type: 'number' };
      } else if (token.type === 'StringLiteral' || token.type === 'HereDoc') {
        yield* this.stringParts(index);
      } else if (token.type === 'BareWord') {
        index = yield* this.keyword(index);
      } else if (token.type === 'QuotedIdentifier') {
        throw unsupported(`${this.word(index)} in this query`);
      }
    }
  }
}

/** Finds the parts of a query that a client shows in different colors. */
export function highlightQuery(sql: string): readonly Highlight[] {
  return [...new Highlighter(sql).highlight()];
}
