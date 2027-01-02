import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { xxHash32, xxHash64 } from '../dist/storage/xxhash.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-scalars-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('prepared functions agree on types and validate calls even for empty input', async () => {
  await withEngine(async (engine) => {
    const query = 'SELECT left(toString(number + 10), 1) AS prefix, hex(toString(number)) AS encoded, ' +
      'bitAnd(number, 1) AS low, reinterpretAsUInt8(toString(number)) AS byte FROM numbers(2)';
    const description = await engine.execute(`DESCRIBE TABLE (${query})`);
    assert.deepEqual(description.rows.map(({ type }) => type), ['String', 'String', 'UInt64', 'UInt8']);
    assert.deepEqual((await engine.execute(query)).rows, [
      { prefix: '1', encoded: '30', low: 0n, byte: 48 },
      { prefix: '1', encoded: '31', low: 1n, byte: 49 },
    ]);
    for (const count of [0, 2]) {
      await assert.rejects(engine.execute(`SELECT left(42, 1) FROM numbers(${count})`), /left expects a String/);
    }
  });
});

test('Base64 and Unicode normalization preserve bytes and handle invalid input', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT base64Encode('é😀') AS encoded,base64URLEncode(unhex('FBFFEF')) AS url," +
      "base64Decode('w6nwn5iA') AS decoded,tryBase64Decode('!') AS invalid," +
      "tryBase64URLDecode('aGVsbG8') AS hello,normalizeUTF8NFC('é') AS nfc," +
      "hex(normalizeUTF8NFD('é')) AS nfd,normalizeUTF8NFKC('①') AS nfkc," +
      "normalizeUTF8NFKD('①') AS nfkd,base64Encode(CAST(NULL AS Nullable(String))) AS nil",
    );
    assert.deepEqual(result.rows[0], {
      encoded: 'w6nwn5iA', url: '-__v', decoded: 'é😀', invalid: '', hello: 'hello',
      nfc: 'é', nfd: '65CC81', nfkc: '1', nfkd: '1', nil: null,
    });
    await assert.rejects(engine.execute("SELECT base64Decode('!')"));
    await assert.rejects(engine.execute("SELECT normalizeUTF8NFC(unhex('FF'))"));
  });
});

test('Unicode case folding handles expansions, ignorables, and Unicode 17 characters', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT normalizeUTF8NFKCCasefold('Straße K Ａ Σςσ İ') AS folded," +
      "hex(normalizeUTF8NFKCCasefold(unhex('EA9F8E'))) AS unicode17," +
      "hex(normalizeUTF8NFKCCasefold(unhex('41CD8FCC8A'))) AS composed," +
      "normalizeUTF8NFKCCasefold(CAST(NULL AS Nullable(String))) AS nil",
    );
    assert.deepEqual(result.rows[0], { folded: 'strasse k a σσσ i̇', unicode17: 'EA9F8F', composed: 'C3A5', nil: null });
    await assert.rejects(engine.execute("SELECT normalizeUTF8NFKCCasefold(unhex('FF'))"));
  });
});

test('Unicode normalization orders and composes marks consistently across runtimes', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT normalizeUTF8NFC('A\u1add\u030a') AS composed," +
      "normalizeUTF8NFD('a\u1acf\u0327') AS ordered," +
      "normalizeUTF8NFD('각') AS hangul,normalizeUTF8NFKC('ﬃ①') AS compatible," +
      "normalizeUTF8NFKD('각①') AS decomposed,normalizeUTF8NFC('\u0344') AS excluded," +
      "normalizeUTF8NFKCCasefold('A\u1add\u030a') AS folded",
    );
    assert.deepEqual(result.rows[0], {
      composed: 'Å\u1add', ordered: 'a\u0327\u1acf', hangul: '\u1100\u1161\u11a8',
      compatible: 'ffi1', decomposed: '\u1100\u1161\u11a81', excluded: '\u0308\u0301', folded: 'å\u1add',
    });
  });
});

test('RE2 extraction, replacement, splitting, and multi-search use ClickHouse positions', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT extract('id=42','([0-9]+)') AS extracted,extractAll('a12b34','[0-9]+') AS all_values," +
      "match('abc','b.') AS matched,replaceRegexpAll('ab12cd34','[0-9]+','_') AS replaced," +
      "hex(replaceRegexpAll('é','','-')) AS empty_pattern,splitByRegexp('[,:]+','a,,b:c',2) AS split," +
      "multiSearchFirstPosition('ba',['a','b']) AS position,multiSearchFirstIndex('ba',['a','b']) AS index," +
      "multiSearchAllPositionsUTF8('éab',['b','é','x']) AS positions",
    );
    assert.deepEqual(result.rows[0], {
      extracted: '42', all_values: ['12', '34'], matched: 1, replaced: 'ab_cd_',
      empty_pattern: 'C3A9', split: ['a', 'b'], position: 1n, index: 1n, positions: [3n, 1n, 0n],
    });
    await assert.rejects(engine.execute("SELECT match('abc','(?=a)')"));
  });
});

test('IP conversions and ranges retain their address types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT IPv4NumToString(IPv4StringToNum('192.168.1.2')) AS v4,isIPv6String('::1') AS valid," +
      "isIPv4String('256.0.0.1') AS invalid,IPv4StringToNumOrNull('bad') AS missing," +
      "IPv4StringToNumOrDefault('bad') AS fallback,hex(IPv6StringToNum('::1')) AS bytes," +
      "IPv6NumToString(IPv6StringToNum('2001:db8::1')) AS formatted," +
      "toTypeName(IPv4CIDRToRange(toIPv4('192.168.1.2'),24)) AS range_type," +
      "hex(IPv4ToIPv6(toUInt32(2130706433))) AS mapped",
    );
    assert.deepEqual(result.rows[0], {
      v4: '192.168.1.2', valid: 1, invalid: 0, missing: null, fallback: 0,
      bytes: '00000000000000000000000000000001', formatted: '2001:db8::1',
      range_type: 'Tuple(IPv4, IPv4)', mapped: '00000000000000000000FFFF7F000001',
    });
    await assert.rejects(engine.execute('SELECT IPv4ToIPv6(toUInt16(1))'));
  });
});

test('bit operations preserve integer widths, binary strings, and boundaries', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT bitAnd(toUInt16(255),toUInt16(15)) AS masked,bitCount(toInt8(-1)) AS count," +
      "bitHammingDistance(toInt8(-1),toUInt8(0)) AS distance," +
      "bitRotateLeft(toUInt8(129),toUInt8(1)) AS rotated,bitTestAll(7,0,2) AS all_set," +
      "bitPositionsToArray(toUInt16(265)) AS bits,hex(bitSlice('abc',2,7)) AS slice," +
      "hex(bitNot(unhex('00FF'))) AS inverted,toTypeName(bitCount(toUInt256(3))) AS count_type",
    );
    assert.deepEqual(result.rows[0], {
      masked: 15, count: 8, distance: 64, rotated: 3, all_set: 1,
      bits: [0n, 3n, 8n], slice: 'C2', inverted: 'FF00', count_type: 'UInt16',
    });
    await assert.rejects(engine.execute('SELECT bitRotateLeft(toUInt128(1),1)'));
  });
});

test('wide bit shifts and Hamming distances follow ClickHouse argument rules', async () => {
  await withEngine(async (engine) => {
    const max = ((1n << 256n) - 1n).toString();
    const result = await engine.execute(
      "SELECT bitShiftLeft(toUInt128(3),toUInt8(2)) AS shifted," +
      "bitHammingDistance(toUInt128(0),toUInt256('" + max + "')) AS narrow_result," +
      "bitHammingDistance(toUInt256('" + max + "'),toUInt128(0)) AS wide_result," +
      "bitHammingDistance(toInt128(-1),toUInt256(0)) AS signed_result," +
      "toTypeName(bitHammingDistance(toUInt128(0),toUInt256(0))) AS narrow_type," +
      "toTypeName(bitHammingDistance(toUInt256(0),toUInt128(0))) AS wide_type",
    );
    assert.deepEqual(result.rows[0], {
      shifted: 12n, narrow_result: 0, wide_result: 256, signed_result: 0,
      narrow_type: 'UInt8', wide_type: 'UInt16',
    });
    for (const query of [
      'SELECT bitShiftLeft(toUInt8(3),toUInt128(2))',
      'SELECT bitShiftRight(toUInt128(3),toInt256(2))',
      "SELECT bitShiftLeft('abc',toUInt128(2))",
      'SELECT bitHammingDistance(toUInt128(3),toUInt64(2))',
      'SELECT bitHammingDistance(toUInt64(3),toUInt256(2))',
    ]) await assert.rejects(engine.execute(query));
  });
});

test('right shifts use the signed result type before shifting', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT bitShiftRight(toUInt8(129),toInt8(1)) AS same_width," +
      "bitShiftRight(toUInt8(129),toInt16(1)) AS wider," +
      "bitShiftRight(toUInt64('9223372036854775808'),toInt8(1)) AS wide," +
      "bitShiftRight(toUInt8(255),toInt8(8)) AS past_end",
    );
    assert.deepEqual(result.rows[0], { same_width: -64, wider: 64, wide: -4611686018427387904n, past_end: 0 });
  });
});

test('bit shifts and rotations match ClickHouse across signed widths', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const types = ['UInt8', 'Int8', 'UInt64', 'Int64'];
    const expressions = [];
    for (const valueType of types) {
      const width = BigInt(valueType.match(/\d+/)[0]);
      const value = valueType.startsWith('Int') ? -(1n << (width - 1n)) : (1n << width) - 1n;
      for (const shiftType of types) for (const operation of ['bitShiftLeft', 'bitShiftRight', 'bitRotateLeft', 'bitRotateRight']) {
        for (const amount of [0, 1, 7, 8, 63, 64]) {
          expressions.push(`${operation}(to${valueType}('${value}'),to${shiftType}(${amount}))`);
        }
      }
    }
    for (let start = 0; start < expressions.length; start += 24) {
      const batch = expressions.slice(start, start + 24);
      const query = 'SELECT ' + batch.flatMap((expression, index) => [
        `toString(${expression}) AS v${index}`, `toTypeName(${expression}) AS t${index}`,
      ]).join(',');
      const reference = spawnSync(binary, ['local', '--max_threads', '1', '--query', query + ' FORMAT JSONEachRow'],
        { encoding: 'utf8', timeout: 30_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual((await engine.execute(query)).rows[0], JSON.parse(reference.stdout), batch[0]);
    }
  });
});

test('map lookups support values, key/value pairs, LIKE, and nullable patterns', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT mapContainsValue(map('a',1,'b',2),2) AS value," +
      "mapContainsKeyValue(map('a',1,'b',2),'a',2) AS pair," +
      "mapContainsKeyLike(map('abc',1,'xyz',2),'a%') AS key_like," +
      "mapExtractValueLike(map('a','red','b','blue'),'%e%') AS extracted," +
      "mapContainsValue(map('a',CAST(NULL AS Nullable(Int32))),NULL) AS null_value," +
      "mapContainsKeyLike(map('a',1),CAST(NULL AS Nullable(String))) AS null_pattern," +
      "mapExtractKeyLike(map('a',1),CAST(NULL AS Nullable(String))) AS empty_map," +
      "mapExtractKeyLike(map('a',1),NULL) AS null_map",
    );
    assert.deepEqual(result.rows[0], {
      value: 1, pair: 0, key_like: 1, extracted: [['a', 'red'], ['b', 'blue']],
      null_value: 1, null_pattern: null, empty_map: [], null_map: null,
    });
    for (const query of [
      "SELECT mapContainsKeyLike(map('a',1),12)",
      "SELECT mapContainsValueLike(map('a',1),'%')",
      "SELECT mapContainsValue(map('a',1),'1')",
    ]) await assert.rejects(engine.execute(query));
  });
});

test('xxHash matches standard vectors and ClickHouse argument combination', async () => {
  assert.equal(xxHash32(Buffer.alloc(0)).toString(16), '2cc5d05');
  assert.equal(xxHash64(Buffer.alloc(0)).toString(16), 'ef46db3751d8e999');
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT xxHash32('abc') AS h32,xxHash64('abc') AS h64," +
      "toTypeName(xxHash32('abc')) AS t32,toTypeName(xxHash64('abc')) AS t64",
    );
    assert.deepEqual(result.rows[0], { h32: 852579327, h64: 4952883123889572249n, t32: 'UInt32', t64: 'UInt64' });
  });
});

test('xxHash64 matches seeded vectors across block boundaries', () => {
  const vectors = [
    [0, 'ef46db3751d8e999', '98b1582b0977e704'],
    [1, '89ac406afd6cd3b7', 'b7346a42e6032cdd'],
    [3, '27d14179dca4a9ac', 'b0f3c565d96d7c38'],
    [4, '47ce0004db827fe7', '557706da6284de9c'],
    [7, '813e9053ed7f0ec5', '4b32a63efbc5fb80'],
    [8, '994f937925891c3a', '3a7971678687b638'],
    [15, 'feb42668c7a4de77', '54d6e8ae49d83fbb'],
    [16, '3cf3e29ef68dde1e', '8db934c2036decc8'],
    [31, '04dbdfb4b19962b1', '2c8134ca7fee08e7'],
    [32, '4004f5273336aeda', 'ff733d18c68ca501'],
    [33, '337cc32a676e79e1', 'c4af904432827f86'],
    [63, '10cc8f11089342d6', '276c94f57adbd168'],
    [64, '7f158b2b4e5ff147', 'eb1ee959929411d8'],
    [65, '7e6b26e8fd7b7509', '5cb569065b500b5d'],
    [256, 'fed8f5a6e139e9bb', 'd7f84acdef4d563f'],
    [1024, 'b97dc07aaabef61f', '7a48459ee7710810'],
  ];
  for (const [length, zeroSeed, seed42] of vectors) {
    const bytes = Buffer.from(Array.from({ length }, (_, index) => (index * 71 + length * 37) % 256));
    assert.equal(xxHash64(bytes).toString(16).padStart(16, '0'), zeroSeed);
    assert.equal(xxHash64(bytes, 42n).toString(16).padStart(16, '0'), seed42);
  }
});

test('scalar functions agree with the ClickHouse reference', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      "base64Encode(unhex('00FF80'))", "base64URLDecode('aGVsbG8')", "tryBase64Decode('=')",
      "normalizeUTF8NFKC('①')", "hex(normalizeUTF8NFD('é'))", "normalizeUTF8NFKCCasefold('Straße Σςσ')",
      "hex(normalizeUTF8NFKCCasefold(unhex('EA9F8E')))",
      "hex(normalizeUTF8NFKCCasefold(unhex('41E1AB9DCC8A')))", "extract('abc123','([0-9]+)')",
      "replaceRegexpAll('abc123','[0-9]+','x')", "splitByRegexp('[,:]+','a,,b:c',2)",
      "multiSearchAllPositionsUTF8('éab',['b','é','x'])",
      "IPv4NumToString(IPv4StringToNum('127.0.0.1'))", "isIPv6String('2001:db8::1')",
      "hex(IPv6StringToNum('::1'))", "bitShiftLeft(toUInt16(255),toUInt8(4))",
      "bitRotateRight(toUInt8(1),toUInt8(1))", "bitCount(toInt32(-1))",
      "bitShiftRight(toUInt8(129),toInt8(1))", "bitShiftRight(toUInt8(129),toInt16(1))",
      "bitHammingDistance(toUInt128(0),bitNot(toUInt256(0)))", "bitHammingDistance(toUInt256(0),toUInt128(3))",
      "mapContainsValue(map('a',1,'b',2),2)", "mapContainsKeyValue(map('a',1),'a',2)",
      "mapContainsKeyLike(map('abc',1),'a%')", "toString(xxHash64('abc','def'))",
      "toString(xxHash32('abc','def'))", "toString(xxHash64([1,2,3]))",
      "toString(xxHash32('a',[1,2,3],'b'))", "toString(xxHash64('a',[[1,2],[]],'b'))",
      "toString(cityHash64('a',[1,2,3],'b'))", "toString(sipHash64('a',map('x',1),'b'))",
      "toString(toInt128(-12345678901234567890))", "toTypeName(-(9223372036854775809))",
      "mapContains(map('abc',1),toFixedString('abc',4))",
      "mapContainsValue(map('a',toFixedString('red',4)),'red')",
      "mapContainsKeyValue(map(toFixedString('abc',4),toFixedString('red',4)),'abc','red')",
    ];
    const query = 'SELECT ' + expressions.flatMap((expression, index) => [
      expression + ' AS v' + index, 'toTypeName(' + expression + ') AS t' + index,
    ]).join(',');
    const ref = spawnSync(binary, ['local', '--max_threads', '2', '--output_format_json_quote_64bit_integers=0',
      '--query', query + ' FORMAT JSONEachRow'], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(ref.error);
    assert.equal(ref.status, 0, ref.stderr);
    const expected = JSON.parse(ref.stdout);
    const actual = (await engine.execute(query)).rows[0];
    for (let index = 0; index < expressions.length; index++) {
      const value = actual['v' + index];
      const normalized = (x) => typeof x === 'bigint' ? Number(x) : Array.isArray(x) ? x.map(normalized) : x;
      assert.deepEqual(normalized(value), expected['v' + index], expressions[index]);
      assert.equal(actual['t' + index], expected['t' + index], expressions[index]);
    }
  });
});
