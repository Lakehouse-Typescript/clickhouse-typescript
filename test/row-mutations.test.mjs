import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const run = promisify(execFile);

async function openEngine(root) {
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  return { store, engine: new ClickHouseEngine(store) };
}

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-row-mutations-'));
  const { engine, store } = await openEngine(root);
  try {
    await action(engine, root, store);
  } finally {
    await engine.execute('SYSTEM STOP MERGES').catch(() => {});
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

async function waitFor(check) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(20);
  }
  assert.fail('Timed out waiting for mutation');
}

async function mutations(engine, table = 't') {
  return (await engine.execute(
    `SELECT mutation_id, command, is_done, parts_to_do, parts_to_do_names, latest_failed_part, latest_fail_reason
     FROM system.mutations WHERE database='default' AND table='${table}' ORDER BY mutation_id`,
  )).rows;
}

async function rows(engine, table = 't') {
  return (await engine.execute(`SELECT id, v FROM ${table} ORDER BY id`)).rows;
}

test('queued updates and deletes follow submission order and exclude later inserts', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('INSERT INTO t VALUES (1,10),(2,20)');
    await engine.execute('ALTER TABLE t UPDATE v = v + {step:UInt64} WHERE id = 1',
      { queryParameters: { step: '4', unused: 'private' } });
    await engine.execute('INSERT INTO t VALUES (3,30)');
    await engine.execute('ALTER TABLE t DELETE WHERE id = 2');
    await engine.execute('INSERT INTO t VALUES (4,40)');
    assert.deepEqual(await rows(engine), [
      { id: 1n, v: 10n }, { id: 2n, v: 20n }, { id: 3n, v: 30n }, { id: 4n, v: 40n },
    ]);
    const pending = await mutations(engine);
    assert.deepEqual(pending.map(({ command, is_done, parts_to_do }) => [command, is_done, parts_to_do]), [
      ['(UPDATE v = v + {step:UInt64} WHERE id = 1)', 0, 1n],
      ['(DELETE WHERE id = 2)', 0, 2n],
    ]);
    await engine.execute('SYSTEM START MERGES t');
    await engine.execute('ALTER TABLE t UPDATE v = v WHERE 0 SETTINGS mutations_sync=1');
    assert.deepEqual(await rows(engine), [{ id: 1n, v: 14n }, { id: 3n, v: 30n }, { id: 4n, v: 40n }]);
    assert.deepEqual((await mutations(engine)).map(({ is_done, parts_to_do }) => [is_done, parts_to_do]),
      [[1, 0n], [1, 0n], [1, 0n]]);
  });
});

test('queued mutations survive rename and restart without replaying committed parts', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('CREATE TABLE source (x UInt64) ENGINE=MergeTree ORDER BY x');
    await engine.execute('INSERT INTO source VALUES (2)');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('INSERT INTO t VALUES (1,10),(2,20)');
    await engine.execute('ALTER TABLE t UPDATE v = t.v + {step:UInt64} + (SELECT max(x) FROM source) WHERE t.id = 1',
      { queryParameters: { step: '3' } });
    await engine.execute('RENAME TABLE t TO renamed');
    const journal = join(root, 'default', 'renamed', 'ttl_mutations.json');
    const pending = await readFile(journal);
    const saved = JSON.parse(pending.toString()).mutations[0].rowMutation;
    assert.deepEqual(saved.parameters, [['step', '3']]);
    const { engine: reopened } = await openEngine(root);
    try {
      await waitFor(async () => (await mutations(reopened, 'renamed'))[0].is_done === 1);
      assert.deepEqual(await rows(reopened, 'renamed'), [{ id: 1n, v: 15n }, { id: 2n, v: 20n }]);
      await reopened.execute('SYSTEM STOP MERGES renamed');
      const parts = async (connection) => (await connection.execute(
        "SELECT name FROM system.parts WHERE database='default' AND table='renamed' AND active=1 ORDER BY name",
      )).rows;
      const committed = await parts(reopened);
      await reopened.execute('DROP TABLE source');
      await writeFile(journal, pending);
      const { engine: recovered } = await openEngine(root);
      try {
        await waitFor(async () => (await mutations(recovered, 'renamed'))[0].is_done === 1);
        assert.deepEqual(await rows(recovered, 'renamed'), [{ id: 1n, v: 15n }, { id: 2n, v: 20n }]);
        assert.deepEqual(await parts(recovered), committed);
      } finally {
        await recovered.execute('SYSTEM STOP MERGES');
        await recovered.closeReplication();
      }
    } finally {
      await reopened.closeReplication();
    }
  });
});

test('scalar subqueries can be evaluated on the initiator while IN remains deferred', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('CREATE TABLE source (x UInt64) ENGINE=Memory');
    await engine.execute('INSERT INTO t VALUES (1,10),(2,20),(3,30),(4,40)');
    await engine.execute('INSERT INTO source VALUES (1)');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('ALTER TABLE t UPDATE v = (SELECT max(x) FROM source) WHERE id = 1');
    await engine.execute('ALTER TABLE t UPDATE v = (SELECT max(x) FROM source) WHERE id = 2 ' +
      'SETTINGS mutations_execute_subqueries_on_initiator=1');
    await engine.execute('ALTER TABLE t DELETE WHERE id IN (SELECT x + 2 FROM source) ' +
      'SETTINGS mutations_execute_subqueries_on_initiator=1');
    await engine.execute('TRUNCATE TABLE source');
    await engine.execute('INSERT INTO source VALUES (2)');
    await engine.execute('SYSTEM START MERGES t');
    await engine.execute('ALTER TABLE t UPDATE v = v WHERE 0 SETTINGS mutations_sync=1');
    assert.deepEqual(await rows(engine), [{ id: 1n, v: 2n }, { id: 2n, v: 1n }, { id: 3n, v: 30n }]);
  });
});

test('constant nondeterministic functions can be frozen on the initiator', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64, w UInt32, x UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO t VALUES (1,0,0,0),(2,0,0,0)');
    await engine.execute('SYSTEM STOP MERGES t');
    const submitted = Math.floor(Date.now() / 1000);
    await engine.execute('ALTER TABLE t UPDATE v=toUInt64(now()), w=randConstant({seed:UInt32}) WHERE 1 ' +
      'SETTINGS mutations_execute_nondeterministic_on_initiator=1', { queryParameters: { seed: '7' } });
    const journal = JSON.parse(await readFile(join(root, 'default', 't', 'ttl_mutations.json'), 'utf8'));
    assert.ok(journal.mutations[0].rowMutation.frozenConstantsV1);
    await engine.execute('ALTER TABLE t UPDATE x=toUInt64(now()) WHERE 1');
    const realNow = Date.now;
    Date.now = () => realNow() + 120_000;
    try {
      await engine.execute('SYSTEM START MERGES t');
      await engine.execute('ALTER TABLE t UPDATE v=v WHERE 0 SETTINGS mutations_sync=1');
      const result = (await engine.execute('SELECT v,w,x FROM t ORDER BY id')).rows;
      assert.ok(result[0].v >= BigInt(submitted) && result[0].v <= BigInt(Math.floor(realNow() / 1000)));
      assert.equal(result[1].v, result[0].v);
      assert.equal(result[1].w, result[0].w);
      assert.ok(result[0].x >= result[0].v + 119n);
    } finally {
      Date.now = realNow;
    }
  });
});

test('mutations read virtual columns from each physical part', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, p UInt8, saved_part String, pos UInt64, idx UInt64, ' +
      'start UInt64, gran UInt64, ver UInt64, pid String, pv Tuple(UInt8), disk String, factor Float64) ' +
      'ENGINE=MergeTree PARTITION BY p ORDER BY id SETTINGS index_granularity=2');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('INSERT INTO t (id,p) VALUES (1,1),(2,1),(3,1),(4,2)');
    await engine.execute('INSERT INTO t (id,p) VALUES (5,1)');
    const before = (await engine.execute('SELECT id,_part AS saved_part,_part_offset AS pos,' +
      '_part_granule_offset AS gran,_part_data_version AS ver,_partition_id AS pid,_partition_value AS pv ' +
      'FROM t ORDER BY id')).rows;
    await engine.execute('ALTER TABLE t UPDATE saved_part=t._part, pos=_part_offset, idx=_part_index, ' +
      'start=_part_starting_offset, gran=_part_granule_offset, ver=_part_data_version, pid=_partition_id, ' +
      'pv=_partition_value, disk=_disk_name, factor=_sample_factor WHERE 1');
    await engine.execute('SYSTEM START MERGES t');
    await engine.execute('ALTER TABLE t UPDATE pos=pos WHERE 0 SETTINGS mutations_sync=1');
    const after = (await engine.execute('SELECT id,saved_part,pos,gran,ver,pid,pv,idx,start,disk,factor FROM t ORDER BY id')).rows;
    assert.deepEqual(after.map(({ id, saved_part, pos, gran, ver, pid, pv }) => ({ id, saved_part, pos, gran, ver, pid, pv })), before);
    assert.ok(after.every((row) => row.idx === 0n && row.start === 0n && row.disk === 'default' && row.factor === 1));
    await engine.execute('DELETE FROM t WHERE _part_offset=1');
    assert.deepEqual((await engine.execute('SELECT id FROM t ORDER BY id')).rows.map((row) => row.id), [1n, 3n, 4n, 5n]);
  });
});

test('stored columns shadow part virtual columns in mutations', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, _part String, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO t VALUES (1,'abc',0),(2,'x',0)");
    await engine.execute('ALTER TABLE t UPDATE v=length(_part) WHERE 1 SETTINGS mutations_sync=1');
    assert.deepEqual(await rows(engine), [{ id: 1n, v: 3n }, { id: 2n, v: 1n }]);
  });
});

test('failed mutations remain visible and retry when the cause is corrected', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('CREATE TABLE source (x UInt64) ENGINE=Memory');
    await engine.execute('INSERT INTO t VALUES (1,10)');
    await engine.execute('INSERT INTO source VALUES (0)');
    await assert.rejects(engine.execute(
      'ALTER TABLE t UPDATE v = intDiv(10, (SELECT max(x) FROM source)) WHERE id = 1 SETTINGS mutations_sync=1',
    ), /zero|division/i);
    const [failed] = await mutations(engine);
    assert.equal(failed.is_done, 0);
    assert.ok(failed.latest_failed_part);
    assert.match(failed.latest_fail_reason, /zero|division/i);
    assert.deepEqual(await rows(engine), [{ id: 1n, v: 10n }]);
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('TRUNCATE TABLE source');
    await engine.execute('INSERT INTO source VALUES (2)');
    await engine.execute('SYSTEM START MERGES t');
    await waitFor(async () => (await mutations(engine))[0].is_done === 1);
    assert.deepEqual(await rows(engine), [{ id: 1n, v: 5n }]);
  });
});

test('pending mutations protect their columns and can be cancelled', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64, w UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('INSERT INTO t VALUES (1,10,20),(2,30,40)');
    await engine.execute('ALTER TABLE t UPDATE v=v+1 WHERE w=20');
    await engine.execute('ALTER TABLE t DELETE WHERE id=2');
    await assert.rejects(engine.execute('ALTER TABLE t RENAME COLUMN v TO value'), /affected by mutation/);
    await assert.rejects(engine.execute('ALTER TABLE t DROP COLUMN w'), /affected by mutation/);
    const [first] = await mutations(engine);
    const filter = `database='default' AND table='t' AND mutation_id='${first.mutation_id}'`;
    const preview = await engine.execute(`KILL MUTATION WHERE ${filter} TEST`);
    assert.equal(preview.rows[0].kill_status, 'unknown_status');
    assert.equal((await mutations(engine)).length, 2);
    const killed = await engine.execute(`KILL MUTATION WHERE ${filter}`);
    assert.equal(killed.rows[0].kill_status, 'waiting');
    assert.equal((await mutations(engine)).length, 1);
    await engine.execute('ALTER TABLE t RENAME COLUMN w TO value');
    await engine.execute('SYSTEM START MERGES t');
    await engine.execute('ALTER TABLE t UPDATE v=v WHERE 0 SETTINGS mutations_sync=1');
    assert.deepEqual(await rows(engine), [{ id: 1n, v: 10n }]);
    await assert.rejects(engine.execute("KILL MUTATION WHERE table='missing'", {
      querySettings: [{ name: 'kill_throw_if_noop', value: '1', important: true }],
    }), /No mutation to kill/);
  });
});

test('cancelling a mutation requires ALTER on the affected table', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('INSERT INTO t VALUES (1,10)');
    await engine.execute('ALTER TABLE t UPDATE v=11 WHERE id=1');
    await engine.execute('CREATE USER reader');
    await engine.execute('GRANT SELECT ON system.mutations TO reader');
    await engine.execute('GRANT SHOW TABLES ON default.t TO reader');
    const options = { currentUser: 'reader' };
    assert.equal((await engine.execute("KILL MUTATION WHERE table='t' TEST", options)).rows.length, 1);
    await assert.rejects(engine.execute("KILL MUTATION WHERE table='t'", options), /ALTER/);
    assert.equal((await mutations(engine)).length, 1);
    await engine.execute('GRANT ALTER ON default.t TO reader');
    assert.equal((await engine.execute("KILL MUTATION WHERE table='t'", options)).rows[0].kill_status, 'waiting');
  });
});

test('cancelling an in-progress rewrite leaves the original parts active', async () => {
  await withEngine(async (engine, _root, store) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO t VALUES (1,10),(2,20)');
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let staged = false;
    const writePart = store.writePart.bind(store);
    store.writePart = async (...args) => {
      const part = await writePart(...args);
      if (!staged) {
        staged = true;
        await gate;
      }
      return part;
    };
    try {
      await engine.execute('ALTER TABLE t UPDATE v=v+1 WHERE id=1');
      await waitFor(() => staged);
      const killing = engine.execute("KILL MUTATION WHERE table='t' AND is_done=0");
      await waitFor(() => store.cancelledTableMutations.get('default.t')?.size === 1);
      release();
      assert.equal((await killing).rows[0].kill_status, 'waiting');
      await engine.execute('ALTER TABLE t UPDATE v=v WHERE 0 SETTINGS mutations_sync=1');
      assert.deepEqual(await rows(engine), [{ id: 1n, v: 10n }, { id: 2n, v: 20n }]);
    } finally {
      release();
      store.writePart = writePart;
    }
  });
});

test('completed parts are visible and survive cancellation of the remaining work', async () => {
  await withEngine(async (engine, _root, store) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('SYSTEM STOP MERGES t');
    for (const id of [1, 2, 3]) await engine.execute(`INSERT INTO t VALUES (${id},10)`);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let staged = 0;
    const writePart = store.writePart.bind(store);
    store.writePart = async (...args) => {
      const part = await writePart(...args);
      if (++staged === 2) await gate;
      return part;
    };
    try {
      await engine.execute('ALTER TABLE t UPDATE v=v+1 WHERE 1');
      await engine.execute('ALTER TABLE t UPDATE v=v+100 WHERE 0');
      await engine.execute('SYSTEM START MERGES t');
      await waitFor(() => staged === 2);
      assert.deepEqual(await rows(engine), [{ id: 1n, v: 11n }, { id: 2n, v: 10n }, { id: 3n, v: 10n }]);
      const [progress, queued] = (await engine.execute(
        "SELECT parts_to_do, parts_in_progress_names FROM system.mutations WHERE table='t' ORDER BY mutation_id",
      )).rows;
      assert.equal(progress.parts_to_do, 2n);
      assert.equal(progress.parts_in_progress_names.length, 1);
      assert.deepEqual(queued.parts_in_progress_names, []);
      await engine.execute('SYSTEM STOP MERGES t');
      const killing = engine.execute("KILL MUTATION WHERE table='t' AND is_done=0");
      await waitFor(() => store.cancelledTableMutations.get('default.t')?.size === 1);
      release();
      assert.equal((await killing).rows[0].kill_status, 'waiting');
      assert.deepEqual(await rows(engine), [{ id: 1n, v: 11n }, { id: 2n, v: 10n }, { id: 3n, v: 10n }]);
    } finally {
      release();
      store.writePart = writePart;
    }
  });
});

test('restarting after a partial mutation applies each part once', async () => {
  await withEngine(async (engine, root, store) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('SYSTEM STOP MERGES t');
    for (const id of [1, 2, 3]) await engine.execute(`INSERT INTO t VALUES (${id},10)`);
    const writeActiveParts = store.writeActiveParts.bind(store);
    let paused = false;
    store.writeActiveParts = async (...args) => {
      await writeActiveParts(...args);
      if (!paused) {
        paused = true;
        store.setBackgroundAction('default', 't', 'MERGES', false);
      }
    };
    try {
      await engine.execute('ALTER TABLE t UPDATE v=v+1 WHERE 1');
      await engine.execute('SYSTEM START MERGES t');
      await waitFor(() => paused && !store.tableMutationRunning.has('default.t'));
      assert.deepEqual(await rows(engine), [{ id: 1n, v: 11n }, { id: 2n, v: 10n }, { id: 3n, v: 10n }]);
      assert.equal((await mutations(engine))[0].parts_to_do, 2n);
      const { engine: reopened } = await openEngine(root);
      try {
        await waitFor(async () => (await mutations(reopened))[0].is_done === 1);
        assert.deepEqual(await rows(reopened), [{ id: 1n, v: 11n }, { id: 2n, v: 11n }, { id: 3n, v: 11n }]);
      } finally {
        await reopened.execute('SYSTEM STOP MERGES');
        await reopened.closeReplication();
      }
    } finally {
      store.writeActiveParts = writeActiveParts;
    }
  });
});

test('queued mutation lifecycle agrees with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY, timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-row-mutation-reference-'));
  const statements = [
    'CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id',
    'SYSTEM STOP MERGES t',
    'INSERT INTO t VALUES (1,10),(2,20)',
    'ALTER TABLE t UPDATE v = v + 1 WHERE id = 1',
    'INSERT INTO t VALUES (3,30)',
    'ALTER TABLE t DELETE WHERE id = 2',
    "SELECT count() FROM system.mutations WHERE table='t' AND is_done=0",
    'SYSTEM START MERGES t',
    'ALTER TABLE t UPDATE v = v WHERE 0 SETTINGS mutations_sync=1',
    'SELECT id, v FROM t ORDER BY id',
  ];
  try {
    const referenceProcess = run(process.env.CLICKHOUSE_REFERENCE_BINARY,
      ['local', '--path', root, '--max_threads', '2', '--multiquery', '--query', statements.join('; ')],
      { timeout: 25_000 });
    referenceProcess.child.stdin.end();
    const reference = await referenceProcess;
    await withEngine(async (engine) => {
      const output = [];
      for (const sql of statements) {
        const result = await engine.execute(sql);
        for (const row of result.rows) output.push(Object.values(row).join('\t'));
      }
      assert.equal(output.join('\n'), reference.stdout.trim());
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('part-local mutation expressions agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY, timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-part-mutation-reference-'));
  const statements = [
    'CREATE TABLE t (id UInt64,p UInt8,v UInt64,idx UInt64,start UInt64,gran UInt64) ' +
      'ENGINE=MergeTree PARTITION BY p ORDER BY id SETTINGS index_granularity=2',
    'SYSTEM STOP MERGES t',
    'INSERT INTO t (id,p) VALUES (1,1),(2,1),(3,1),(4,2)',
    'SYSTEM START MERGES t',
    'ALTER TABLE t UPDATE v=_part_offset,idx=_part_index,start=_part_starting_offset,' +
      'gran=_part_granule_offset WHERE 1 SETTINGS mutations_sync=1',
    'SELECT id,v,idx,start,gran FROM t ORDER BY id',
  ];
  try {
    const referenceProcess = run(process.env.CLICKHOUSE_REFERENCE_BINARY,
      ['local', '--path', root, '--max_threads', '2', '--multiquery', '--query', statements.join('; ')],
      { timeout: 25_000 });
    referenceProcess.child.stdin.end();
    const reference = await referenceProcess;
    await withEngine(async (engine) => {
      const output = [];
      for (const sql of statements) {
        const result = await engine.execute(sql);
        for (const row of result.rows) output.push(Object.values(row).join('\t'));
      }
      assert.equal(output.join('\n'), reference.stdout.trim());
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
