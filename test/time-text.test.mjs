import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const directory = await mkdtemp(join(tmpdir(), 'clickhouse-ts-time-text-'));
  const store = new MergeTreeStore(directory);
  try {
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await store.close?.();
    await rm(directory, { recursive: true, force: true });
  }
}

const literal = (text) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

// The expected values are those of ClickHouse 26.10.
test('times are read from short texts and from numbers', () => withEngine(async (engine) => {
  const value = async (format, type, text) =>
    (await engine.execute(`SELECT toString(t) AS v FROM format(${format}, ${literal(`t ${type}`)}, ${literal(text)})`)).rows[0].v;
  for (const [format, type, text, expected] of [
    ['TSV', 'Time', '5', '00:00:05'], ['TSV', 'Time', '-12', '-00:00:12'], ['TSV', 'Time', '1:02', '00:01:02'],
    ['TSV', 'Time', '99:59', '01:39:59'], ['TSV', 'Time', '-1:02:03', '-01:02:03'], ['TSV', 'Time', '123:02:03', '123:02:03'],
    ['TSV', 'Time64(3)', '5.5', '00:00:05.500'], ['TSV', 'Time64(3)', '5.', '00:00:05.000'],
    ['TSV', 'Time64(3)', '01:02.25', '00:01:02.250'], ['TSV', 'Time64(3)', '01:02:03.123456', '01:02:03.123'],
    ['CSV', 'Time', '"8"', '00:00:08'], ['JSONEachRow', 'Time', '{"t":"5"}', '00:00:05'],
    // A number without quotes is the stored value.
    ['JSONEachRow', 'Time', '{"t":-5}', '-00:00:05'], ['JSONEachRow', 'Time64(3)', '{"t":1500}', '00:00:01.500'],
    ['JSONEachRow', "DateTime('UTC')", '{"t":5.5}', '1970-01-01 00:00:05'],
    ['JSONEachRow', "DateTime('UTC')", '{"t":-5}', '1970-01-01 00:00:00'],
    ['JSONEachRow', "DateTime('UTC')", '{"t":1e3}', '1970-01-01 00:16:40'],
  ]) assert.equal(await value(format, type, text), expected, `${format} ${type} ${text}`);
  for (const [type, text, code] of [
    ['Time', '123', 27], ['Time', '01:2', 27], ['Time', '1:2:3', 27], ['Time', '5.5', 27], ['Time', 'x', 41],
    ['Time', '+5', 41], ['Time64(3)', '.5', 41], ['Time64(3)', '100:00', 27],
  ]) await assert.rejects(value('TSV', type, text), { code }, `${type} ${text}`);
}));

test('unquoted values in arrays of times and addresses', () => withEngine(async (engine) => {
  const cast = async (text, type) => (await engine.execute(`SELECT toString(CAST(${literal(text)} AS Array(${type}))) AS v`)).rows[0].v;
  assert.equal(await cast('[1,-1,90000]', 'Time'), "['00:00:01','-00:00:01','25:00:00']");
  assert.equal(await cast('[1]', 'Time64(3)'), "['00:00:00.001']");
  assert.equal(await cast('[-1]', "DateTime('UTC')"), "['1970-01-01 00:00:00']");
  await assert.rejects(cast('[-]', 'Time'), { code: 72 });
  await assert.rejects(cast('[1]', 'IPv4'), { code: 27 });
  await assert.rejects(cast('[x]', 'IPv6'), { code: 27 });
}));
