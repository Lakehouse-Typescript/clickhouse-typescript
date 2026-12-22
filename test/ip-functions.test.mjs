import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ip-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function native(sql, check = true) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4', '--query', sql],
    { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  if (check) assert.equal(result.status, 0, result.stderr.toString());
  return result;
}

test('IP conversion, masking and ranges use ClickHouse representations', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT cutIPv6(toIPv6('::ffff:192.0.2.123'),0,1) AS masked," +
      "IPv6NumToString(IPv6StringToNum('::192.0.2.1')) AS compatible," +
      "IPv4NumToStringClassC(IPv4StringToNum('192.0.2.1')) AS class_c," +
      "MACNumToString(MACStringToNum('01:23:45:67:89:ab')) AS mac," +
      "isIPAddressInRange('192.0.2.1','192.0.2.0/24') AS in_range," +
      "toIPv4OrDefault('bad',toIPv4('1.2.3.4')) AS fallback",
    );
    assert.equal(result.rows[0].masked, '::ffff:192.0.2.0');
    assert.equal(result.rows[0].compatible, '::192.0.2.1');
    assert.equal(result.rows[0].class_c, '192.0.2.xxx');
    assert.equal(result.rows[0].mac, '01:23:45:67:89:AB');
    assert.equal(result.rows[0].in_range, 1);
    assert.equal(result.rows[0].fallback, '1.2.3.4');
  });
});

test('IP and MAC functions agree with ClickHouse', { skip: !binary }, async () => {
  const cases = [
    "isIPv4String('001.002.003.004')", "isIPv4String('255.0.1.2')", "isIPv6String('::ffff:001.002.003.004')",
    "isIPv6String('::1%eth0')", "isIPv6String('1:2:3:4:5:6:7::8')", "isIPv6String('::1:2:3:4:5:6:7:8')",
    "IPv6NumToString(IPv6StringToNum('::192.0.2.1'))", "IPv6NumToString(IPv6StringToNum('::1.2.3.4'))",
    "IPv6NumToString(IPv6StringToNum('::ffff:192.0.2.1'))", "IPv6StringToNum(toFixedString('::1',16))",
    "IPv6StringToNumOrNull('bad')", "IPv4StringToNumOrDefault('bad')", "IPv4StringToNumOrNull('1.2.3.4')",
    "IPv4NumToString(toUInt8(1))", "IPv4NumToStringClassC(toUInt16(258))", "IPv4ToIPv6(toUInt32(16909060))",
    "cutIPv6(toIPv6('2001:db8:ac10:fe01:feed:babe:cafe:f00d'),2,0)",
    "cutIPv6(toIPv6('::ffff:192.0.2.1'),0,1)", "cutIPv6(IPv6StringToNum('::ffff:192.0.2.1'),0,5)",
    "cutIPv6(toIPv6('2001:db8::1'),16,0)", "cutIPv6(toIPv6('::1'),1,0)",
    "MACStringToNum('01:23:45:67:89:ab')", "MACStringToNum('zz:zz:zz:zz:zz:zz')",
    "MACStringToNum('short')", "MACStringToOUI('12:34:56')", "MACStringToOUI('12-34-56-78-90-ab')",
    "MACNumToString(toUInt64('18446744073709551615'))", "MACStringToNum(toLowCardinality('01:23:45:67:89:ab'))",
    "isIPAddressInRange('192.0.2.1','192.0.2.0/24')", "isIPAddressInRange('192.0.2.1','::ffff:192.0.2.0/120')",
    "isIPAddressInRange(toIPv6('::1'),'::/0')", "isIPAddressInRange(toIPv4('192.0.2.1'),'192.0.2.0/24')",
    "isIPAddressInRange(CAST(NULL AS Nullable(String)),'192.0.2.0/24')",
    "isIPAddressInRange(toLowCardinality('192.0.2.1'),'192.0.2.0/24')",
    "toIPv4OrNull('bad')", "toIPv4OrZero('bad')", "toIPv4OrDefault('bad',toIPv4('1.2.3.4'))",
    "toIPv4OrDefault(toIPv6('::ffff:1.2.3.4'))", "toIPv4OrDefault(toIPv6('::1'),toIPv4('8.8.8.8'))",
    "toIPv6OrNull(toFixedString('::1',16))", "toIPv4OrZero(toFixedString('1.2.3.4',12))",
    "toIPv6OrZero('1.2.3.4')", "toIPv4OrDefault(NULL)", "toIPv4OrNull(toLowCardinality('bad'))",
    "toIPv4OrZero(CAST(NULL AS Nullable(String)))",
    "toIPv4('01.2.3.4')", "toIPv4(toUInt64('4294967297'))", "toIPv4(true)",
    "toIPv6('1.02.3.4')", "toIPv6(toFixedString('::1',16))", "toIPv4(toFixedString('1.2.3.4',16))",
    "toIPv4(toIPv6('::ffff:1.2.3.4'))", "toIPv6(toIPv4('1.2.3.4'))",
    "toIPv4OrNull('01.2.3.4')", "toIPv6OrNull('1.02.3.4')", "toIPv4OrDefault('01.2.3.4')",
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

test('IP functions validate types, prefixes and constant masks', async () => {
  await withEngine(async (engine) => {
    for (const expression of [
      "cutIPv6(toIPv6('::1'),17,0)", "cutIPv6(toIPv6('::1'),0,17)", "cutIPv6('::1',0,0)",
      "cutIPv6(toIPv6('::1'),toUInt16(1),0)", "MACNumToString(1)", "MACStringToNum(1)",
      "isIPAddressInRange('bad','192.0.2.0/24')", "isIPAddressInRange('192.0.2.1','192.0.2.0/33')",
      "isIPAddressInRange(NULL,'192.0.2.0/24')", "toIPv4OrDefault('bad','1.2.3.4')", 'toIPv6OrNull(1)',
      "toIPv4(toIPv6('::1'))", "toIPv6(1)", "toIPv4(toInt32(1))",
    ]) {
      await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
      if (binary) assert.notEqual(native('SELECT ' + expression, false).status, 0, expression);
    }
    await assert.rejects(engine.execute("SELECT cutIPv6(toIPv6('::1'),toUInt8(number),0) FROM numbers(2)"));
  });
});
