import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, loadClickHouseConfiguration, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-url-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store, options);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function native(sql, check = true, config) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    ...(config === undefined ? [] : ['--config-file', config]), '--query', sql],
  { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  if (check) assert.equal(result.status, 0, result.stderr.toString());
  return result;
}

test('URL functions preserve URL bytes and separators', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT domain('https://www.example.com:8443/a?x=1#part') AS host," +
      "domainWithoutWWW('https://www.example.com/a') AS bare," +
      "port('https://www.example.com:8443/a',toUInt16(443)) AS port," +
      "path('https://example.com/a?x=1#part') AS path," +
      "queryString('https://example.com/a?x=1#part') AS query," +
      "extractURLParameter('https://example.com/?x=1&x=2','x') AS first," +
      "cutURLParameter('https://example.com/?x=1&y=2#part','x') AS cut," +
      "encodeURLFormComponent('a b+c') AS encoded,decodeURLFormComponent('a+b%2Bc') AS decoded",
    );
    assert.deepEqual(result.rows[0], {
      host: 'www.example.com', bare: 'example.com', port: 8443, path: '/a', query: 'x=1', first: '1',
      cut: 'https://example.com/?y=2#part', encoded: 'a+b%2Bc', decoded: 'a b+c',
    });
  });
});

test('URL parsing and encoding agree with ClickHouse', { skip: !binary }, async () => {
  const cases = [
    "domain('https://user:pw@www.example.com:443/a')", "domainRFC('http://[2001:db8::1]:8080/a')",
    "domain('http://localhost:80')", "domainRFC('http://user:pw@example.com:80/')",
    "domainWithoutWWW('http://www..example.com')", "domainWithoutWWWRFC('http://www.example.com/')",
    "port('http://example.com:65536',toUInt16(42))", "portRFC('http://[::1]:8080/',toUInt16(42))",
    "protocol('mailto:a@example.com')", "protocol('x:a')", "path('a//b/c?d#e')", "pathFull('a//b/c?d#e')",
    "queryString('x#fragment?key=value')", "queryStringAndFragment('x#fragment')", "fragment('x#one#two')",
    "cutFragment('x?y#z')", "cutQueryString('x?y#z')", "cutQueryStringAndFragment('x#y?z')",
    "cutWWW('https://user@www.example.com/a')", "cutWWW('www.example.com')", "netloc('http://u:p@a.b:42/a')",
    "basename('a\\\\b/c')", "extractURLParameter('x?aa=1&a=2&a=3#z=4','a')",
    "extractURLParameter('x#flag=abc','flag')", "extractURLParameter('x?flag','flag')",
    "cutURLParameter('x?a=1&b=2&c=3#z',['a','c'])", "cutURLParameter('x?a&b=2','a')",
    "extractURLParameterNames('x?a=1&flag#b=2')", "extractURLParameters('x?a=1&flag#b=2')",
    "URLHierarchy('http://a/b//c?d#e')", "URLPathHierarchy('http://a/b//c?d#e')",
    "URLHierarchy('HTTP://a/b')", "URLPathHierarchy('HTTP://a/b')",
    "encodeURLComponent('é /+~')", "decodeURLComponent('%C3%A9+%2B%zz%4')",
    "decodeURLFormComponent('%FF+%2B')", "url_encode('a b+c')", "url_decode('a+b%2Bc')",
    "url_extract_host('http://example.com')", "url_extract_protocol('https://example.com')",
    "domain(toNullable('example.com'))", "domain(toLowCardinality('example.com'))",
    "extractURLParameter('x?a=1',toLowCardinality('a'))", "extractURLParameters(CAST(NULL AS Nullable(String)))",
    "URLHierarchy(toNullable('http://a/b'))", 'domain(NULL)', 'URLHierarchy(NULL)',
    "port('example.com',CAST(NULL AS Nullable(UInt16)))", "cutURLParameter('x?a=1',[])",
    "topLevelDomain('https://www.example.co.uk/')", "topLevelDomain('http://127.0.0.1')",
    "topLevelDomainRFC('http://[::1]')", "firstSignificantSubdomain('https://a.b.co.uk/')",
    "firstSignificantSubdomain('https://a.b.CO.UK/')", "firstSignificantSubdomainRFC('http://[::1]')",
    "cutToFirstSignificantSubdomain('https://www.a.b.co.uk/path')",
    "cutToFirstSignificantSubdomainWithWWWRFC('https://www.example.com/path')",
    "URLHash('http://a/b?c#d')", "URLHash('http://a/b?c#d',0)", "URLHash('http://a/b?c#d',2)",
    "URLHash('http://a/b',toInt8(-1))", "URLHash('http://a/b',toUInt128('18446744073709551616'))",
    "URLHash(toNullable('http://a/b'))", "URLHash('x',toLowCardinality(toUInt8(0)))"
  ];
  await withEngine(async (engine) => {
    for (const expression of cases) {
      const sql = 'SELECT toTypeName(' + expression + ') AS t,' + expression + ' AS v';
      const expected = native(sql + ' FORMAT RowBinary').stdout;
      const actual = await engine.execute(sql);
      assert.deepEqual(encodeRowBinary(actual, 'RowBinary'), expected, expression);
    }
  });
});

test('named suffix lists load from configuration and engine options', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-suffixes-'));
  const config = join(root, 'config.xml');
  try {
    await writeFile(join(root, 'rules.dat'), '// suffix rules\ncom\nco.uk\n*.ck\n!www.ck\n');
    await writeFile(config, '<clickhouse><top_level_domains_path>' + root + '</top_level_domains_path>' +
      '<top_level_domains_lists><example>rules.dat</example></top_level_domains_lists></clickhouse>');
    const configuration = await loadClickHouseConfiguration(config);
    await withEngine(async (engine) => {
      const expressions = [
        "firstSignificantSubdomainCustom('https://a.b.co.uk/','example')",
        "firstSignificantSubdomainCustomRFC('https://a.b.co.uk/','example')",
        "cutToFirstSignificantSubdomainCustom('https://a.b.co.uk/','example')",
        "cutToFirstSignificantSubdomainCustomRFC('https://a.b.ck/','example')",
        "cutToFirstSignificantSubdomainCustomWithWWW('https://www.ck/','example')",
        "cutToFirstSignificantSubdomainCustomWithWWWRFC('https://a.www.ck/','example')",
      ];
      for (const expression of expressions) {
        const sql = 'SELECT toTypeName(' + expression + ') AS t,' + expression + ' AS v';
        const actual = await engine.execute(sql);
        if (binary) assert.deepEqual(encodeRowBinary(actual, 'RowBinary'), native(sql + ' FORMAT RowBinary', true, config).stdout, expression);
      }
      assert.equal((await engine.execute("SELECT firstSignificantSubdomainCustom('a.b.test','extra') AS v")).rows[0].v, 'b');
      await assert.rejects(engine.execute("SELECT firstSignificantSubdomainCustom('a.com','missing')"), /does not exist/);
    }, { configuration, topLevelDomainLists: { extra: ['test'] } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('URL functions validate argument types and constancy', async () => {
  await withEngine(async (engine) => {
    for (const expression of [
      'domain(1)', "domain(toFixedString('abc',3))", "port('a.b',42)",
      "extractURLParameter('x?a=1',toFixedString('a',1))", "cutURLParameter('x?a=1',[1])",
    ]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) assert.notEqual(native('SELECT ' + expression, false).status, 0, expression);
    }
  });
});
