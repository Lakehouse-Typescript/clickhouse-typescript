// Records how a real ClickHouse server treats the arguments of its functions in general, in src/sql/function-traits.json.
// usage: node scripts/record-function-traits.mjs <server URL>
import { writeFile } from 'node:fs/promises';

const [server] = process.argv.slice(2);
if (server === undefined) throw new Error('Pass the HTTP URL of a ClickHouse server');
const MOST_ARGUMENTS = 8;
const COUNT_ERRORS = new Set([34, 35, 42, 62]);

/** The type of an expression, or the code of its error. */
async function typeOf(expression) {
  const response = await fetch(server, { method: 'POST', body: `SELECT toTypeName(${expression})`, signal: AbortSignal.timeout(30_000) });
  const text = (await response.text()).trimEnd();
  return response.ok ? text : Number(/^Code: (\d+)/.exec(text)?.[1]);
}

const list = await fetch(server, {
  method: 'POST', body: "SELECT name FROM system.functions WHERE NOT is_aggregate AND origin = 'System' ORDER BY name",
});
// Functions that call other services or end the server are left out.
const names = (await list.text()).trimEnd().split('\n').filter((name) => /^\w+$/.test(name) && !/^(ai[A-Z_]|AI[A-Z]|trap$|sleep)/.test(name));

/** toString only takes a time zone for a time, so the number of its arguments is checked by the function itself. */
const TYPES_DECIDE = new Set(['toString']);
const counts = {};
const nulls = [];
const nullsBeforeCount = {};
const lambdasBeforeCount = [];
const lowCardinality = [];
const unknown = [];
const dynamic = {};
let next = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (next < names.length) {
    const name = names[next++];
    const codes = [];
    for (let count = 0; count <= MOST_ARGUMENTS; count += 1) {
      const probes = await Promise.all(['1', "'a'", '[1]', "toDate('2026-01-02')"].map((argument) =>
        typeOf(`${name}(${Array(count).fill(argument).join(', ')})`)));
      codes.push(probes.every((answer) => COUNT_ERRORS.has(answer)) ? probes[0] : 0);
    }
    // The type of a call for a value whose type is only known in each row; functions that take Dynamic themselves have another one.
    const onDynamic = await Promise.all([1, 2, 3, 4, 5].map((count) => typeOf(`${name}(${['NULL::Dynamic', ...Array(count - 1).fill("'a'")].join(', ')})`)));
    const dynamicResult = onDynamic.find((answer) => typeof answer === 'string');
    if (dynamicResult === 'Dynamic' || dynamicResult?.startsWith('Nullable(')) (dynamic[dynamicResult] ??= []).push(name);
    if (codes.every((code) => code !== 0)) continue;
    if (codes.some((code) => code !== 0) && !TYPES_DECIDE.has(name)) (counts[codes.join(' ')] ??= []).push(name);
    const accepted = codes.flatMap((code, count) => code === 0 && count > 0 ? [count] : []);
    const answers = await Promise.all(accepted.flatMap((count) => Array.from({ length: count }, (_, position) =>
      typeOf(`${name}(${Array.from({ length: count }, (_item, index) => index === position ? 'NULL' : '1').join(', ')})`))));
    // Every place where NULL can stand has to make the result NULL, whatever the other arguments are.
    if (answers.length > 0 && answers.every((answer) => answer === 'Nullable(Nothing)')) {
      nulls.push(name);
      const refused = codes.flatMap((code, count) => code !== 0 && count > 0 ? [count] : []);
      const others = await Promise.all(refused.map((count) => typeOf(`${name}(${['NULL', ...Array(count - 1).fill('1')].join(', ')})`)));
      const before = refused.filter((_count, index) => others[index] === 'Nullable(Nothing)');
      if (before.length > 0) (nullsBeforeCount[before.join(' ')] ??= []).push(name);
    }
    if (codes[2] !== 0 && await typeOf(`${name}(x -> x, [1, 2])`) === 43) lambdasBeforeCount.push(name);
    const typesOf = async (calls) => (await Promise.all(calls.map((args) => typeOf(`${name}(${args.join(', ')})`))))
      .filter((answer) => typeof answer === 'string');
    const isLowCardinality = (type) => type.startsWith('LowCardinality(');
    // The value of a constant can be an error, but some functions only take constants.
    const withFirst = (first, others) => accepted.flatMap((count) => (count === 1 ? [''] : others).flatMap((other) =>
      [first, `materialize(${first})`].map((argument) => [argument, ...Array(count - 1).fill(other)])));
    const calls = ["'a'", '1'].flatMap((first) => withFirst(`toLowCardinality(${first})`, ['1', "'a'", '[1]']));
    // Many functions only take times, some of them after the name of a unit.
    const times = ["toDate('2026-01-02')", "toDateTime('2026-01-02 03:04:05')", "toDateTime64('2026-01-02 03:04:05', 3)"];
    const timeCalls = times.flatMap((time) => [
      ...withFirst(`toLowCardinality(${time})`, ['1', "'UTC'", "'%Y'", 'toIntervalDay(1)', time]),
      ...accepted.filter((count) => count > 1).flatMap((count) => ["'day'", '1'].map((unit) => [unit, ...Array(count - 1).fill(`toLowCardinality(${time})`)])),
    ]);
    let types = await typesOf(calls);
    if (!types.some(isLowCardinality)) types = [...types, ...await typesOf(timeCalls)];
    if (types.length === 0) {
      const values = ["'a'", '1', '1.5', 'toUInt64(1)', "toFixedString('a', 16)", '(1, 2)', '[1]', "['a']", 'map(1, 1)', "toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0')"];
      types = await typesOf(accepted.filter((count) => count <= 3).flatMap((count) => values.flatMap((value) => ["'a'", '1', 'toUInt64(1)'].flatMap((item) =>
        Array.from({ length: count }, (_, position) => Array.from({ length: count }, (_item, index) => index === position ? `toLowCardinality(${item})` : value))))));
    }
    // This is what ClickHouse does unless a function says otherwise. Those of arrays and maps only have LowCardinality inside.
    const isUnknown = types.length === 0 && !/^(array|map|kqlParameterCast)/i.test(name);
    if (isUnknown) unknown.push(name);
    if (isUnknown || types.some(isLowCardinality)) lowCardinality.push(name);
  }
}));

const sortedGroups = (groups) => Object.fromEntries(Object.entries(groups).sort(([a], [b]) => a < b ? -1 : 1).map(([key, group]) => [key, group.sort()]));
await writeFile(new URL('../src/sql/function-traits.json', import.meta.url),
  JSON.stringify({ counts: sortedGroups(counts), nulls: nulls.sort(), nullsBeforeCount: sortedGroups(nullsBeforeCount),
    lambdasBeforeCount: lambdasBeforeCount.sort(), lowCardinality: lowCardinality.sort(), dynamic: sortedGroups(dynamic) }, null, 1) + '\n');
console.log(`${names.length} functions, ${Object.keys(counts).length} argument counts, ${nulls.length} NULL, ${Object.values(nullsBeforeCount).flat().length} NULL before the count, ${lambdasBeforeCount.length} lambda before the count, ${lowCardinality.length} LowCardinality, ${Object.values(dynamic).flat().length} Dynamic`);
if (unknown.length > 0) console.log(`No call with LowCardinality is valid, so the usual rule is assumed: ${unknown.sort().join(', ')}`);
