import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

function runReference(sql) {
  return new Promise((resolve, reject) => {
    const child = execFile(reference, ['local', '--max_threads', '1', '--multiquery',
      '--output_format_json_quote_64bit_integers', '0', '--query', sql],
    { timeout: 60_000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.end();
  });
}

async function openEngine(root) {
  const store = new MergeTreeStore(root);
  await store.open();
  return new ClickHouseEngine(store);
}

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-dictionary-'));
  try {
    await action(await openEngine(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function normalize(value) {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

async function compare(setup, query, expected) {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const result = await engine.execute(query);
    assert.deepEqual(normalize(result.rows), expected, query);
    if (reference) {
      const response = JSON.parse(await runReference([...setup, query + ' FORMAT JSON'].join('; ')));
      assert.deepEqual(response.data, expected, query);
      assert.deepEqual(response.meta.map(({ type }) => type), result.columnTypes, query);
    }
  });
}

const setup = [
  'CREATE TABLE src (id UInt64, label String, n UInt32) ENGINE=Memory',
  "INSERT INTO src VALUES (1,'one',10),(2,'two',20),(2,'later',21)",
  "CREATE DICTIONARY d (id UInt64, label String DEFAULT 'unknown', n UInt32 DEFAULT 42) " +
    "PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'src' DB currentDatabase())) LAYOUT(HASHED()) LIFETIME(0)",
];

test('local dictionaries support typed lookups and defaults', async () => {
  await compare(setup, "SELECT dictGet('d','label',1) AS a, dictGet('d','label',9) AS b, " +
    "dictGetOrNull('d','label',9) AS c, dictGetOrDefault('d','n',9,toUInt32(7)) AS e, " +
    "dictHas('d',2) AS f, dictGetString('d','label',2) AS g, dictGetUInt32OrDefault('d','n',9,5) AS h",
  [{ a: 'one', b: 'unknown', c: null, e: 7, f: 1, g: 'two', h: 5 }]);
});

test('dictionary tables and tuple attributes use the loaded snapshot', async () => {
  await compare(setup, 'SELECT id,label,n FROM d ORDER BY id',
    [{ id: 1, label: 'one', n: 10 }, { id: 2, label: 'two', n: 20 }]);
  await compare(setup, "SELECT tupleElement(dictGet('d',('label','n'),1),'label') AS a, " +
    "tupleElement(dictGetOrNull('d',('label','n'),9),'n') AS b",
  [{ a: 'one', b: null }]);
});

test('reverse dictionary lookups return matching keys and preserve their types', async () => {
  await compare(setup, "SELECT arraySort(dictGetKeys('d','label','two')) AS two," +
    "dictGetKeys('d','label','later') AS later,dictGetKeys('d','n',10) AS ten",
  [{ two: [2], later: [], ten: [1] }]);
  await compare([
    'CREATE TABLE src (region String,id UInt32,priority Nullable(String)) ENGINE=Memory',
    "INSERT INTO src VALUES ('eu',1,'high'),('us',2,'high'),('eu',3,NULL),('us',4,'low')",
    "CREATE DICTIONARY d (region String,id UInt32,priority Nullable(String)) PRIMARY KEY region,id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(0)",
  ], "SELECT arraySort(dictGetKeys('d','priority','high')) AS high,dictGetKeys('d','priority',NULL) AS nil",
  [{ high: [['eu', 1], ['us', 2]], nil: [] }]);
  await compare([
    'CREATE TABLE src (id UInt32,level UInt8) ENGINE=Memory',
    'INSERT INTO src VALUES (1,0),(2,1),(3,1),(4,2)',
    "CREATE DICTIONARY d (id UInt32,level UInt8) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'src')) " +
      "LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(0)",
  ], "SELECT number AS n,arraySort(dictGetKeys('d','level',number%3)) AS keys FROM numbers(4) " +
    'ORDER BY n SETTINGS max_reverse_dictionary_lookup_cache_size_bytes=0',
  [{ n: 0, keys: [1] }, { n: 1, keys: [2, 3] }, { n: 2, keys: [4] }, { n: 3, keys: [1] }]);
  await compare([
    "CREATE TABLE src (id UInt64,t DateTime64(3,'UTC')) ENGINE=Memory",
    "INSERT INTO src VALUES (1,'1970-01-01 00:00:01.500'),(2,'1970-01-01 00:00:02.500')",
    "CREATE DICTIONARY d (id UInt64,t DateTime64(3,'UTC')) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(HASHED()) LIFETIME(0)",
  ], "SELECT dictGetKeys('d','t',1.5) AS numeric," +
    "dictGetKeys('d','t','1970-01-01 00:00:01.500') AS text," +
    "dictGetKeys('d','t',toDecimal32('2.5',1)) AS decimal", [{ numeric: [1], text: [1], decimal: [2] }]);
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    for (const sql of ["SELECT dictGetKeys('d','id',1)", "SELECT dictGetKeys('d','missing',1)",
      "SELECT dictGetKeys('d','n',1.5)", "SELECT dictGetKeys('d','n',NULL)"]) {
      await assert.rejects(engine.execute(sql), undefined, sql);
    }
    await engine.execute('CREATE TABLE tuple_src (id UInt64,v Tuple(UInt8,String)) ENGINE=Memory');
    await engine.execute("CREATE DICTIONARY tuple_dict (id UInt64,v Tuple(UInt8,String)) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'tuple_src')) LAYOUT(HASHED()) LIFETIME(0)");
    await assert.rejects(engine.execute("SELECT dictHas('tuple_dict',1)"), /Unknown dictionary attribute type/);
  });
});

test('complex dictionary keys and source queries are supported', async () => {
  await compare([
    'CREATE TABLE src (region String, id UInt32, label String) ENGINE=Memory',
    "INSERT INTO src VALUES ('eu',1,'first'),('us',1,'second')",
    "CREATE DICTIONARY d (region String, id UInt32, label String) PRIMARY KEY region,id " +
      "SOURCE(CLICKHOUSE(QUERY 'SELECT region,id,label FROM src')) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 0 MAX 0)",
  ], "SELECT dictGet('d','label',('eu',1)) AS a, dictHas('d',('us',toUInt64(1))) AS b, " +
    "dictGetOrNull('d','label',('xx',1)) AS c",
  [{ a: 'first', b: 1, c: null }]);
});

test('hierarchical dictionaries return ancestors, roots and descendants', async () => {
  const hierarchy = [
    'CREATE TABLE src (id UInt64, parent Nullable(UInt64)) ENGINE=Memory',
    'INSERT INTO src VALUES (1,NULL),(2,1),(3,1),(4,2),(5,99)',
    "CREATE DICTIONARY tree (id UInt64,parent Nullable(UInt64) HIERARCHICAL) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(HASHED()) LIFETIME(0)",
  ];
  await compare(hierarchy, "SELECT id,dictGetHierarchy('tree',id) AS h,dictGetRoot('tree',id) AS r," +
    "dictIsIn('tree',id,1) AS i,arraySort(dictGetChildren('tree',id)) AS c," +
    "arraySort(dictGetDescendants('tree',id)) AS d,arraySort(dictGetDescendants('tree',id,2)) AS d2 " +
    'FROM src ORDER BY id', [
    { id: 1, h: [1], r: 1, i: 1, c: [2, 3], d: [2, 3, 4], d2: [4] },
    { id: 2, h: [2, 1], r: 1, i: 1, c: [4], d: [4], d2: [] },
    { id: 3, h: [3, 1], r: 1, i: 1, c: [], d: [], d2: [] },
    { id: 4, h: [4, 2, 1], r: 1, i: 1, c: [], d: [], d2: [] },
    { id: 5, h: [5, 99], r: 99, i: 0, c: [], d: [], d2: [] },
  ]);
  await compare(hierarchy, "SELECT dictGetHierarchy('tree',99) AS h,dictGetRoot('tree',99) AS r," +
    "dictIsIn('tree',99,99) AS i,dictGetChildren('tree',99) AS c," +
    "dictGetDescendants('tree',99,1) AS d", [{ h: [], r: 0, i: 0, c: [5], d: [5] }]);
});

test('hierarchy defaults, nullable keys, cycles and metadata follow dictionary semantics', async () => {
  const hierarchy = [
    'CREATE TABLE src (id UInt64, parent UInt64) ENGINE=Memory',
    'INSERT INTO src VALUES (1,99),(2,1),(6,6),(7,8),(8,7)',
    "CREATE DICTIONARY tree (id UInt64,parent UInt64 DEFAULT 99 HIERARCHICAL INJECTIVE) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(HASHED()) LIFETIME(0)",
  ];
  await compare(hierarchy, "SELECT dictGetHierarchy('tree',2) AS h,dictGetRoot('tree',2) AS r," +
    "dictGetChildren('tree',99) AS c,dictGetHierarchy('tree',6) AS cycle," +
    "dictGetHierarchy('tree',CAST(NULL,'Nullable(UInt64)')) AS n," +
    "dictGetRoot('tree',CAST(NULL,'Nullable(UInt64)')) AS nr,dictIsIn('tree',1,NULL) AS ni",
  [{ h: [2, 1], r: 1, c: [1], cycle: [6], n: [], nr: null, ni: null }]);
  await withEngine(async (engine) => {
    for (const sql of hierarchy) await engine.execute(sql);
    const statement = (await engine.execute('SHOW CREATE DICTIONARY tree')).rows[0].statement;
    assert.match(statement, /DEFAULT 99 HIERARCHICAL INJECTIVE/);
    await engine.execute(statement.replace('CREATE DICTIONARY', 'CREATE OR REPLACE DICTIONARY'));
    await assert.rejects(engine.execute("SELECT dictGetDescendants('tree',1,-1)"));
    await assert.rejects(engine.execute("SELECT dictGetDescendants('tree',1,1.5)"));
    await assert.rejects(engine.execute("SELECT dictGetHierarchy('tree',-1)"));
    await assert.rejects(engine.execute("SELECT dictGetHierarchy('d',1)"));
  });
});

test('range dictionaries resolve overlaps and open bounds', async () => {
  const ranges = [
    'CREATE TABLE src (id UInt64,a Nullable(Int32),b Nullable(Int32),v String) ENGINE=Memory',
    "INSERT INTO src VALUES (1,1,5,'a'),(1,3,8,'b'),(1,3,6,'c'),(1,3,6,'dup')," +
      "(1,9,7,'invalid'),(2,NULL,4,'left'),(2,5,NULL,'right'),(3,NULL,NULL,'all')",
    "CREATE DICTIONARY d (id UInt64,a Nullable(Int32),b Nullable(Int32),v String) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(RANGE_HASHED()) RANGE(MIN a MAX b) LIFETIME(0)",
    "CREATE DICTIONARY largest (id UInt64,a Nullable(Int32),b Nullable(Int32),v String) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(RANGE_HASHED(RANGE_LOOKUP_STRATEGY 'max')) RANGE(MIN a MAX b) LIFETIME(0)",
  ];
  await compare(ranges, "SELECT dictGet('d','v',1,4) AS a,dictGet('d','v',1,6) AS c," +
    "dictGet('largest','v',1,4) AS b,dictHas('d',1,9) AS missing," +
    "dictGetOrDefault('d','v',1,9,'fallback') AS fallback,dictGetOrNull('d','v',1,9) AS nil," +
    "dictGetString('d','v',2,-100) AS left,dictGet('d','v',2,100) AS right,dictGet('d','v',3,0) AS all",
  [{ a: 'a', c: 'c', b: 'b', missing: 0, fallback: 'fallback', nil: null, left: 'left', right: 'right', all: 'all' }]);
  await compare(ranges, 'SELECT id,a,b,v FROM d ORDER BY id,a,b,v', [
    { id: 1, a: 1, b: 5, v: 'a' }, { id: 1, a: 3, b: 6, v: 'c' },
    { id: 1, a: 3, b: 6, v: 'dup' }, { id: 1, a: 3, b: 8, v: 'b' },
    { id: 1, a: 9, b: 7, v: 'invalid' }, { id: 2, a: -2147483648, b: 4, v: 'left' },
    { id: 2, a: 5, b: 2147483647, v: 'right' }, { id: 3, a: -2147483648, b: 2147483647, v: 'all' },
  ]);
  await withEngine(async (engine) => {
    for (const sql of ranges) await engine.execute(sql);
    await assert.rejects(engine.execute("SELECT dictGet('d','a',1,4)"));
    await assert.rejects(engine.execute("SELECT dictGet('d','v',1)"));
    await assert.rejects(engine.execute("SELECT dictGet('d','v',1,'4')"));
    await assert.rejects(engine.execute("SELECT dictGet('d','v',1,4.5)"));
    const statement = (await engine.execute('SHOW CREATE DICTIONARY largest')).rows[0].statement;
    assert.match(statement, /RANGE_LOOKUP_STRATEGY 'max'/);
    assert.match(statement, /RANGE\(MIN a MAX b\)/);
    await engine.execute(statement.replace('CREATE DICTIONARY', 'CREATE OR REPLACE DICTIONARY'));
    assert.deepEqual((await engine.execute("SELECT dictGet('largest','v',1,4) AS v")).rows, [{ v: 'b' }]);
  });
});

test('range dictionaries support complex keys, dates and closed null bounds', async () => {
  await compare([
    'CREATE TABLE src (region String,id UInt32,a Date,b Date,v String) ENGINE=Memory',
    "INSERT INTO src VALUES ('eu',1,'2024-01-01','2024-01-31','jan'),('eu',1,'2024-02-01','2024-02-29','feb')",
    "CREATE DICTIONARY d (region String,id UInt32,a Date,b Date,v String) PRIMARY KEY region,id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(COMPLEX_KEY_RANGE_HASHED()) RANGE(MIN a MAX b) LIFETIME(0)",
  ], "SELECT dictGet('d','v',('eu',1),toDate('2024-01-31')) AS jan," +
    "dictGet('d','v',('eu',1),toDate('2024-02-01')) AS feb," +
    "dictHas('d',('us',1),toDate('2024-01-01')) AS missing",
  [{ jan: 'jan', feb: 'feb', missing: 0 }]);
  await compare([
    'CREATE TABLE src (id UInt64,a Nullable(UInt32),b Nullable(UInt32),v String) ENGINE=Memory',
    "INSERT INTO src VALUES (1,NULL,5,'open'),(2,1,5,'closed')",
    "CREATE DICTIONARY d (id UInt64,a Nullable(UInt32),b Nullable(UInt32),v String) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(RANGE_HASHED(CONVERT_NULL_RANGE_BOUND_TO_OPEN 0)) RANGE(MIN a MAX b) LIFETIME(0)",
  ], "SELECT dictHas('d',1,3) AS a,dictHas('d',2,3) AS b", [{ a: 0, b: 1 }]);
});

test('range points preserve decimal and time precision', async () => {
  await compare([
    "CREATE TABLE src (id UInt64,a DateTime64(3,'UTC'),b DateTime64(3,'UTC'),v String) ENGINE=Memory",
    "INSERT INTO src VALUES (1,'1970-01-01 00:00:04.250','1970-01-01 00:00:04.750','match')",
    "CREATE DICTIONARY d (id UInt64,a DateTime64(3,'UTC'),b DateTime64(3,'UTC'),v String) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(RANGE_HASHED()) RANGE(MIN a MAX b) LIFETIME(0)",
  ], "SELECT dictGet('d','v',1,toDecimal32('4.5',1)) AS match,dictHas('d',1,toDecimal32('4.8',1)) AS outside",
  [{ match: 'match', outside: 0 }]);
  await compare([
    'CREATE TABLE src (id UInt64,a Decimal32(2),b Decimal32(2),v String) ENGINE=Memory',
    "INSERT INTO src VALUES (1,'4.25','4.75','match')",
    "CREATE DICTIONARY d (id UInt64,a Decimal32(2),b Decimal32(2),v String) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(RANGE_HASHED()) RANGE(MIN a MAX b) LIFETIME(0)",
  ], "SELECT dictGet('d','v',1,toDateTime64('1970-01-01 00:00:04.500',3,'UTC')) AS match",
  [{ match: 'match' }]);
  await compare([
    'CREATE TABLE src (id UInt64,a Nullable(Float64),b Nullable(Float64),v String) ENGINE=Memory',
    "INSERT INTO src VALUES (1,NULL,NULL,'open')",
    "CREATE DICTIONARY d (id UInt64,a Nullable(Float64),b Nullable(Float64),v String) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(RANGE_HASHED()) RANGE(MIN a MAX b) LIFETIME(0)",
  ], "SELECT dictHas('d',1,toFloat64(-1)) AS negative,dictHas('d',1,toFloat64(0)) AS zero," +
    "dictHas('d',1,toFloat64(1)) AS positive", [{ negative: 0, zero: 0, positive: 1 }]);
});

test('flat and complex single-key layouts support typed lookups', async () => {
  await compare([
    'CREATE TABLE src (id UInt32, label String) ENGINE=Memory',
    "INSERT INTO src VALUES (1,'one'),(2,'two')",
    "CREATE DICTIONARY d (id UInt32,label String) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(FLAT(MAX_ARRAY_SIZE 100)) LIFETIME(0)",
  ], "SELECT dictGet('d','label',1) AS a,dictHas('d',toUInt64(4294967297)) AS b," +
    "dictGetOrDefault('d','label',3,'missing') AS c",
  [{ a: 'one', b: 0, c: 'missing' }]);
  await compare([
    'CREATE TABLE src (id String, label String) ENGINE=Memory',
    "INSERT INTO src VALUES ('a','one'),('b','two')",
    "CREATE DICTIONARY d (id String,label String) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(HASHED_ARRAY()) LIFETIME(0)",
  ], "SELECT dictGet('d','label','a') AS a,dictHas('d',tuple('b')) AS b,dictHas('d','c') AS c",
  [{ a: 'one', b: 1, c: 0 }]);
});

test('dictionary lookups work in expressions, writes and mutations', async () => {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    await engine.execute('CREATE TABLE target (id UInt64, label String) ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO target VALUES (1,dictGet('d','label',1)),(2,dictGet('d','label',2))");
    await engine.execute("ALTER TABLE target UPDATE label=dictGet('d','label',2) WHERE id=1 SETTINGS mutations_sync=1");
    assert.deepEqual((await engine.execute('SELECT label FROM target ORDER BY id')).rows,
      [{ label: 'two' }, { label: 'two' }]);
    assert.deepEqual((await engine.execute("SELECT id FROM target WHERE dictHas('d',id) ORDER BY id")).rows,
      [{ id: 1n }, { id: 2n }]);
    await assert.rejects(engine.execute("SELECT dictGetOrDefault('d','n',1,'bad')"));
    await assert.rejects(engine.execute("SELECT dictGetUInt64('d','n',1)"));
    await assert.rejects(engine.execute("SELECT dictHas('d',[1])"));
    await assert.rejects(engine.execute("SELECT dictHas('d',-1)"));
  });
});

test('dictionaries load lazily, reload, replace and survive reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE src (id UInt64, label String) ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO src VALUES (1,'first')");
    const create = "CREATE DICTIONARY d (id UInt64,label String DEFAULT 'missing') PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'src')) LAYOUT(HASHED()) LIFETIME(0)";
    await engine.execute(create);
    const lookup = "SELECT dictGet('d','label',1) AS label";
    assert.deepEqual((await engine.execute(lookup)).rows, [{ label: 'first' }]);
    await engine.execute("INSERT INTO src VALUES (2,'second')");
    assert.deepEqual((await engine.execute("SELECT dictHas('d',2) AS found")).rows, [{ found: 0 }]);
    await engine.execute('SYSTEM RELOAD DICTIONARY d');
    assert.deepEqual((await engine.execute("SELECT dictHas('d',2) AS found")).rows, [{ found: 1 }]);
    const reopened = await openEngine(root);
    assert.deepEqual((await reopened.execute(lookup)).rows, [{ label: 'first' }]);
    await reopened.execute('RENAME TABLE d TO renamed');
    assert.deepEqual((await reopened.execute("SELECT dictGet('renamed','label',2) AS label")).rows, [{ label: 'second' }]);
    await reopened.execute(create.replace('CREATE DICTIONARY d', 'CREATE OR REPLACE DICTIONARY renamed')
      .replace("DEFAULT 'missing'", "DEFAULT 'new'"));
    assert.deepEqual((await reopened.execute("SELECT dictGet('renamed','label',9) AS label")).rows, [{ label: 'new' }]);
    await reopened.execute('DROP DICTIONARY renamed');
    await assert.rejects(reopened.execute("SELECT dictHas('renamed',1)"));
  });
});

test('dictionary access uses the dictionary and source privileges separately', async () => {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    await engine.execute("CREATE USER reader IDENTIFIED BY 'password'");
    const lookup = "SELECT dictGet('d','label',1) AS label";
    await assert.rejects(engine.execute(lookup, { currentUser: 'reader' }), /DICTGET/);
    await engine.execute('GRANT dictGet ON default.d TO reader');
    assert.deepEqual((await engine.execute(lookup, { currentUser: 'reader' })).rows, [{ label: 'one' }]);
    await assert.rejects(engine.execute('SELECT * FROM d', { currentUser: 'reader' }), /SELECT/);
    await assert.rejects(engine.execute('SYSTEM RELOAD DICTIONARY d', { currentUser: 'reader' }), /SYSTEM RELOAD/);
    await engine.execute('GRANT SELECT ON default.d TO reader');
    assert.deepEqual(normalize((await engine.execute('SELECT id FROM d ORDER BY id', { currentUser: 'reader' })).rows),
      [{ id: 1 }, { id: 2 }]);
  });
});

test('dictionary metadata, failures and read-only operations are visible', async () => {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    assert.deepEqual((await engine.execute('SHOW DICTIONARIES')).rows, [{ name: 'd' }]);
    assert.deepEqual((await engine.execute("SELECT name,status FROM system.dictionaries WHERE name='d'")).rows,
      [{ name: 'd', status: 'NOT_LOADED' }]);
    await engine.execute("SELECT dictHas('d',1)");
    assert.deepEqual((await engine.execute("SELECT name,status,type,element_count FROM system.dictionaries WHERE name='d'")).rows,
      [{ name: 'd', status: 'LOADED', type: 'Hashed', element_count: 2n }]);
    assert.match((await engine.execute('SHOW CREATE DICTIONARY d')).rows[0].statement, /^CREATE DICTIONARY default\.d/);
    for (const sql of ['DROP TABLE d', 'TRUNCATE TABLE d', "INSERT INTO d VALUES (3,'x',1)",
      'ALTER TABLE d ADD COLUMN x UInt8', 'OPTIMIZE TABLE d']) await assert.rejects(engine.execute(sql), undefined, sql);
    await engine.execute("CREATE DICTIONARY broken (id UInt64,v String) PRIMARY KEY id " +
      "SOURCE(CLICKHOUSE(TABLE 'missing')) LAYOUT(HASHED()) LIFETIME(0)");
    await assert.rejects(engine.execute("SELECT dictHas('broken',1)"));
    const failure = await engine.execute("SELECT status,error_count,last_exception FROM system.dictionaries WHERE name='broken'");
    assert.equal(failure.rows[0].status, 'FAILED');
    assert.equal(failure.rows[0].error_count, 1n);
    assert.ok(failure.rows[0].last_exception.length > 0);
  });
});

test('circular dictionary sources fail without blocking concurrent lookups', async () => {
  await withEngine(async (engine) => {
    for (const [name, source] of [['a', 'b'], ['b', 'a']]) {
      await engine.execute(`CREATE DICTIONARY ${name} (id UInt64,v String) PRIMARY KEY id ` +
        `SOURCE(CLICKHOUSE(TABLE '${source}')) LAYOUT(HASHED()) LIFETIME(0)`);
    }
    const results = await Promise.allSettled([
      engine.execute("SELECT dictHas('a',1)"), engine.execute("SELECT dictHas('b',1)"),
    ]);
    assert.ok(results.every((result) => result.status === 'rejected' && /Circular dictionary/.test(result.reason.message)));
  });
});
