import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { EMPTY_LOG_STATE, foldLog, readLogState } from '../dist/storage/replication-log.js';

/** Runs an action on the files of a table while no server uses them, and then another one with a new server. */
async function afterCrash(prepare, change, check) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-detached-'));
  const start = async () => {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    const engine = new ClickHouseEngine(store);
    return { store, run: (sql) => engine.execute(sql) };
  };
  try {
    const first = await start();
    await first.run('CREATE TABLE t (p UInt8, k UInt32) ENGINE = MergeTree PARTITION BY p ORDER BY k');
    await first.run('INSERT INTO t VALUES (1, 1), (2, 2)');
    for (const sql of prepare) await first.run(sql);
    await first.store.close?.();
    const table = join(root, 'default', 't');
    await change(table);
    const { run, store } = await start();
    const rows = async () => (await run('SELECT k FROM t ORDER BY k')).rows.map((row) => Number(row.k));
    await check({ run, rows, detached: () => readdir(join(table, 'detached')) });
    await store.close?.();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const partOf = async (directory, partition) => (await readdir(directory)).find((name) => name.startsWith(`${partition}_`));

test('a DETACH that ended before its parts left the table did nothing', () => afterCrash([], async (table) => {
  const part = await partOf(table, 1);
  await mkdir(join(table, 'detached'), { recursive: true });
  await cp(join(table, part), join(table, 'detached', `.detaching_${part}`), { recursive: true });
}, async ({ run, rows, detached }) => {
  assert.deepEqual(await detached(), []);
  await run('ALTER TABLE t ATTACH PARTITION 1');
  assert.deepEqual(await rows(), [1, 2], 'no row is there twice');
}));

test('a DETACH whose parts had left the table is completed', () => afterCrash(['ALTER TABLE t DETACH PARTITION 1'], async (table) => {
  const directory = join(table, 'detached');
  const part = await partOf(directory, 1);
  await rename(join(directory, part), join(directory, `.detaching_${part}`));
}, async ({ run, rows, detached }) => {
  assert.equal((await detached()).length, 1);
  assert.deepEqual(await rows(), [2]);
  await run('ALTER TABLE t ATTACH PARTITION 1');
  assert.deepEqual(await rows(), [1, 2]);
}));

test('an ATTACH that did not finish leaves the parts detached', () => afterCrash(['ALTER TABLE t DETACH PARTITION 1'], async (table) => {
  const directory = join(table, 'detached');
  const part = await partOf(directory, 1);
  await rename(join(directory, part), join(directory, `.attaching_${part}`));
}, async ({ run, rows }) => {
  assert.deepEqual(await rows(), [2]);
  await run('ALTER TABLE t ATTACH PARTITION 1');
  assert.deepEqual(await rows(), [1, 2]);
}));

test('the state of a shortened log tells which parts were attached', () => {
  const source = { replicaName: 'a', host: 'localhost', port: 1 };
  const attached = (index) => ({ name: `1_${index}_${index}_0`, uuid: `uuid-${index}` });
  const entry = (index) => ({ kind: 'insert', database: 'd', table: 't', parts: [`1_${index + 1}_${index + 1}_0`], attached: [attached(index)], source });
  let state = foldLog(EMPTY_LOG_STATE, [entry(1), { ...entry(3), attached: undefined }], 1);
  assert.deepEqual(state.attached, [attached(1)]);
  state = foldLog(state, Array.from({ length: 1_200 }, (_, index) => entry(index + 10)), 1_201);
  assert.equal(state.attached.length, 1_000, 'the list does not grow for ever');
  assert.deepEqual(state.attached.at(-1), attached(1_209));
  assert.deepEqual(readLogState(Buffer.from(JSON.stringify(state))), state);
  assert.throws(() => readLogState(Buffer.from('{"pointer":1,"parts":[],"attached":[1]}')), /Invalid state/);
});
