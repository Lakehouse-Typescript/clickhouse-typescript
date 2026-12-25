import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'array-partial-sort-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('partial array sorts order the requested prefix and preserve every source value', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT arrayPartialSort(1,[5,9,1,3]) AS smallest, ' +
      'arrayPartialReverseSort(2,[5,9,1,3]) AS largest, ' +
      'arrayPartialSort((x,y)->-y,1,[0,1,2],[1,2,3]) AS keyed, ' +
      'arrayPartialSort(0,[5,9,1,3]) AS zero_limit, ' +
      'arrayPartialReverseSort(-1,[5,9,1,3]) AS negative_limit, ' +
      'arrayPartialSort(2,CAST([1,NULL,5,2] AS Array(Nullable(Int16)))) AS nullable, ' +
      'arrayPartialSort(NULL,[1,2]) AS null_limit, ' +
      'toTypeName(arrayPartialSort(2,CAST([1,NULL,5,2] AS Array(Nullable(Int16))))) AS result_type',
    );
    assert.deepEqual(result.rows[0], {
      smallest: [1,3,5,9], largest: [9,5,1,3], keyed: [2,1,0],
      zero_limit: [1,3,5,9], negative_limit: [9,5,3,1],
      nullable: [1,2,5,null], null_limit: null, result_type: 'Array(Nullable(Int16))',
    });
  });
});

test('partial array sorting validates integer limits and aligned lambda arrays', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT arrayPartialSort(1.5,[1,2])'), /integer limit/);
    await assert.rejects(
      engine.execute('SELECT arrayPartialReverseSort((x,y)->y,1,[1,2],[3])'),
      /must have equal size/,
    );
  });
});

test('partial array sorting preserves the fully sorted prefix across varied inputs', async () => {
  await withEngine(async (engine) => {
    let seed = 41;
    const next = () => {
      seed = (seed * 48271) % 0x7fffffff;
      return seed;
    };
    const cases = Array.from({ length: 32 }, () => {
      const length = 1 + next() % 12;
      const values = Array.from({ length }, () => next() % 17 - 8);
      const limit = next() % (length + 5) - 2;
      const descending = next() % 2 === 0;
      const literal = `[${values.join(',')}]`;
      const partial = `${descending ? 'arrayPartialReverseSort' : 'arrayPartialSort'}(${limit},${literal})`;
      const full = `${descending ? 'arrayReverseSort' : 'arraySort'}(${literal})`;
      return { length, limit, partial, full };
    });
    const projection = cases.flatMap(({ partial, full }, index) => [
      `${partial} AS partial_${index}`, `${full} AS full_${index}`,
    ]).join(',');
    const row = (await engine.execute(`SELECT ${projection}`)).rows[0];
    for (const [index, { length, limit }] of cases.entries()) {
      const expectedPrefixLength = limit <= 0 || limit >= length ? length : limit;
      assert.deepEqual(
        row[`partial_${index}`].slice(0, expectedPrefixLength),
        row[`full_${index}`].slice(0, expectedPrefixLength),
        `case ${index}`,
      );
      assert.deepEqual(
        [...row[`partial_${index}`]].sort((left, right) => left - right),
        [...row[`full_${index}`]].sort((left, right) => left - right),
        `values in case ${index}`,
      );
    }
  });
});

test('partial array sort prefixes and types match ClickHouse', { skip: !binary }, async () => {
  const cases = [
    { expression: 'arrayPartialSort(2,[5,9,1,3])', limit: 2 },
    { expression: 'arrayPartialReverseSort(2,[5,9,1,3])', limit: 2 },
    { expression: 'arrayPartialSort(toInt128(1),[9,8,7,6,5,4,3,2,1])', limit: 1 },
    { expression: 'arrayPartialReverseSort(3,[1,9,2,8,3,7,4,6,5])', limit: 3 },
    { expression: 'arrayPartialSort((x,y)->-y,1,[0,1,2],[1,2,3])', limit: 1 },
    { expression: 'arrayPartialSort(2,CAST([1,NULL,5,2] AS Array(Nullable(Int16))))', limit: 2 },
  ];
  const serialize = (value) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? Number(item) : item);
  await withEngine(async (engine) => {
    for (const { expression, limit } of cases) {
      const query = `SELECT ${expression} AS value,toTypeName(${expression}) AS type`;
      const reference = spawnSync(binary, [
        'local', '--query', `${query} SETTINGS output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow`,
      ], { timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr.toString());
      const expected = JSON.parse(reference.stdout.toString());
      const actual = (await engine.execute(query)).rows[0];
      assert.equal(actual.type, expected.type, expression);
      assert.deepEqual(actual.value.slice(0, limit), expected.value.slice(0, limit), expression);
      assert.deepEqual(
        serialize([...actual.value].sort()),
        serialize([...expected.value].sort()),
        expression,
      );
    }
  });
});
